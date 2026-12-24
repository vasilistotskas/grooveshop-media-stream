---
title: Caching - the memory and Redis tiers, the rendition store, and the per-tenant flush
description: How the media stream keeps processed images in memory, Redis and the shared rendition store, the envelope and TTLs, and how a store's images are flushed from every tier and replica.
---

# Caching

## Multi-Layer Cache

Two registered layers, checked in priority order: Memory (node-cache, priority 1) then Redis (ioredis, priority 2). First hit wins and is backfilled into the faster layer, capped at the source's remaining TTL. Behind them is the **rendition store** (`RenditionStoreService`), not a cache layer: one object per rendition, `{tenant}/{id}`, in an S3-compatible bucket (Cloudflare R2 in the cluster) that every replica shares, holding the image envelope. `CacheImageResourceOperation` reads it after the layered lookup and writes it after processing. It is built to never hold up a request: every call has a deadline (`RENDITION_STORE_READ_TIMEOUT_MS` 2 s, past every call measured from the cluster to R2 and below the cost of the encode a timeout causes; `RENDITION_STORE_WRITE_TIMEOUT_MS` 5 s; an abort signal plus a race against it), the SDK does not retry, and five failures in a row open a breaker for 30 s. A read that fails is a miss, so the request is processed; a write that fails leaves the image uncached. The store write is not awaited by the response (`ctx.stored`, which pre-generation awaits). Socket I/O does not use libuv's thread pool, so a store that hangs cannot starve Sharp. With no endpoint or bucket the store is off and only Memory and Redis remain (development). The bucket expires objects with a lifecycle rule (set on the bucket, not by the service). Cache TTLs: public 360 days, private 180 days, negative cache 5 min. Image entries are written with `CACHE_IMAGE_PRIVATE_TTL` (180 days by default) in Redis, memory and the metadata expiry; `REDIS_TTL` and `CACHE_MEMORY_DEFAULT_TTL` are only the defaults for a write that passes no TTL, so they do not shorten image entries. Redis and the store hold images in one binary envelope (`Cache/utils/image-envelope.util.ts`: `0x00`, metadata length, metadata JSON, raw bytes), read back as a subarray view. `RedisCacheService.clear()` deletes `image:*` via SCAN, never `FLUSHDB` — the database also holds rate-limit counters and circuit-breaker state.

`MultiLayerCacheManager` is the only recorder of `mediastream_cache_operations_total` for the layered tier (one sample per layer probed); the rendition store records its own calls in `mediastream_rendition_store_operations_total{operation,result}`.

There is no access counting and no cache warming. The memory and Redis tiers fill on demand (a store hit is one GET), and the bucket's lifecycle rule, not the service, expires objects. Pre-generation writes the store only (`OperationContext.storeOnly`): a rendition made before anyone asked would push visitors' entries out of both tiers.

## The default image

A request whose image cannot be produced is answered 200 with the default image, under the image's own URL, so
`ImageStreamService` says what a cache may keep of it (`fallbackCachingOf`):

| Cause | `Cache-Control` |
|---|---|
| The source is missing (an upstream 4xx other than 408 and 429, also when read from the negative cache), too large or not a supported format | `public` for the negative cache's own `CACHE_IMAGE_NEGATIVE_TTL` |
| Anything else: a network fault, a timeout, a 408, 429 or 5xx, an open breaker, an SVG the sanitiser gave up on, a processing error | `no-store`, so a passing failure never hides a healthy image |

## Profile Photos

A profile photo its owner removes has to disappear, copies included. Files under a tenant's `uploads/users/` are therefore kept differently from every other image (`common/utils/profile-photo.util.ts`):

- **A copy may be handed out for five minutes** (`PROFILE_PHOTO_LIFETIME_MS`) from when its original was asked for. The time is stamped before the request to the upstream goes out (`originalRequestedAt` in the metadata) and travels with the copy, so moving it from Redis to memory starts nothing anew. It is checked whenever a copy is handed out, on every tier's hit and on an image just made, so neither a tier's own TTL nor a slow download, queue or encode can stretch it: an image that took longer to make is answered 503 like any other timeout.
- **Memory and Redis only.** The rendition store is neither read nor written for them, and pre-generation skips the folder. A photo is made again when it is asked for after that, so about once an hour for each size in use.
- **Cloudflare keeps a photo for an hour at most** (`PROFILE_PHOTO_CACHE_SECONDS`: `max-age` and `s-maxage`, on a 200 and a 304, without `stale-while-revalidate` and `stale-if-error`), and so does a browser, unless the zone's Browser Cache TTL is longer: Cloudflare raises a shorter `max-age` to it. `s-maxage` also keeps Cloudflare from serving an expired copy while this service is down. Django's purge makes a removal quicker than that.
- **One address.** The storefront writes a photo's path with each segment percent-encoded once, none empty or `.`, and Django purges that path. One that arrives here in another form is a 400 (`RequestValidatorService.validateProfilePhotoAddress`). Every other image keeps all its spellings.

The time is there for Django (`grooveshop-django-api`, `src/user/services/photo_removal.py`). From its first release with `PURGE_DELAY` in that file, it deletes the original, waits longer than a copy can live, and purges the edge, which then finds nothing here to fetch again; the releases before it flush the whole tenant for a removed photo. With the wait, no call to this service is needed, and a replica that is cut off, restarting or slow changes nothing. The one assumption is that the clocks of the pods and of Django agree to well within the margin that wait adds. Raise the time there before raising it here, and roll Django back first, this service only once that rollout has finished: a release of it before the rule keeps photos like any image.

Copies stored by a release before this rule are never read again. Their bytes stay in the bucket until its lifecycle rule or a tenant flush removes them.

## Per-Tenant Cache Flush

```http
POST /admin/cache/flush-tenant
x-internal-secret: <INTERNAL_ADMIN_SECRET>
Content-Type: application/json

{ "tenantSchema": "acme" }
```

Flushes the tenant on **every replica**. Each replica first re-reads Django's tenant feed (`TenantDomainsService.refresh`): Django sends this flush when a store is suspended or reactivated (after the change commits), so the replica refuses or serves the store's images from then on rather than from its next poll, and nothing it clears can be refilled for a suspended store. The replica that takes the request (`TenantFlushService`) then clears its own tiers bottom-up — the tenant's objects in the rendition store (`RenditionStoreService.deleteTenant`: list the `acme/` prefix, delete in batches of 1000; attempted even while the store's breaker is open), then `image:acme:*` in Redis, then in its memory tier (`MultiLayerCacheManager.invalidateNamespace(namespace, layer)`) — and publishes the tenant on the Redis channel `mediastream:tenant-flush:{REDIS_DB}`; every other replica clears itself the same way. Bottom-up because a tier can only be refilled from the tiers below it (memory from Redis, both from the store), so a request arriving mid-flush cannot copy a stale entry into a tier that is already done. The memory tier is private to a pod, so the broadcast is what clears the other replicas' copies. Returns `{ flushed: true, tenantSchema, namespace, broadcastReceivers, timestamp }`; `broadcastReceivers` is the number of subscribers that got the message, the origin included, so a healthy flush reports the replica count (pub/sub is fire-and-forget: a replica that is down or mid-reconnect at that moment misses it). A tier that could not be cleared — Redis unreachable (`RedisCacheLayer.deleteByPrefix` throws while disconnected), a store sweep that could not list the prefix or delete an object of the tenant (`deleteTenant` returns `complete: false`), or a sweep that threw — answers 503 `TENANT_FLUSH_INCOMPLETE` after the remaining tiers and the broadcast (so does a tenant feed it could not re-read), so Django's flush task retries. The flush drops cached copies only: the originals stay on `static-svc`, so a request for a known URL is fetched and cached again. `tenantSchema` must match `/^[a-z_][a-z0-9_]{0,62}$/`; the endpoint is fail-closed without `INTERNAL_ADMIN_SECRET`.

**Requests during a flush and the flush epoch.** `TenantCacheEpochs` is an in-process counter per tenant; a flush advances it **before each tier** it clears (the origin and each peer alike). `CacheImageResourceOperation.setup()` records it in `ctx.flushEpoch`. Every write that can put an entry back is fenced: `persist()` (layered set) and the store write after it, the store-hit backfill in `checkResourceExists()`, and the Redis→memory backfill inside `MultiLayerCacheManager.lookup()` (the operation passes `() => flushedSince(ctx)` as `isStale`). Each is skipped when the epoch already moved and removes itself when it moves during the write. Together with the bottom-up order this means no write of data read before a tier was cleared survives that clear; a request that was already running still answers with its own result. `ImageStreamService` puts the epoch in the request-deduplicator key (`{epoch}:{id}`), so a request that starts after a flush never joins work that began before it; because two requests for one id can then run at once, every request names its own download temp file (`ctx.tempToken`: `{id}.{token}.rst`). If an old request discards its copy after a newer-epoch request cached the same id, the newer copy goes with it: one extra cache miss, never stale data. The negative cache (5 min) is not fenced.
