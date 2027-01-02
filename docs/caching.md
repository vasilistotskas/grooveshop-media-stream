---
title: Caching - memory, Redis, the rendition store and the per-tenant flush
description: Where the media stream keeps a processed image, for how long, what a browser or CDN may keep of it, and how one store's images are removed from every tier and replica.
---

# Caching

This page says where a processed image is kept, for how long, and how it is removed. Read it before
you change a cache tier, a TTL, a `Cache-Control` header or the tenant flush.

## Tiers

A request looks in the tiers in this order, and the first hit wins.

| Tier | Where it lives | Shared by the replicas | Code |
|---|---|---|---|
| `memory` | `node-cache`, inside the pod | no | `Cache/services/memory-cache.service.ts` |
| `redis` | the service's Redis | yes | `Cache/services/redis-cache.service.ts` |
| `store` | an S3-compatible bucket, Cloudflare R2 in the cluster | yes | `Cache/services/rendition-store.service.ts` |

- `MultiLayerCacheManager` holds memory and Redis. The [rendition store](renditions.md#the-rendition-store)
  is not one of its layers.
- `CacheImageResourceOperation` reads the store after both layers miss, and writes it after processing.
- A Redis hit is copied into memory, for no longer than Redis keeps it.
- A store hit is copied into memory and Redis.
- The two copies above and the store write do not hold up the response. On a miss, the response does
  wait for the memory and Redis write.
- Keys are `image:{tenantSchema}:{id}`, and store objects are `{tenantSchema}/{id}`. Shared images use
  the schema `public`.
- Redis and the store hold an image in one binary envelope: a `0x00` byte, the metadata length, the
  metadata JSON, then the image bytes (`Cache/utils/image-envelope.util.ts`).
- `CACHE_FILE_DIRECTORY` is not a tier. It is scratch space for downloads in flight and for the
  default image's renditions.

## Lifetimes

| What is kept | Set by | Default |
|---|---|---|
| An image in memory and Redis | `CACHE_IMAGE_PRIVATE_TTL` | 180 days |
| An image in a browser or CDN | `CACHE_IMAGE_PUBLIC_TTL` | 360 days |
| A source that answered with an error status | `CACHE_IMAGE_NEGATIVE_TTL` | 5 minutes |
| An object in the rendition store | a lifecycle rule on the bucket | 180 days |

- The negative cache remembers an upstream answer of 400 or above, so a missing source is not asked
  for again. A network fault or a body that timed out is not recorded.
- `REDIS_TTL` and `CACHE_MEMORY_DEFAULT_TTL` apply only to a write that names no TTL. They do not
  shorten image entries.
- An entry can leave earlier than its TTL. Memory is bounded by `CACHE_MEMORY_MAX_SIZE` and
  `CACHE_MEMORY_MAX_KEYS`, and Redis by its own memory limit.
- A full memory tier evicts the writing tenant's entries first, soonest to expire first. One busy store
  therefore pays for its own pressure.
- There is no access counting and no cache warming. Pre-generation writes the store only, so that it
  does not push visitors' entries out of memory and Redis.

## Response headers

An image is sent with `max-age` and `s-maxage` of the public TTL, `public` and `immutable`. It also
carries `stale-while-revalidate` of 7 days and `stale-if-error` of 30 days, a weak `ETag`,
`Last-Modified`, `Expires` and `X-Content-Type-Options: nosniff`.

A request with `If-None-Match` or `If-Modified-Since` is answered 304 when a cached copy matches.
Profile photos have [their own rules](#profile-photos).

## The default image

A request whose image cannot be produced is answered 200 with `public/default.png`, under the image's
own URL. It is resized and encoded like the requested image, with 800 or 600 px for a width or a height
that is not set. `ImageStreamService` limits what a cache may keep of it (`fallbackCachingOf`).

| Cause | `Cache-Control` |
|---|---|
| The source is missing: an upstream 4xx other than 408 and 429, also from the negative cache | `public` for `CACHE_IMAGE_NEGATIVE_TTL` |
| The source file is too large or not a supported format | the same |
| Anything else: a network fault, a timeout, a 408, 429 or 5xx, an open breaker, an SVG the sanitiser gave up on, a processing error | `no-store`, so a passing failure never hides a healthy image |

Two failures get no default image. A capacity refusal is a 503, and a default image that cannot be
produced is a 500.

## Profile photos

A profile photo that its owner removes has to disappear, copies included. Files under a tenant's
`uploads/users/` are therefore kept differently from every other image
(`common/utils/profile-photo.util.ts`).

- A copy may be handed out for five minutes (`PROFILE_PHOTO_LIFETIME_MS`) from when its original was
  asked for.
- That time is stamped before the upstream request (`originalRequestedAt` in the metadata) and travels
  with the copy.
- It is checked every time a copy is handed out. An image that took longer than that to make is
  answered 503.
- A photo in use is therefore made again about once an hour for each size.
- Only memory and Redis hold them. The rendition store is not read or written, and pre-generation skips
  the folder.
- The bucket can still hold photos that an earlier release of this service stored there. Nothing reads
  them, and the bucket's expiry or a tenant flush removes them.
- A browser and Cloudflare may keep a photo for an hour at most (`PROFILE_PHOTO_CACHE_SECONDS`), on a
  200 and a 304, with no stale time.
- The `s-maxage` directive stops Cloudflare serving an expired copy while this service is down.
- Cloudflare raises a shorter `max-age` to the zone's Browser Cache TTL, if that is longer.
- A photo has one address: each path segment percent-encoded once, none empty or `.`. Any other
  spelling is a 400. The storefront writes that form, and Django purges it. Other images keep all
  their spellings.

Django relies on the five minutes (`src/user/services/photo_removal.py` in `grooveshop-django-api`).
It deletes the original, waits longer than a copy can live (`PURGE_DELAY`), then purges Cloudflare.
No call to this service is needed. The two services' clocks must agree well within that wait's margin.

- To make the lifetime longer, change Django first, and this service once that is in production.
- A release of this service without `profile-photo.util.ts` keeps photos like any other image. Before
  you roll back to one, roll Django back to a release without `PURGE_DELAY`, and let that rollout
  finish. Such a Django release flushes the whole store when a photo is removed.

## Flushing one store

Django calls this when a store is suspended, reactivated or destroyed.

```http
POST /admin/cache/flush-tenant
x-internal-secret: <INTERNAL_ADMIN_SECRET>
Content-Type: application/json

{ "tenantSchema": "acme" }
```

`tenantSchema` must match `/^[a-z_][a-z0-9_]{0,62}$/`. Without `INTERNAL_ADMIN_SECRET` the endpoint
refuses every call. It answers `{ flushed, tenantSchema, namespace, broadcastReceivers, timestamp }`.

The replica that takes the request does this (`TenantFlushService`):

1. Re-reads Django's tenant feed, so a suspension or reactivation applies at once.
2. Deletes the tenant's objects in the rendition store, also while the store's breaker is open.
3. Deletes `image:{tenant}:*` from Redis.
4. Deletes the same keys from its memory.
5. Publishes the tenant on the Redis channel `mediastream:tenant-flush:{REDIS_DB}`.

Every other replica then runs steps 1 to 4 itself. The broadcast is what reaches their memory tiers,
which are private to each pod.

The tiers are cleared bottom-up, because a tier can be refilled from the ones below it. A request that
arrives during a flush therefore cannot copy a stale entry into a tier that is already done.

- `broadcastReceivers` counts the subscribers, this replica included, so a healthy flush reports the
  number of replicas.
- Pub/sub is fire-and-forget: a replica that is down or reconnecting misses the message.
- The answer is 503 `TENANT_FLUSH_INCOMPLETE` when the feed or one of this replica's tiers failed. The
  other steps and the broadcast still run, and Django's flush task retries.
- A flush removes cached copies only. The originals stay, so a later request makes the image again.

### Requests running during a flush

`TenantCacheEpochs` is a counter per tenant in each process. A flush advances it before each tier it
clears, and a request records it when it starts (`ctx.flushEpoch`).

- Every write of an image is fenced: the memory and Redis write, the store write and both backfills.
  A write is skipped when the counter has moved, and removes itself when it moves during the write.
- A running request still answers with its own result.
- That removal can also take a newer copy that a later request cached under the same id. This costs one
  extra miss and never serves stale data.
- The deduplicator key holds the counter (`{epoch}:{id}`), so a request that starts after a flush never
  joins work that began before it.
- Each request names its own temporary file (`{id}.{token}.rst`), because two can now run for one id.
- The negative cache is not fenced.

## Clearing everything

`pnpm run cache:clear`, run from the repository root, empties the whole Redis database with
`FLUSHDB` and deletes the scratch files. That removes the rate-limit counters, the breaker state and
the rendition records too. It takes `--redis-only` and `--files-only`, and reads `REDIS_*` and
`CACHE_FILE_DIRECTORY` or the matching flags. The rendition store is cleared only per tenant, by the
flush above.

The command does not reach the memory tier of a running pod. Restart the pods to empty it.

Inside the service, `RedisCacheService.clear()` deletes `image:*` with `SCAN` and never uses
`FLUSHDB`, because the database holds more than images.

## Metrics

- `mediastream_cache_operations_total{operation,cache_type,status}` covers memory and Redis.
- A hit is one sample, with the tier that answered as `cache_type`. A miss in both is one sample with
  `cache_type="multi-layer"`, so a hit ratio needs both kinds.
- Writes and deletes are counted as `multi-layer`, and a failed read or write carries the tier's name.
  A flush adds a `clear` for each tier, and the memory tier adds its expiries.
- `mediastream_rendition_store_operations_total{operation,result}` covers the store.
