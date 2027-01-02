---
title: Renditions - presets, the rendition store and pre-generation
description: Which sizes and qualities the media stream produces, the bucket every replica shares, and how an upload's renditions are made before anyone asks.
---

# Renditions: presets, the rendition store and pre-generation

A **rendition** is one processed image: a source, a size, a crop, a format and a quality. This page
explains the three things that keep the cost of making renditions away from visitors: presets, a shared
store and pre-generation.

Read it before you change which sizes are served, the bucket or the pre-generation job.

## Presets

Clients choose sizes, and stored HTML keeps old URLs. So `toRendition`
(`common/utils/rendition.util.ts`) maps every request to a preset before it is hashed. The service only
makes and stores presets.

| In the request | What is served |
|---|---|
| A [contract size](#contract-sizes) or a [learned size](#learned-sizes) | Exactly that size |
| Any other width | The next step of `RENDITION_WIDTHS`: 29 steps from 64 to 2048 px |
| Any other height, both axes set | The height that keeps the requested aspect ratio at the new width |
| Any other height alone | The next step, and the width stays 0 |
| 0 x 0 (the original size), or wider than 2048 | 2048 px wide |
| AVIF quality | The requested value, capped at `PROCESSING_AVIF_MAX_QUALITY` |
| WebP, JPEG or PNG quality | 75, 80, 85, 90 or 100: the next one at or above the request |
| GIF or TIFF quality | 100, which the encoder ignores |
| `position` | `centre` becomes `center`. `inside`, `outside` and `fill` ignore it, so they share `center` |

- No URL is refused for its size, so links in stored HTML, feeds and emails keep working.
- Presets bound the work and the storage that a client enumerating sizes can cause.
- A rendition is never smaller than requested, except past 2048 px. A smaller source is never enlarged.
- A preset maps to itself, so pre-generated renditions and live requests share one cache identity.
- `fit`, `background` and `trimThreshold` are not changed.
- A request whose aspect ratio would break the pixel budget after rounding up is kept as asked.
- Changing the ladder re-keys only the renditions it changes. It needs no `PROCESSING_VERSION` bump.

## Contract sizes

Contract sizes are listed in `RENDITION_SIZES_CONTRACT`, by default
`1200x630,1200x675,1200x900,1200x1200`. Another service states them as metadata beside the URL, so
they must never be rounded.

The storefront writes them as `og:image:width` and `height`, and as the sizes of an article's
schema.org images. **Keep every size the storefront states in the list.**

- A contract size is exact on every pod from the first request, with or without Redis.
- It is never counted, seeded or evicted, and it takes no learned slot.
- Both axes must be set. An entry past the width cap, the height cap or the pixel budget stops the
  service at start.

### The size served for a contract size

With `fit=cover`, a source smaller than the box gets a smaller box of the same shape, never an
enlargement (`boxWithinSource`).

1. If the source covers the box on both axes, the box is served.
2. Otherwise the axis with the smaller `sourceAxis / requestAxis` ratio takes the source's size.
3. The other axis is `Math.round(otherAxis * (sourceAxis / requestAxis))`, never past the source.

A 1080 x 1080 upload asked for 1200 x 630 is served as 1080 x 567. The storefront computes the same
expression in the same order, in a double, where a .5 case can round down. A 440 px wide upload asked for
1200 x 675 is 440 x 247, not 248. `webp-image-manipulation.job.real-sharp.spec.ts` pins this.

## Learned sizes

The storefront's other sizes are learned from traffic, so a new one becomes exact without a code change
(`Cache/services/rendition-size.service.ts`).

1. Each time a requested size is rendered for an upload and stored, it is counted in the Redis hash
   `renditions:sizes:seen`. The count is therefore of renderings, not of requests.
2. At `RENDITION_SIZES_MIN_SOURCES` (10) it moves to the sorted set `renditions:sizes:known`, scored by
   when it was last asked for.
3. A size that goes `RENDITION_SIZES_WINDOW_DAYS` (30) without a request leaves.
4. Past `RENDITION_SIZES_MAX_KNOWN` (300), the least recently asked leaves first.

- `0x0`, a width past 2048 and a size past the pixel budget are never learned.
- A client that probes sizes can hold at most 300 exact, and needs ten renderings for each. The counts
  are pruned too, so the hash cannot grow without bound.
- Requests never wait for Redis. A pod reads the set every minute and reports what it served every 30 s.
- A promoted size is exact at once on the pod that promoted it, and within a minute on the others.
- Without Redis, a pod keeps the last set it read. A pod that never read one rounds every size except
  the contract sizes. This is intended: moving a size to another rendition would cause a wave of misses.
- An empty set is seeded from `common/constants/rendition-size-seed.constant.ts`. A deployment that has
  a set ignores the seed. That file says how to refresh the list.
- Qualities are not learned.

## The rendition store

Behind memory and Redis, every rendition is kept in an S3-compatible bucket (Cloudflare R2), as one
object `{tenant}/{id}` that holds the [image envelope](caching.md#tiers). Every replica shares it, and
it survives a deploy. The store is off while `RENDITION_STORE_ENDPOINT` or `RENDITION_STORE_BUCKET` is
empty.

**It never holds up a request.** A store on a network filesystem could hang and hold the libuv threads
that Sharp uses. This store speaks HTTP over sockets, and every call is bounded:

| Call | Deadline | When it fails |
|---|---|---|
| Read (GET, HEAD) | `RENDITION_STORE_READ_TIMEOUT_MS`, 2 s | A miss: the request is processed |
| Write (PUT, DELETE, LIST) | `RENDITION_STORE_WRITE_TIMEOUT_MS`, 5 s | The image is served uncached |

- The deadline is an abort signal given to the SDK and a race against it, so a stalled socket cannot
  outlive it. The SDK does not retry.
- The read deadline stays below the cost of the encode that a timed-out read causes.
- Five failures in a row open a breaker for 30 s. Reads then miss and writes are skipped. The next call
  after the pause closes it or opens it again.
- A missing object is an answer, not a failure. A missing bucket is a failure.
- The response does not wait for the write. Pre-generation does (`OperationContext.stored`).
- Profile photos are never stored here, so a size that only they are asked in is not learned. See
  [Profile photos](caching.md#profile-photos).
- A [tenant flush](caching.md#flushing-one-store) deletes the tenant's objects, even while the breaker
  is open.
- A lifecycle rule on the bucket, not the service, expires objects after 180 days.

### The bucket and its credentials

- A bucket in the EU jurisdiction is reached only through
  `https://<ACCOUNT_ID>.eu.r2.cloudflarestorage.com`, set in `RENDITION_STORE_ENDPOINT`.
- The credentials are an R2 API token with object read and write on the renditions buckets only:
  `RENDITION_STORE_ACCESS_KEY_ID` and `RENDITION_STORE_SECRET_ACCESS_KEY`. The cluster delivers them
  as a SealedSecret.
- The client sends only the checksums an operation requires, which every S3-compatible server accepts.
- R2 charges for storage and for operations, not for egress. See
  [R2 pricing](https://developers.cloudflare.com/r2/pricing/) and read the bucket's usage in the
  dashboard.
- Usage grows with uploads and renditions. Pre-generation also sends one HEAD per rendition of each
  upload it does not yet know to be complete, again after every pod start.

## Pre-generation

`RenditionGeneratorService` makes an upload's renditions before anyone asks, so the encode cost follows
uploads rather than traffic. It needs the store and `RENDITIONS_MEDIA_DIRECTORY`: the Django media
volume, mounted read-only, laid out as `{dir}/{tenant}/uploads/**`.

It runs on `RENDITIONS_CRON` and compares what is uploaded with what is stored. There is no job queue
and no event to lose, so a restart loses nothing.

### Which renditions

Each rendition the service stores for an upload counts for the upload's folder, such as `products` or
`blog`, in the Redis hash `renditions:catalogue`.

- A rendition made for `RENDITIONS_MIN_SOURCES` (3) sources of a folder belongs to that folder.
- A folder keeps the `RENDITIONS_MAX_PER_SOURCE` (16) most shared.
- A new storefront size or design is therefore learned from its first few uploads.
- If Redis evicts the hash, traffic rebuilds it. Only the passes in between are lost.
- Past 5000 entries, renditions that too few sources share are pruned.

### One pass

1. List the raster uploads. SVG files, profile photos and suspended stores are skipped.
2. Check the store, one HEAD per rendition, until one is missing. At most 8 checks run at once.
   Every rendition is checked, because a refused write or the bucket's expiry can remove any one.
3. Take the uploads that lack a rendition, newest first.
4. Render each missing rendition and write it to the store only. Memory and Redis stay for what
   visitors ask for.

- A pass ends after five minutes, and the next tick scans again.
- The same pass backfills images that were uploaded before.
- An upload seen to be complete is not checked again until a restart or a change in its folder's
  renditions.
- A check that the store cannot answer leaves the upload to the next pass: unknown is not missing.
- A write the store refused also leaves the upload to the next pass.
- When the store's breaker opens, the pass stops and logs an error.
- A Redis lock per upload keeps two replicas off the same one.
- It takes a processing slot only when no request holds or waits for one. A request is therefore
  delayed by at most the encode already running.
- The result is what a live request would produce, with the same headers.

Keep the checks few. Many HEADs at once open many TLS connections, which a pod with a CPU limit cannot
make in time, and the timeouts then open the breaker for live requests.

### Failures

An upload that cannot be rendered is left alone on that pod, so it is not retried every pass.

| Failure | Retried after |
|---|---|
| No whole answer, a 408, 429 or 5xx, an open breaker, a temporary file that cannot be written | 10 minutes |
| Any other, such as a source that is missing, too large or not an image, or a processing timeout | 6 hours |

Each failure writes [one WARN line](observability.md#the-pre-generation-failure-line). A failure while
checking an upload is reported the same way, and fails only that upload, never the pass.

## Overload

A request that needs an encode beyond the admission queue gets 503 with `Retry-After`. A stored
rendition never reaches admission, and pre-generation stores what each folder is shown at. What is left
is the first request for a size or design that nothing has learned yet.

The service never answers with a nearby rendition or with the original instead. The original can be
large, an SVG must not be served unsanitised, and a CDN would keep the stand-in under the real URL.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `RENDITION_STORE_ENDPOINT` | empty (off) | S3 API endpoint |
| `RENDITION_STORE_BUCKET` | empty (off) | The bucket |
| `RENDITION_STORE_ACCESS_KEY_ID`, `RENDITION_STORE_SECRET_ACCESS_KEY` | empty | The token |
| `RENDITION_STORE_READ_TIMEOUT_MS` | 2000 | Deadline of a GET or HEAD |
| `RENDITION_STORE_WRITE_TIMEOUT_MS` | 5000 | Deadline of a PUT, DELETE or LIST |
| `RENDITION_SIZES_CONTRACT` | `1200x630,1200x675,1200x900,1200x1200` | Sizes always served exactly |
| `RENDITION_SIZES_MIN_SOURCES` | 10 | Renderings before a size is learned |
| `RENDITION_SIZES_WINDOW_DAYS` | 30 | Days a learned size lasts without a request |
| `RENDITION_SIZES_MAX_KNOWN` | 300 | Most learned sizes at once |
| `RENDITIONS_MEDIA_DIRECTORY` | empty (off) | Root of the tenants' uploads |
| `RENDITIONS_CRON` | `*/10 * * * *` | When a pass runs. Six fields, with seconds, also work |
| `RENDITIONS_MIN_SOURCES` | 3 | Sources that must share a rendition before it is pre-generated |
| `RENDITIONS_MAX_PER_SOURCE` | 16 | Renditions pre-generated per upload |

## Watching it

| Signal | Meaning |
|---|---|
| `mediastream_rendition_store_operations_total{operation,result}` | `hit`, `miss`, `ok`, `error` or `skipped` (breaker open). `error` then `skipped` is a store outage |
| `mediastream_rendition_backlog_sources` | Uploads missing renditions at the start of the last pass. It should fall to 0 |
| `mediastream_rendition_pregeneration_total{result}` | `generated`, `present`, `yielded` (a request had the slot) or `failed` |
| `mediastream_processing_rejected_total{reason}` | Requests refused by admission. Background yields are not counted |
| `log.cache` on the [request line](observability.md#the-request-line) | `memory`, `redis`, `store` or `miss`. Misses should be rare for uploads older than a pass |

To verify a rollout:

1. Upload an image to a folder that already has uploads.
2. Wait one pass, then request one of the folder's renditions for the new image. `log.cache` must say
   `store`. If it says `memory` or `redis`, that rendition was already requested, so try another.
3. Restart a pod and ask again. It must not say `miss`.

## Source files

| File | What it does |
|---|---|
| `src/MediaStream/common/constants/rendition-presets.constant.ts` | The width ladder, the width cap, the quality ladder |
| `src/MediaStream/common/utils/rendition.util.ts` | `toRendition` |
| `src/MediaStream/Cache/services/rendition-size.service.ts` | Contract and learned sizes |
| `src/MediaStream/API/controllers/media-stream-image.controller.ts` | Applies the preset in `buildResizeOptions` |
| `src/MediaStream/Cache/services/rendition-store.service.ts` | The store, its deadlines and breaker |
| `src/MediaStream/Cache/services/rendition-catalogue.service.ts` | The catalogue per folder |
| `src/MediaStream/Renditions/services/rendition-generator.service.ts` | The pre-generation pass |
| `src/MediaStream/Renditions/services/rendition-source-scanner.service.ts` | Lists the uploads |
| `src/MediaStream/Processing/services/processing-admission.service.ts` | `runAsBackground` |
