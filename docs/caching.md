---
title: Caching - the memory and Redis tiers, the rendition store, and the flush of a tenant or of single files
description: How the media stream keeps processed images in memory, Redis and the shared rendition store, the envelope and TTLs, and how a store's images, or the copies of single files, are flushed from every tier and replica.
---

# Caching

## Multi-Layer Cache

Two registered layers, checked in priority order: Memory (node-cache, priority 1) then Redis (ioredis, priority 2). First hit wins and is backfilled into the faster layer, capped at the source's remaining TTL. Behind them is the **rendition store** (`RenditionStoreService`), not a cache layer: one object per rendition, `{tenant}/{id}`, in an S3-compatible bucket (Cloudflare R2 in the cluster) that every replica shares, holding the image envelope. `CacheImageResourceOperation` reads it after the layered lookup and writes it after processing. It is built to never hold up a request: every call has a deadline (`RENDITION_STORE_READ_TIMEOUT_MS` 2 s, past every call measured from the cluster to R2 and below the cost of the encode a timeout causes; `RENDITION_STORE_WRITE_TIMEOUT_MS` 5 s; an abort signal plus a race against it), the SDK does not retry, and five failures in a row open a breaker for 30 s. A read that fails is a miss, so the request is processed; a write that fails leaves the image uncached. The store write is not awaited by the response (`ctx.stored`, which pre-generation awaits). Socket I/O does not use libuv's thread pool, so a store that hangs cannot starve Sharp. With no endpoint or bucket the store is off and only Memory and Redis remain (development). The bucket expires objects with a lifecycle rule (set on the bucket, not by the service). Cache TTLs: public 360 days, private 180 days, negative cache 5 min. Image entries are written with `CACHE_IMAGE_PRIVATE_TTL` (180 days by default) in Redis, memory and the metadata expiry; `REDIS_TTL` and `CACHE_MEMORY_DEFAULT_TTL` are only the defaults for a write that passes no TTL, so they do not shorten image entries. Redis and the store hold images in one binary envelope (`Cache/utils/image-envelope.util.ts`: `0x00`, metadata length, metadata JSON, raw bytes), read back as a subarray view. `RedisCacheService.clear()` deletes `image:*` via SCAN, never `FLUSHDB` — the database also holds rate-limit counters and circuit-breaker state.

`MultiLayerCacheManager` is the only recorder of `mediastream_cache_operations_total` for the layered tier (one sample per layer probed); the rendition store records its own calls in `mediastream_rendition_store_operations_total{operation,result}`.

There is no access counting and no cache warming. The memory and Redis tiers fill on demand (a store hit is one GET), and the bucket's lifecycle rule, not the service, expires objects. Pre-generation writes the store only (`OperationContext.storeOnly`): a rendition made before anyone asked would push visitors' entries out of both tiers.

## Resource Ids

A rendition's id is `{source}_{rendition}`, two UUIDv5 (`GenerateResourceIdentityFromRequestJob`), the same in every tier: `image:{tenant}:{source}_{rendition}` in memory and Redis, `{tenant}/{source}_{rendition}` in the store.

- **Source** (`common/utils/source-identity.util.ts`) is the file the rendition is made from. For an upload it is made from the path under the tenant's `uploads/` alone, so whoever knows the file's name knows the prefix of all its copies. The host it is fetched from is not part of it. Neither is the way a visitor spelled the path: nginx serves `users//a.png`, `users/./a.png` and `users/a.png` as one file, and all three share the source (`canonicalUploadPath`). Any other image (static images, YouTube posters) uses its upstream URL.
- **Rendition** is the cache identity: `PROCESSING_VERSION` plus the whole request as JSON.

Changing either part makes every stored rendition a miss: it is made again when it is next asked for, or by pre-generation, and the old object is never read again and stays until the bucket's lifecycle rule or a tenant flush removes it.

## Per-Tenant Cache Flush

```http
POST /admin/cache/flush-tenant
x-internal-secret: <INTERNAL_ADMIN_SECRET>
Content-Type: application/json

{ "tenantSchema": "acme" }
```

Flushes the tenant on **every replica**. Each replica first re-reads Django's tenant feed (`TenantDomainsService.refresh`): Django sends this flush when a store is suspended or reactivated (after the change commits), so the replica refuses or serves the store's images from then on rather than from its next poll, and nothing it clears can be refilled for a suspended store. The replica that takes the request (`TenantFlushService`) then clears its own tiers bottom-up — the tenant's objects in the rendition store (`RenditionStoreService.deleteTenant`: list the `acme/` prefix, delete in batches of 1000; attempted even while the store's breaker is open), then `image:acme:*` in Redis, then in its memory tier (`MultiLayerCacheManager.invalidateNamespace(namespace, layer)`) — and publishes the tenant on the Redis channel `mediastream:tenant-flush:{REDIS_DB}`; every other replica clears itself the same way. Bottom-up because a tier can only be refilled from the tiers below it (memory from Redis, both from the store), so a request arriving mid-flush cannot copy a stale entry into a tier that is already done. The memory tier is private to a pod, so the broadcast is what clears the other replicas' copies. Returns `{ flushed: true, tenantSchema, namespace, broadcastReceivers, timestamp }`; `broadcastReceivers` is the number of subscribers that got the message, the origin included, so a healthy flush reports the replica count (pub/sub is fire-and-forget: a replica that is down or mid-reconnect at that moment misses it). A tier that could not be cleared — Redis unreachable (`RedisCacheLayer.deleteByPrefix` throws while disconnected), a store sweep that could not list the prefix or delete an object of the tenant (`deleteTenant` returns `complete: false`), or a sweep that threw — answers 503 `TENANT_FLUSH_INCOMPLETE` after the remaining tiers and the broadcast (so does a tenant feed it could not re-read), so Django's flush task retries. The flush drops cached copies only: the originals stay on `static-svc`, so a request for a known URL is fetched and cached again. `tenantSchema` must match `/^[a-z_][a-z0-9_]{0,62}$/`; the endpoint is fail-closed without `INTERNAL_ADMIN_SECRET`.

## Flush of Single Files

```http
POST /admin/cache/flush-files
x-internal-secret: <INTERNAL_ADMIN_SECRET>
Content-Type: application/json

{ "tenantSchema": "acme", "files": ["uploads/users/a.png"] }
```

Drops the copies made of the named files, and of no other, from every tier on **every replica** (`TenantFlushService.flushFiles`). It is for a file that must not be served any more, such as a profile photo its owner removed: delete the original first, or the next request makes the copies again.

- **The names** are the ones Django's storage uses (`uploads/…`), taken literally: a `%` is a character of the name, not an escape. 1 to 50 per request. A name outside `uploads/`, or one with a `..` segment, is a 400 that gives its position in the list and never the name, which can hold a person's.
- **What the answer means.** After a 200 no replica hands out a copy of the files, and none can come back: the caller can purge the edge at once. It takes one round of acknowledgements:
  1. The flush, source ids and no names, is recorded in Redis for 30 s (`file-flush:{id}`) and then broadcast on `mediastream:file-flush:{REDIS_DB}`. Every replica that hears it, the one that took the request included, **holds** the files (`TenantCacheEpochs.holdSource`): for `FILE_HOLD_MS` (30 s) it reads them from no tier, and it keeps nothing that was begun before. It drops them from memory, waits until none of its own store writes of them can still land (`RenditionStoreService.sourceWritesLanded`), and acknowledges on `mediastream:file-flush-ack:{REDIS_DB}`. That goes out on the connection its Redis writes use, so Redis has run those first.
  2. The replica that took the request waits for as many acknowledgements as `PUBLISH` reported receivers, then clears the store and Redis. It has to finish within the hold, so nobody reads the shared tiers before they are clean.

  A request that was already making an image when its file was flushed still answers its visitor, with `Cache-Control: no-store`: the edge must not get it back after the purge.

  A store write that failed is never known to have stayed out: the store may have received all of it before the deadline cut the connection, and it does not say. For a minute (`UNCERTAIN_WRITE_MS`) it counts as one that may still land, so a flush of its file fails rather than claims more than is known.
- **What is read.** In the store, one listing per file (`acme/{source}_`), eight files at a time (`SOURCE_SWEEP_CONCURRENCY`), then one delete per file. In Redis, one `SCAN` for the whole request, not an index of keys per file: Redis evicts there (`allkeys-lru`), an evicted index would hide entries that are still served, and the memory limit that evicts also bounds the `SCAN`.
- **The answer** is `{ flushed: true, tenantSchema, files, broadcastReceivers, timestamp }`, `files` being how many different files were named. It is the same for a file that had no copies. 503 `FILE_FLUSH_INCOMPLETE` when a replica did not acknowledge in time (`RENDITION_STORE_WRITE_TIMEOUT_MS` plus 1 s), when no replica received the broadcast, when this one lost its subscription meanwhile, when a shared tier could not be cleared, or when that outlasted the hold; the log names which. What could be cleared is cleared all the same. Every step can be repeated, so the caller sends the same request again.
- **How long it takes** follows the files named, not the size of the store. Measured on 60,000 renditions (16 per file) in Redis and in an S3 server, two replicas, with 110 ms added to every store call (about the median of a HEAD from the cluster to R2): one file 0.4 s, 10 files 0.9 s, 50 files 3.5 s, most of the last that server's deletes. Nothing bounds the whole: a replica that never acknowledges costs 6 s and a store that does not answer up to two calls of 5 s, but a store that answers slowly is waited for. Give the call 20 s; a caller that gave up asks again, which is safe.

## A Replica That Cannot Hear

Both flushes reach a replica over Redis pub/sub, and `PUBLISH` does not count one that is not subscribed at that moment: one that lost its connection, or one that is only starting. It looks after itself, the same way for both flushes (`TenantFlushService.onModuleInit`):

- **While it is not subscribed it keeps nothing.** Images are served from the store or made, written to no tier, and answered with `no-store` and never with a 304: this replica cannot vouch for them. The store is still read, so an outage of Redis costs time and not images, and a request that begins after a flush finds the store clean.
- **When the subscription is lost** it also drops its whole memory tier. A Redis restart therefore empties every pod's memory tier too.
- **It notices** when the connection closes, and otherwise within 10 s: the subscriber only listens, so it is pinged every 5 s (`SUBSCRIBER_PING_MS`), and one that does not answer in 5 s is reconnected. A connection whose other end vanished without a word (its node died) is the one case in which a replica can hand out a flushed copy, for those seconds.
- **When it is subscribed**, for the first time or again, it holds the files of every flush recorded in Redis before it keeps anything. A flush is recorded before it is broadcast, so the replica has either heard it or finds it there. After a loss it re-reads the tenant feed too, since a missed tenant flush may have been a suspension.

A write that Redis had not answered when the connection dropped is lost, never sent again on the next one (`autoResendUnfulfilledCommands: false`): by then its image may have been flushed.

## Requests During a Flush and the Flush Epoch

`TenantCacheEpochs` holds in-process counters, one per tenant, one per source file flushed on its own and one for the replica, which moves when its subscription is lost and when it caches again. A tenant flush advances the tenant's **before each tier** it clears (the origin and each peer alike), a file flush the file's when the hold begins. A request's epoch is the sum of the three, so any of them moves it, and a flush of one file leaves the requests for every other file alone. `CacheImageResourceOperation.setup()` records it in `ctx.flushEpoch`. Every write that can put an entry back is fenced: `persist()` (layered set) and the store write after it, the store-hit backfill in `checkResourceExists()`, and the Redis→memory backfill inside `MultiLayerCacheManager.lookup()` (the operation passes `() => !mayKeep(ctx)` as `isStale`). Each is skipped when the epoch already moved and removes itself when it moves during the write, and no store write begins once it moved, so a sweep, which first waits for this replica's store writes under its prefix, waits for all of them. A copy read from a tier while the epoch moved is not served: the image is made again. Together with the bottom-up order this means no write of data read before a tier was cleared survives that clear; a request that was already making an image still answers with its own result, as `no-store`. `ImageStreamService` puts the epoch in the request-deduplicator key (`{epoch}:{id}`), so a request that starts after a flush never joins work that began before it; because two requests for one id can then run at once, every request names its own download temp file (`ctx.tempToken`: `{id}.{token}.rst`). If an old request discards its copy after a newer-epoch request cached the same id, the newer copy goes with it: one extra cache miss, never stale data. The negative cache (5 min) is not fenced.
