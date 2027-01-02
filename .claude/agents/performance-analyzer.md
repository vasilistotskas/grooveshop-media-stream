---
name: performance-analyzer
description: >
  Review media-stream changes for regressions in the image-processing hot
  path: Sharp pipeline concurrency and cache limits, per-request buffering,
  cache-layer round trips, and synchronous work on the request thread. Use
  after touching anything under src/MediaStream/Processing/, Cache/ or
  Renditions/.
tools: Read, Grep, Glob
---
# Performance Analyzer

Review code changes for performance regressions in the image-processing hot path.

## Focus Areas

### 1. Sharp Pipeline
- `src/MediaStream/Processing/services/sharp-config.service.ts` — concurrency formula `max(2, min(4, floor(cpuCores * 2)))`, 100MB cache, 20 files, 150 items. Don't raise these without measuring memory ceiling.
- `src/MediaStream/Processing/jobs/webp-image-manipulation.job.ts` — every `sharp()` call on a fetched source must use `SHARP_INPUT_PIXEL_LIMIT` (`image-limits.constant.ts`) as `limitInputPixels` to prevent decompression bombs.
- AVIF encoder tunables (`image-encoding.constant.ts`: effort 3, 4:4:4) — raising effort costs 4-8x encode time; bump `PROCESSING_VERSION` with any change to produced bytes. The quality ceiling is `PROCESSING_AVIF_MAX_QUALITY` (default 55), clamped before hashing, so changing it needs no version bump.
- Watch for new `await sharp(...)` calls inside per-request hot paths without size gating.

### 2. Synchronous Processing
- There is NO background queue: every request is processed synchronously through `CacheImageResourceOperation.execute()` (fetch via `ResourceFetcher`, processing via `ImageFormatProcessor`). Any change that adds unbounded synchronous work to this path multiplies per-request latency.
- The streaming size guard in `Cache/operations/resource-fetcher.service.ts` aborts downloads that exceed the per-format `MAX_FILE_SIZES` limit even when Content-Length lies. Don't remove it.

### 3. Image Limits
- `src/MediaStream/common/constants/image-limits.constant.ts` — 8192×8192 max dimensions, 7680×4320 max total pixels, per-format file sizes in `MAX_FILE_SIZES`, keyed on the sniffed format. This constant is the single source — the fetcher's streaming guard and `ResourceValidationService.validateFileSize` both read it.
- Raising any limit needs a justification comment + memory math.

### 4. Cache Backfill (Fire-and-Forget)
- `src/MediaStream/Cache/services/multi-layer-cache.manager.ts` — `backfillLayers()` MUST stay non-awaited from the request path (errors are logged, not awaited). An accidental `await` here serializes every cache hit on the slowest layer.
- `src/MediaStream/Cache/services/rendition-store.service.ts` — every call has a deadline and a breaker, and the response never waits for the store write (`ctx.stored`). A new `await` on the store inside the request path, or a retry, makes a slow store a slow request.

### 5. Background Work
- `runAsBackground` (`Processing/services/processing-admission.service.ts`) must keep yielding at once (`BackgroundYieldError`) when a request holds or awaits a pipeline slot. Pre-generation that queues behind requests, or in front of them, makes the cron a latency source.

### 6. Request Deduplication
- Removing or weakening `RequestDeduplicator` (60s timeout, ref counting) lets concurrent identical requests each hit Sharp — quadratic CPU/memory regression under load.

## Review Process

1. Read changed files completely. You cannot run `git`, so take the deltas from the diff or file list you were given.
2. For each change in `Processing/`, `Cache/`, `API/services/image-stream.service.ts`, or Sharp call sites, apply the focus areas above.
3. Cross-check that any new `sharp()` call on a fetched source passes `limitInputPixels: SHARP_INPUT_PIXEL_LIMIT`.
4. Flag only HIGH-CONFIDENCE regressions with file:line. Estimate impact (per-request latency or memory ceiling).
5. Rate findings: CRITICAL (DoS risk / OOM) / HIGH (measurable regression) / MEDIUM (suboptimal but bounded).
