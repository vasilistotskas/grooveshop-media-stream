---
title: Media stream request logs and metrics
description: The structured log line every image request writes, the pre-decode and pre-generation lines, the Prometheus metrics, and the LogsQL and PromQL queries that use them.
---

# Media stream request logs and metrics

This page describes what the service logs and measures for images. Read it when you investigate a slow,
failing or refused image, or a crashed pod, and before you change a log field or a metric.

Every image request writes one structured line when its response closes, whatever answered it. A miss
also writes a line before decoding, so a request that crashes the process can still be found.

## The request line

In production Nest writes one JSON object per line, with the fields at the top level beside `level`,
`context` and `message`. Vector puts every key under `log.*`, and `message` becomes `_msg`
(`manifests/app-constructs/victoria-logs/values.yaml` in `grooveshop-infrastructure`). Log alerts and
Grafana's level colours depend on these fields. Outside production the log is coloured text.

```json
{"level":"log","pid":1,"timestamp":1790000000000,"message":"image ok 200 143ms","context":"ImageRequest",
 "correlation_id":"3f0c…","schema":"acme","source":"UPLOADED_MEDIA",
 "path":"media/acme/uploads/products/a.png/640/480/cover/centre/transparent/0/80.avif",
 "width":640,"height":480,"fit":"cover","position":"centre","format":"avif","quality":80,
 "cache":"miss","input_format":"png","input_bytes":812345,"output_format":"avif","output_bytes":23456,
 "admission_wait_ms":12,"duration_ms":143,"status":200,"outcome":"ok"}
```

`log.context:="ImageRequest"` selects exactly these lines. A field with no value is left out, not written
as `null`.

| Field | Type | Meaning |
|---|---|---|
| `correlation_id` | string | The response's `x-correlation-id`. Other lines of the request carry it in their message prefix |
| `schema` | string | Tenant schema from the URL, or `public`. Not validated on a 400, cut at 64 characters |
| `source` | string | `UPLOADED_MEDIA`, `STATIC_IMAGES` or `YOUTUBE_POSTER`. Absent when no route matched |
| `path` | string | The decoded path under `/media_stream-image/`, cut at 512 characters. Never the query string |
| `width`, `height`, `quality` | number | As requested. Absent when the segment is not a number |
| `fit`, `position`, `format` | string | As requested, cut at 64 characters. `format` is the requested output format |
| `cache` | string | `memory`, `redis`, `store` or `miss`. Absent when the request never reached the lookup |
| `coalesced` | boolean | `true` when the request waited for another request's run. It then has no input fields |
| `input_format` | string | The detected source format. Absent for a cache hit or an unrecognised file |
| `input_bytes` | number | Bytes downloaded, or the declared `Content-Length` for a source refused on it |
| `output_format`, `output_bytes` | string, number | What was sent, the default image included. Absent for a 304 or an error body |
| `admission_wait_ms` | number | Time spent waiting for processing slots, including a wait that ended in a 503 |
| `duration_ms` | number | From the request log middleware to the response closing |
| `status` | number | HTTP status sent |
| `outcome` | string | See the next table |
| `error` | string | Class name of the error that decided the response, such as `ProcessingOverloadedError` |

### Outcomes

| `outcome` | Status | `level` | When |
|---|---|---|---|
| `ok` | 200 | `log` | The image was served, cached or freshly processed |
| `not_modified` | 304 | `log` | A conditional request matched the cached copy |
| `fallback` | 200 | `log` | The default image, because fetching or processing failed |
| `rejected` | 200 | **`warn`** | The default image, because the source was refused: too large, not a supported format, or an SVG the sanitiser gave up on |
| `overloaded` | 503 | `log` | Admission control refused the request |
| `timeout` | 503 | `log` | A pipeline or the SVG sanitiser passed `PROCESSING_TIMEOUT_SECONDS` |
| `suspended` | 503 | `log` | The store is suspended. Sent with `Cache-Control: no-store` |
| `invalid` | 4xx | `log` | Validation failed or no route matched |
| `rate_limited` | 429 | `log` | The rate limit refused it |
| `error` | 5xx | `log` | Anything else, such as `DefaultImageFallbackError` |
| `aborted` | any | `log` | The client left before the response finished. `status` is what would have been sent |

The request line holds numbers, short strings and fixed values. Keep image bytes, headers and the query
string out of it, so that it never carries a token or a cookie.

## Where a failure is logged

The request line records only the error's class name. The detail is in a separate line, written where
the cause is known.

| Cause | Level | Written by |
|---|---|---|
| The upstream answered 4xx | WARN | `FetchResourceResponseJob` (status and URL), and `ResourceFetcher` (negative-cache entry) |
| The upstream answered 5xx, or a network fault | ERROR | `FetchResourceResponseJob` and `HttpClientService` |
| The body broke off or passed `HTTP_BODY_TIMEOUT` | ERROR | `ResourceFetcher` |
| A repeat request within the negative cache's TTL | debug | `ResourceFetcher` (`Negative cache hit`) |
| A refused source | WARN | `CacheImageResourceOperation` (`Source refused: …`) |
| The SVG sanitiser failed | ERROR | the sanitiser, with the worker's error |
| Anything else that fails on a miss | ERROR | `CacheImageResourceOperation` |
| An error sent to the client | WARN for 4xx and capacity or suspension 503s, else ERROR | the exception filter |
| Any response with status 500 or above, expected 503s included | ERROR | `TimingMiddleware` (`FAILED REQUEST`) |

A missing source, or one refused for its file size or format, writes no ERROR line, so a broken link or
an oversized file pages no one. An SVG that the sanitiser fails on does write one.

## The pre-decode line

A miss writes one line after the download and before Sharp or the SVG sanitiser sees the bytes. Cache
hits and pre-generation do not write it.

```json
{"level":"log","message":"image decode png 812345B","context":"ImageDecode","correlation_id":"3f0c…",
 "schema":"acme","source":"UPLOADED_MEDIA","path":"media/acme/uploads/products/a.png/…",
 "resource_id":"9b1e…","input_format":"png","input_bytes":812345}
```

A decode that kills the process leaves no request line, but this line is already out. **A decode line
with no request line of the same `correlation_id` was running when the pod died.**

## The pre-generation failure line

Pre-generation has no request, so it writes no request line. An upload it cannot render writes one line
at WARN and is then [left alone for a while](renditions.md#failures). Each replica keeps its own list,
so two replicas may each write it once.

```json
{"level":"warn","message":"Rendition of acme/products/photo.jpg at 1200x630 avif not generated, left alone for 360 min: Declared Content-Length 9263001 bytes exceeds the jpeg limit",
 "context":"RenditionGeneratorService","schema":"acme","upload":"products/photo.jpg",
 "width":1200,"height":630,"fit":"cover","position":"entropy","format":"avif","quality":55,
 "error_class":"UpstreamResourceTooLargeError","error":"Declared Content-Length 9263001 bytes exceeds the jpeg limit","retry_in_minutes":360}
```

`upload` is the path under the tenant's `uploads/`, and the other fields name the rendition that failed.
Which uploads failed, and why:

```logsql
_time:1d kubernetes.pod_namespace:="grooveshop" kubernetes.container_name:="media-stream" log.context:="RenditionGeneratorService" log.level:="warn" log.upload:*
  | stats by (log.schema, log.upload, log.error_class) count()
```

The pass summary, `Rendition pre-generation: … N failed`, and
`mediastream_rendition_pregeneration_total{result="failed"}` count the same failures.

## Metrics

`GET /metrics` serves them in Prometheus format behind a [bearer token](operations.md#endpoints), and
every name starts with `mediastream_`.

| Metric | Type | Labels | Recorded |
|---|---|---|---|
| `mediastream_image_requests_total` | counter | `outcome`, `format`, `cache` | Once per image request |
| `mediastream_image_request_duration_seconds` | histogram | `outcome`, `cache` | Same time as `duration_ms` |
| `mediastream_image_input_bytes` | histogram | `format` (detected) | Once per completed upstream download. Pre-generation counts, a waiting request does not |

Other metrics these pages refer to are `mediastream_cache_operations_total`,
`mediastream_image_processing_duration_seconds`, `mediastream_processing_pipelines`,
`mediastream_processing_rejected_total` and `mediastream_http_requests_total`.

### Labels are closed sets

- `outcome` is a value from the table above. `cache` is `memory`, `redis`, `store`, `miss` or `none`.
- `format` is a supported output format or `none`, so the request counter has at most 11 x 8 x 5 series.
- The input histogram's `format` is one of the seven detected formats.
- The HTTP `route` label is the registered route pattern, or `unmatched`. It is never the client's path.
- **No metric carries the tenant schema or a client path.** Anyone can send any schema that matches the
  pattern, and each new value would be a new series. The tenant feed lists hostnames and suspended
  stores, not every schema. Get per-tenant numbers from the `schema` log field.

## Queries

LogsQL runs in vmui at `logs.grooveshop.space/select/vmui`. Start each query with the time range and the
container. The queries below write this prefix as `…`:

```logsql
_time:1h kubernetes.pod_namespace:="grooveshop" kubernetes.container_name:="media-stream" log.context:="ImageRequest"
```

### Which image crashed a pod

The decodes that never finished are the suspects:

```logsql
_time:1d kubernetes.pod_namespace:="grooveshop" kubernetes.container_name:="media-stream"
  log.context:in("ImageDecode", "ImageRequest")
  | stats by (log.correlation_id, log.schema, log.path, log.input_format, log.input_bytes)
      count() if (log.context:="ImageDecode") decoded,
      count() if (log.context:="ImageRequest") finished
  | filter decoded:>0 finished:=0
```

### Other queries

```logsql
# A file with a raster extension that was read as SVG. Check its first bytes: it may really be SVG.
… log.input_format:="svg" log.path:~"\\.(png|jpe?g|webp|gif|avif|tiff?)/"

# Refused sources, by reason and tenant
… log.outcome:="rejected" | stats by (log.error, log.schema) count() as n

# Outcome mix per tenant
… | stats by (log.schema, log.outcome) count() as n

# Slowest misses, with what was asked for
… log.cache:="miss" | sort by (log.duration_ms) desc | limit 20
  | fields _time, log.path, log.input_format, log.input_bytes, log.output_format, log.admission_wait_ms, log.duration_ms

# Latency by cache tier
… log.outcome:="ok" | stats by (log.cache) quantile(0.5, log.duration_ms) p50, quantile(0.95, log.duration_ms) p95, count() n

# Largest sources fetched
… log.input_bytes:>2000000 | sort by (log.input_bytes) desc | limit 20

# Every line of one request, when a client reports it (other lines carry the id as a message prefix)
_time:1d kubernetes.container_name:="media-stream" ("3f0c…" or log.correlation_id:="3f0c…")
```

### PromQL

```promql
# Requests per second by outcome
sum by (outcome) (rate(mediastream_image_requests_total[5m]))

# End-to-end cache hit ratio (requests that reached the lookup)
sum(rate(mediastream_image_requests_total{cache=~"memory|redis|store"}[5m]))
  / sum(rate(mediastream_image_requests_total{cache!="none"}[5m]))

# p95 latency of served images, per cache tier
histogram_quantile(0.95, sum by (le, cache) (rate(mediastream_image_request_duration_seconds_bucket{outcome="ok"}[5m])))

# Refused sources per minute
sum(rate(mediastream_image_requests_total{outcome="rejected"}[5m])) * 60

# p95 source size per sniffed format
histogram_quantile(0.95, sum by (le, format) (rate(mediastream_image_input_bytes_bucket[1h])))
```

## Source files

| File | What it does |
|---|---|
| `src/MediaStream/API/middleware/image-request-log.middleware.ts` | Creates the record, writes the line and the metrics sample |
| `src/MediaStream/Correlation/utils/image-request-log.util.ts` | The record, the outcome and cache values, `currentImageRequest()` |
| `src/MediaStream/API/controllers/media-stream-image.controller.ts` | Fills in the source, schema, path and options |
| `src/MediaStream/API/services/image-stream.service.ts` | Fills in the cache result, outcome and output |
| `src/MediaStream/Cache/operations/resource-fetcher.service.ts` | Fills in the input format and size |
| `src/MediaStream/Cache/operations/cache-image-resource.operation.ts` | Writes the pre-decode line |
| `src/MediaStream/Renditions/services/rendition-generator.service.ts` | Writes the pre-generation failure line |
| `src/MediaStream/Processing/services/processing-admission.service.ts` | Adds the time waited for a slot |
| `src/MediaStream/common/filters/media-stream-exception.filter.ts` | Records the error class, `overloaded`, `timeout` and `suspended` |
| `src/MediaStream/Correlation/utils/logger.util.ts` | `CorrelatedLogger.event()`, a line with structured fields |
| `src/main.ts` | `ConsoleLogger({ json, flattenParams: true })` |
| `src/MediaStream/Metrics/services/metrics.service.ts` | The metrics |
