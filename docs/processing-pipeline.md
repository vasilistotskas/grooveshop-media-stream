---
title: Processing pipeline - from request to processed image
description: The image URL shapes, the steps of one request, admission control, how Sharp and the SVG sanitiser process a source, and what bounds memory.
---

# Processing pipeline

This page follows one image request from its URL to the bytes sent back. Read it before you change a
route, the validation, the upstream fetch or the processing.

## Image URLs

All routes start with `/media_stream-image/` and every segment is mandatory. The seven option segments
are `{width}/{height}/{fit}/{position}/{background}/{trimThreshold}/{quality}.{format}`.

| Route, before the options | Source | Tenant |
|---|---|---|
| `media/{tenantSchema}/uploads/{imagePath}` | `{BACKEND_URL}/media/{tenantSchema}/uploads/{imagePath}` | from the URL |
| `static/images/{image}` | `{BACKEND_URL}/static/images/{image}` | `public` |
| `youtube/{videoId}` | YouTube's image host | `public` |

`imagePath` may hold several segments. A media URL without a tenant segment matches no route and is a
404. The routes are defined in `API/config/image-sources.config.ts`.

| Option | Accepted |
|---|---|
| `width`, `height` | 0 to 8192, where 0 leaves the axis unset. Together at most 7680 x 4320 pixels |
| `fit` | `contain`, `cover`, `fill`, `inside`, `outside` |
| `position` | `center`, `centre`, a side, a compass point, `entropy` or `attention` |
| `background` | `transparent`, or a hex colour with `#` written as `%23`, such as `%23ffffff`. Anything else becomes white |
| `trimThreshold` | 0 to 100, where 0 means no trim |
| `quality` | 1 to 100 |
| `format` | `webp`, `jpeg`, `png`, `gif`, `tiff`, `avif`, `svg` |

## One request

1. The controller percent-decodes the path, up to three times, and matches a route. No match is a 404.
2. `RequestValidatorService` checks every parameter. Anything wrong is a 400, so the steps after it
   can assume clean input.
3. A suspended store is refused with a 503 and `Cache-Control: no-store`, before any cache is read.
   It is a 503 because the store exists and the condition is temporary, so crawlers keep its images
   indexed. Static images and YouTube posters have no store in their URL and are never refused.
4. `UrlBuilderService` builds the upstream URL. A host outside the
   [allowlist](operations.md#upstream-fetches) is a 400.
5. The size, position and quality are mapped to a [preset](renditions.md#presets), and that request is
   hashed into the cache identity.
6. A [cached copy](caching.md) is sent, or answered 304.
7. On a miss, concurrent requests for the same identity share one run (`RequestDeduplicator`).
8. `ResourceFetcher` downloads the source and applies the [source limits](image-limits.md).
9. `ImageFormatProcessor` processes the source as SVG or raster, and the result is cached and sent.

A failure in steps 6 to 9 serves the [default image](caching.md#the-default-image). The exceptions are
a capacity refusal (503) and a default image that fails too (500).

## YouTube posters

The service serves a video's poster so that a store's visitor contacts nobody but the store until they
press play (`common/utils/youtube-poster.util.ts`).

- A portrait frame asks for `oardefault`, the video's own shape. Any other asks for `maxresdefault`.
- On a 404, and only then, the next smaller picture is tried, down to `hqdefault`.
- The host `i.ytimg.com` is allowed by code and is outside the circuit breaker. A YouTube outage
  therefore costs posters and nothing else.

## Admission control

There is no job queue: every request is processed while it waits. `ProcessingAdmissionService` bounds
how much runs at once, for every Sharp pipeline and every SVG sanitisation.

| Setting | Default | Meaning |
|---|---|---|
| `PROCESSING_MAX_CONCURRENT` | 0 | Pipelines running at once. 0 means `PROCESSING_CPU_CORES` rounded up |
| `PROCESSING_MAX_QUEUE` | 16 | Requests that may wait for a slot |
| `PROCESSING_QUEUE_TIMEOUT_MS` | 10000 | Longest wait for a slot |
| `PROCESSING_TIMEOUT_SECONDS` | 20 | Deadline of one pipeline or sanitisation. 0 disables it |

- Past the queue or the wait, the request gets 503 with `Retry-After` (`ProcessingOverloadedError`).
- Past the deadline, it gets 503 (`ProcessingTimeoutError`).
- Neither serves the default image, which a client or CDN could keep for a healthy URL.
- [Pre-generation](renditions.md#pre-generation) takes a slot only when no request wants one.
- `mediastream_processing_pipelines{state}` shows occupancy, and
  `mediastream_processing_rejected_total{reason}` counts refusals.

## Raster sources

`Processing/jobs/webp-image-manipulation.job.ts` runs one Sharp pipeline: EXIF orientation, trim,
resize, sharpen, encode.

- The output format is the one in the URL. There is no `Accept` negotiation and no `Vary` header.
  `format=svg` produces PNG bytes.
- A source is never enlarged. The box shrinks to fit the source and keeps the requested aspect ratio
  (`boxWithinSource`). A single requested axis is capped at the source's.
- A reduction of more than 2x is followed by a light sharpen (sigma 0.5).
- Trim runs on a shrunk working copy of at least 1024 px or twice the target. Sharp cannot shrink on
  load with a trim, so trimming the full source would decode all of it.

| Format | Encoder settings |
|---|---|
| AVIF | effort 3, 4:4:4 chroma. A higher effort costs several times the encode time for little gain |
| WebP | effort 4, smart subsampling |
| JPEG | progressive, `mozjpeg` |
| PNG | palette below quality 95 |
| GIF, TIFF | quality is ignored |

`PROCESSING_AVIF_MAX_QUALITY` (default 55) caps the AVIF quality. The bar is a SSIMULACRA2 score of 72
against a lossless resize. At 55 the worst test image scores about 3 points above it. At 50 it barely
passes, and at 60 the files are larger than they need to be. Check a new value the same way.

The constants are in `common/constants/image-encoding.constant.ts`. Bump `PROCESSING_VERSION` there with
any change to the produced bytes, or the old output stays cached. The AVIF cap needs no bump, because
the capped value is part of the hashed request.

## SVG sources

- `DOMPurify` sanitises the file in a worker thread with a 128 MB heap cap and the pipeline's
  deadline. Scripts, event handlers, links and embedded images are removed.
- If the sanitiser passes its deadline, the request gets 503. If it fails in another way, the default
  image is served. An unsanitised SVG is never used.
- The sanitised SVG is then rasterised like any source. A 0 x 0 request maps to the 2048 px preset, so
  the route never answers with SVG markup.

## Memory

- `SharpConfigService` sets libvips at boot: `max(2, min(4, floor(cores * 2)))` threads from
  `PROCESSING_CPU_CORES`, a 100 MB operation cache of 20 files and 150 items, and SIMD on.
- The production image preloads `jemalloc` and sets `MALLOC_ARENA_MAX=2`, because libvips fragments
  glibc's allocator.
- The Node heap is capped at 512 MB, because image bytes live outside it.

## Source files

All paths are under `src/MediaStream/`.

| File | What it does |
|---|---|
| `API/config/image-sources.config.ts` | The routes and their upstream URLs |
| `API/controllers/media-stream-image.controller.ts` | Route matching, suspension check, preset |
| `API/services/request-validator.service.ts` | Parameter checks |
| `API/services/image-stream.service.ts` | Cache lookup, 304, shared runs, the default image |
| `Cache/operations/cache-image-resource.operation.ts` | The work of a miss |
| `Cache/operations/resource-fetcher.service.ts` | Download and source limits |
| `Cache/operations/image-format-processor.service.ts` | SVG or raster |
| `Cache/utils/svg-sanitizer.util.ts` | The SVG sanitiser |
| `Processing/jobs/webp-image-manipulation.job.ts` | The Sharp pipeline |
| `Processing/services/processing-admission.service.ts` | Admission control |
| `Processing/services/sharp-config.service.ts` | libvips settings |
