# AGENTS.md

Guidance for AI coding agents (Claude Code, Codex, Antigravity, OpenCode) working in this repository.

## Project Overview

NestJS microservice for image processing and streaming, part of the Grooveshop platform. Fetches images from a backend service, resizes/converts them using Sharp, caches results across multiple layers, and streams them to clients.

## Commands

```bash
pnpm install              # Install dependencies
pnpm run dev              # Development with watch mode (nest start --watch, SWC)
pnpm run build            # Production build (SWC compiler via nest-cli)
pnpm run prod             # Run production build (node build/dist/main.js)
pnpm run lint             # ESLint with auto-fix (whole repo)
pnpm run lint:ci          # ESLint without fixing (what CI runs)
pnpm run type-check       # Two TypeScript 7 passes: src (strict) + specs (tsconfig.spec.json)
pnpm run test             # Unit + integration tests (vitest; coverage off)
pnpm run test:coverage    # Same suite with coverage and the floors from vitest.config.ts
pnpm run test:e2e         # E2E tests (separate vitest config)
pnpm run test:perf        # Performance specs (wall-clock assertions; excluded from `test`)
pnpm run cache:clear      # FLUSHDB: empties the whole Redis database, not only images; + the scratch directory
```

Run a single test file: `pnpm exec vitest run src/test/Cache/services/memory-cache.service.spec.ts --no-coverage`. Use `pnpm exec`, never `npx`. Tests require Redis running locally (the CI service image is in `.github/workflows/ci.yml`).

## Architecture

### Request Flow

1. **Request** hits `MediaStreamImageController` via catch-all route `GET /media_stream-image/*`
2. Controller percent-decodes the path (`decodePathFully`, up to 3 passes) and matches it against `IMAGE_SOURCES` patterns (compiled to RegExp at startup)
3. `RequestValidatorService` validates every string param with `SecurityCheckerService`, the tenant schema pattern, the enum params (fit/position/format), numeric ranges (width/height 0–8192, quality 1–100, trimThreshold 0–100; 0 means "use original dimensions") and the total-pixel budget (7680×4320). Everything here is a **400**; the pipeline downstream assumes clean input
4. A suspended store is refused here, before any cache tier is read: `TenantDomainsService.isSuspended(tenantSchema)` (Django's tenant feed lists it) throws `TenantSuspendedError`, **503** with `Cache-Control: no-store`, logged at WARN, `outcome=suspended`. 503 like Django's answer to the store's own requests: the store exists and the condition is temporary. Static images (`public`) are never gated
5. `UrlBuilderService` builds the upstream URL from `backend.url` + the source pattern; `ResourceValidationService.validateUrl` enforces http(s) and the host allowlist (SSRF guard)
6. `ImageStreamService` orchestrates: one layered cache lookup → conditional requests (ETag/If-Modified-Since → 304) → request deduplication per resource id → fetch & process → `res.end(buffer)`. Anything that fails inside it serves `public/default.png` (processed to the requested format; what a cache may keep of it depends on the cause, [docs/caching.md](docs/caching.md)), except capacity errors (`ProcessingOverloadedError`, `ProcessingTimeoutError`, answered 503 so clients retry) and a failing fallback (`DefaultImageFallbackError`, 500), which propagate to the exception filter
7. `CacheImageResourceOperation` uses a stateless **OperationContext** (`request`, `id`, `metaData`, `cached`, `cacheTier`, `stored`) so concurrent requests never share state. `ResourceFetcher` owns negative caching (5 min TTL) + the streamed download: it sniffs the real format from the first kilobyte (`Cache/utils/image-format-sniff.util.ts`), refuses anything but JPEG/PNG/WebP/GIF/TIFF/AVIF/SVG (`UnsupportedSourceFormatError`), then applies that format's size limit; the sniffed format also picks the SVG or raster pipeline. `ImageFormatProcessor` owns SVG sanitisation, raster processing and the default-image fallback; the rendition store keeps the result for every replica (see [docs/caching.md](docs/caching.md))

### Module System

All source code lives under `src/MediaStream/`. Each domain is a NestJS module:

- **API** — Controller, DTOs (`ResizeOptions`, `CacheImageRequest`, `RESIZE_DEFAULTS`), image source config, request validation, URL building, image streaming
- **Cache** — Memory → Redis layers behind `MultiLayerCacheManager`, the `RenditionStoreService` (S3-compatible bucket) behind them, `RenditionCatalogueService`, `CacheImageResourceOperation` + collaborators (`ResourceFetcher`, `ImageFormatProcessor`), cache-namespace helper, admin flush endpoint
- **Config** — `ConfigService.get(key)` over the schema-built config. `APP_CONFIG_SCHEMA` in `common/utils/config-schema.util.ts` is the **single source of truth** for every key, env-var mapping and default; the DTOs in `Config/dto/` carry constraints only (no defaults) and are validated at startup as a completeness check. There is no `getOptional`: an unknown key is a programming error. Add a key to the schema + interface + DTO + `.env.example` together
- **Correlation** — Request correlation IDs (AsyncLocalStorage), timing middleware, per-request performance phases
- **Health** — Health indicators (disk space of the scratch directory, memory, Sharp, cache, Redis, HTTP, tenant domains); thresholds are code constants
- **HTTP** — HTTP client with retry and a Redis-persisted circuit breaker
- **Metrics** — Prometheus metrics via @prometheus-io/client (prefixed `mediastream_`)
- **Processing** — Stateless Sharp jobs (fetch, identity generation, format manipulation) and `SharpConfigService` (global Sharp concurrency/cache/SIMD applied at boot)
- **RateLimit** — `AdaptiveRateLimitGuard` (`CanActivate`) over `RateLimitService`: a Redis Lua counter (EVALSHA via `defineCommand`) with an in-memory fallback. `RATE_LIMIT_ENABLED=false` is the only kill-switch; there is no development-mode skip
- **Renditions** — Pre-generation of an upload's renditions (`RenditionGeneratorService` cron, `RenditionSourceScanner`, the catalogue in `Cache/`); off while `RENDITIONS_MEDIA_DIRECTORY` or the rendition store is unset. See `docs/renditions.md`
- **Validation** — `SecurityCheckerService` (injection/traversal/encoded-payload detection on strings), `ResourceValidationService` (URL allowlist, per-format size caps), `TenantDomainsService` (Django's tenant feed, polled every `TENANT_DOMAINS_REFRESH_INTERVAL_MS` and re-read on every tenant flush: active tenants' domains for the host allowlist, and the suspended stores whose images are refused; a deny list, so a store created between polls is served and a feed that never loaded refuses nothing)

Scheduled tasks use `@nestjs/schedule`'s `SchedulerRegistry.addCronJob()` with config-driven schedules (`RENDITIONS_CRON`, read at boot). There are no `@Cron` decorators.

**Source limits are a published contract.** `MAX_FILE_SIZES` and `SHARP_INPUT_PIXEL_LIMIT` (`common/constants/image-limits.constant.ts`) are mirrored in `contract/image-limits.json`, which grooveshop-django-api copies (pinned by git id) to refuse an upload this service would refuse at render. Change a limit in both; `image-limits-contract.spec.ts` fails until they agree. See `docs/image-limits.md`.

### Shared helpers (`common/`)

- `utils/error-message.util.ts` — `errorMessage(err)`; never `(err as Error).message` on a caught value
- `utils/runtime-env.util.ts` — `nodeEnv()/isProduction()/isTest()`; the only reader of `NODE_ENV`
- `utils/storage-path.util.ts` — `storageDirectory(configService)`; every class that touches the scratch directory (`CACHE_FILE_DIRECTORY`: downloads in flight and the fallback image's renditions, not a cache) resolves it here
- `utils/percent-decode.util.ts`, `utils/bytes.util.ts`, `utils/ip.util.ts`, `utils/tenant-path.util.ts`, `utils/etag.util.ts`
- `Cache/utils/cache-namespace.util.ts` — `imageNamespace(tenant)`, `cacheKey`, `keyNamespacePrefix`, `IMAGE_KEY_PATTERN`
- `errors/media-stream.errors.ts` — `MediaStreamError` hierarchy (`InvalidRequestError` 400, `CircuitBreakerOpenError` 503, `TenantFlushIncompleteError` 503, `TenantSuspendedError` 503, `UpstreamResourceTooLargeError` 502, `UnsupportedSourceFormatError` 502, `SvgSanitizationError` 502, `DefaultImageFallbackError` 500) plus the `API/exceptions/*` fetch/store exceptions. Control flow uses `instanceof`, never message matching

### Path Aliases

- `#microservice/*` → `./src/MediaStream/*` (used throughout the codebase)

### Multi-Tenant Routing

| Route type | URL pattern | Source key | tenantSchema |
|---|---|---|---|
| Tenant-scoped | `media/:tenantSchema/uploads/:imagePath+/…` | `UPLOADED_MEDIA` | extracted from URL |
| Static images | `static/images/:image/…` | `STATIC_IMAGES` | always `"public"` |
| YouTube posters | `youtube/:videoId/…` | `YOUTUBE_POSTER` | always `"public"` |

Every uploaded-media URL carries the tenant segment; `media/uploads/…` (no tenant segment) matches no route and 404s.

**Cache namespace**: keys are stored as `image:{tenantSchema}:{uuid}` in memory and Redis (`imageNamespace()`), which allows SCAN-based per-tenant invalidation via `MultiLayerCacheManager.invalidateNamespace('image:acme')`.

**`VALIDATION_ALLOWED_DOMAINS`**: the built-in default is deployment-neutral (loopback + in-cluster Service names). Public hostnames are deployment data and arrive via this env var; tenant storefront hosts arrive via `TenantDomainsService`.

### Per-Tenant Cache Flush

`POST /admin/cache/flush-tenant` (`x-internal-secret: <INTERNAL_ADMIN_SECRET>`, body `{ "tenantSchema": "acme" }`) re-reads Django's tenant feed, clears tiers bottom-up (rendition store → Redis → memory), and broadcasts over Redis pub/sub (`mediastream:tenant-flush:{REDIS_DB}`) to clear every replica.
`TenantCacheEpochs` fences in-flight writes and backfills so pre-flush reads never repopulate a cleared tier. The replica that takes the request answers 503 `TENANT_FLUSH_INCOMPLETE` when one of its own tiers or its feed re-read failed, so Django retries; a peer's failure is not reported back (pub/sub is fire-and-forget).
See [docs/caching.md](docs/caching.md) for the full flush protocol, response shape, and epoch fencing details.

### Image Sources

Defined in `src/MediaStream/API/config/image-sources.config.ts`. Each source maps a route pattern to an upstream URL pattern (`{baseUrl}` = `backend.url`). Route params: imagePath/image/videoId, width, height, fit, position, background, trimThreshold, quality, format — every segment is mandatory. `YOUTUBE_POSTER` fetches from YouTube's image host so that a store's visitor contacts nobody but the store until they press play. The size asked for picks the picture (`common/utils/youtube-poster.util.ts`): `oardefault`, the video's own shape, for a portrait frame, else `maxresdefault`; on a 404, and only then, the next one down to `hqdefault`. That host is in `THIRD_PARTY_IMAGE_HOSTS`: allowed by code, and outside the backend's circuit breaker, so a YouTube outage costs posters and nothing else.

### Multi-Layer Cache

Two registered layers checked in order — Memory (`node-cache`, priority 1) then Redis (`ioredis`, priority 2) — backed by the shared S3-compatible rendition store (`RenditionStoreService`, R2 in cluster, off when unconfigured, non-blocking writes with timeouts and circuit breaker).
Entries use a binary envelope (`Cache/utils/image-envelope.util.ts`) with 180-day private / 360-day public / 5-min negative TTLs; `RedisCacheService.clear()` scans `image:*` and never calls `FLUSHDB`.
`MultiLayerCacheManager` records `mediastream_cache_operations_total`; there is no access counting or cache warming, and pre-generation writes to the store only.
Copies of profile photos (`uploads/users/`) are the exception: memory and Redis only, handed out for five minutes from when their original was asked for (`common/utils/profile-photo.util.ts`). Cloudflare keeps a photo for an hour at most (`PROFILE_PHOTO_CACHE_SECONDS`), other images for 360 days. A photo's path that arrives here in another form than the storefront writes is a 400. Django relies on that time to make a removed photo disappear; raise it there first.
See [docs/caching.md](docs/caching.md) for timeouts, breaker behavior, TTL rules, and metrics.

### Processing Pipeline

Requests process synchronously (no job queue) with per-resource deduplication (`RequestDeduplicator`), bounded by `ProcessingAdmissionService` (503 `ProcessingOverloadedError` / `ProcessingTimeoutError` propagate instead of falling back to the default image); background pre-generation yields via `runAsBackground`.
Output format is always explicit in the URL (no Accept negotiation or `Vary`; `format=svg` outputs PNG), and `toRendition` maps sizes to contract/learned presets or snaps up to `RENDITION_WIDTHS` with AVIF quality capped at `PROCESSING_AVIF_MAX_QUALITY`.
Bump `PROCESSING_VERSION` in `common/constants/image-encoding.constant.ts` whenever produced bytes change; trim shrinks to a working copy first, production preloads jemalloc with a 512 MB Node heap, and source/pixel limits (`MAX_FILE_SIZES`, `SHARP_INPUT_PIXEL_LIMIT`) apply to the sniffed format.
See [docs/processing-pipeline.md](docs/processing-pipeline.md) for pre-generation, Sharp/AVIF tunables, rendition learning, and memory/limit details.

### Additional Endpoints

- `GET /metrics` — Prometheus-format metrics (`Authorization: Bearer <METRICS_BEARER_TOKEN>` required, checked by `MetricsTokenGuard`; also rate-limited as defence in depth). The token is deliberately NOT `INTERNAL_ADMIN_SECRET`: the scraper gets a read-only credential that cannot flush caches or reset the circuit breaker. vmagent scrapes it via a `VMPodScrape` in `grooveshop-infrastructure`

### Health Endpoints

`GET /health` (full), `/health/detailed` (system info, internal IPs only), `/health/ready` (Sharp only; never memory, which a transient peak must not turn into a 503, and never external dependencies), `/health/live` (heap against V8's `heap_size_limit`; the memory indicator in `/health` measures RSS against the container's limit, never the host's free RAM), `/health/dependencies` (external deps, internal IPs only), `/health/circuit-breaker`, `POST /health/circuit-breaker/reset` (`x-internal-secret`).

**Indicators must never throw.** Terminus has no `HealthCheckError` and rethrows anything an indicator rejects with, which escapes as a 500 with no body. `BaseHealthIndicator.isHealthy()` therefore catches and *returns* a `down` result; only a returned `down` makes `HealthCheckService` answer 503. Subclasses implement `performHealthCheck()` and may throw freely.

### Security

- `ResourceValidationService`: http(s) only, hostname must be in `validation.allowedDomains` or the dynamic tenant-domain set; per-format size caps
- `SecurityCheckerService`: XSS, SQL injection, path traversal (single and double percent-decoding, malformed encoding rejected), command injection, XXE, NoSQL patterns; entropy-based payload detection (image filenames exempt). A value is read whole, and one over `validation.maxStringLength` is refused
- `AdaptiveRateLimitGuard`: health probes (except `POST /health/circuit-breaker/reset`) and static assets under `public/` bypass; bot User-Agents bypass only from internal IPs (`common/utils/ip.util.ts`); Referer/Origin whitelist only for internal-IP callers. Image processing is keyed per tenant + IP; the limit shrinks under heap pressure measured against V8's `heap_size_limit`
- `HttpClientService`: `maxRedirects: 0` (a redirect could pivot to an internal host), retry with exponential backoff, circuit breaker persisted to Redis; only 5xx/network faults count as upstream failures (a 404 is an answer, not an outage). A streamed request is judged when its body ends: `stream()` hands back `pipeBody`, which enforces `HTTP_BODY_TIMEOUT` and records the outcome; a refused source or a file that cannot be written counts neither way
- `InternalSecretGuard`: constant-time comparison of `x-internal-secret` against `admin.secret` (`INTERNAL_ADMIN_SECRET`); fail-closed when empty. Guards the admin endpoints only
- `MetricsTokenGuard`: constant-time comparison of the `Authorization: Bearer` value against `monitoring.metricsToken` (`METRICS_BEARER_TOKEN`); fail-closed when empty. Both guards share `common/utils/secret-compare.util.ts`

### Request Context & Observability

- **Production logs are JSON**: `main.ts` hands Nest a `ConsoleLogger({ json: isProduction(), flattenParams: true })`, one object per line with `level` (`log`/`warn`/`error`/`debug`/`verbose`/`fatal`), `context`, `message` and, on errors, `stack`; a structured event's fields sit at the top level beside them. Vector parses it into `log.*`, which is what the log alerts and Grafana level mapping key on. Outside production the colourised text format stays
- **One line per image request**: `API/middleware/image-request-log.middleware.ts` emits it (context `ImageRequest`, snake_case fields) when the response closes, whatever answered: pipeline, guard, validation, router or filter. The pipeline fills the record through `currentImageRequest()` (`Correlation/utils/image-request-log.util.ts`); `outcome=rejected` (size, format, sanitiser fail-closed) is logged at WARN, everything else at info. Field list, metrics and LogsQL/PromQL examples: `docs/observability.md`
- **AsyncLocalStorage** propagates correlation IDs across async boundaries. `CorrelatedLogger` prefixes every line with the id
- **Logging convention**: request-path classes (API, Processing jobs, Validation, RateLimit, Cache, Health indicators, middleware) log via the static `CorrelatedLogger`; boot-time/interval-only classes (`ConfigService`, `SharpConfigService`, `MetricsService`, graceful shutdown, `main.ts`) use the plain Nest `Logger`. The logger's second argument is the context *string* (or the stack trace for `error`); put data in the message, except for a structured event (`CorrelatedLogger.event(level, message, fields, context)`), whose fields become `log.<field>`
- **Middleware order**: shutdown check (503 while draining) → Correlation ID (`x-correlation-id`, set once, never re-set by services) → Timing headers (`x-response-time`, `x-request-start`, `x-request-end`) → Metrics collection → (image route only) the image request log
- **Metric labels are closed sets.** `route` is the registered route pattern (`req.route.path`, e.g. `/media_stream-image/*path`), or `unmatched` when no route matched; nothing a client sends becomes a label value. There is no `tenant_schema` label: the schema segment is client-chosen, so per-tenant numbers come from the `schema` field of the image request log
- **Global exception filter**: every error becomes the same JSON envelope with `correlationId`; 5xx logged at error, 4xx and capacity sheds at warn. It is the only place a thrown error is logged: the controller adds no line of its own. An upstream 4xx is logged at warn by `FetchResourceResponseJob` (5xx at error), and the default image served for it adds no ERROR line
- **Performance tracking**: `PerformanceTracker.startPhase()/endPhase()` per request; slow phases (>1 s) warn, the per-request summary is a debug line

### Graceful Shutdown

Two-tier timeout: soft (`SHUTDOWN_TIMEOUT`, 30 s) waits for in-flight requests, force (`SHUTDOWN_FORCE_TIMEOUT`, 60 s) calls `process.exit(1)`. New requests get 503 while draining; `/health/ready` fails, `/health/live` keeps passing so kubelet does not race the shutdown. Signal handlers for SIGTERM and SIGINT.

### Utility Scripts

- `scripts/clear-cache.cjs` — Empties the whole Redis database it is pointed at (`FLUSHDB`: `renditions:*`, `ratelimit:*` and `circuit_breaker:*` go with the images) + the scratch directory; the rendition store is cleared per tenant by the flush endpoint (`--redis-only`, `--files-only`, `REDIS_*`/`CACHE_FILE_DIRECTORY` env or CLI flags)

### Key Environment Variables

Copy `.env.example` to `.env`. Critical ones: `PORT` (default 3003), `BACKEND_URL` (upstream image server; required in production), `REDIS_HOST`/`REDIS_PORT`, `INTERNAL_ADMIN_SECRET`, `METRICS_BEARER_TOKEN`, `RENDITION_STORE_*`. Every env var maps to a key in `APP_CONFIG_SCHEMA` — `.env.example` mirrors the schema 1:1 — except `NODE_ENV` and `LOG_LEVEL`, which are read directly from the environment (`LOG_LEVEL` configures the Nest logger before any provider exists). `cron` is a direct dependency because `SchedulerRegistry.addCronJob()` uses `CronJob` from it directly.

## Code Style

- `@antfu/eslint-config` with **tabs** and **single quotes**; `eslint .` lints TS/JS only (JSON/YAML/Markdown formatters are off)
- ESM modules (`"type": "module"`), SWC builds (`nest-cli.json`), Vitest with `unplugin-swc`
- Unit tests in `src/test/` as `*.spec.ts`, E2E in `src/test/e2e/` as `*.e2e-spec.ts`, performance specs in `src/test/performance/` (own config). `src/test/helpers/config-service.mock.ts` provides `createConfigServiceMock(overrides)` — a `ConfigService` double with every schema default; config is read in constructors, so build a new instance per configuration under test
- Prefer fake timers (`vi.useFakeTimers`) over real sleeps and `vi.stubEnv` over `process.env` writes
- Two TypeScripts: `@typescript/native` (7) runs `type-check`, by path because both packages ship a `tsc`; `typescript` (6) is what typescript-eslint and the Nest CLI load
- Node.js per `engines` in `package.json`, pnpm package manager (`packageManager` field)

## Documentation citations

The docs site (`grooveshop-docs`) cites this repository's files. Every pull request runs
`.github/workflows/docs-claims.yml` (job "Docs claims"), which fails a change that moves or removes
a cited one, naming the page and line. Fix those pages in a `grooveshop-docs` pull request from a
branch of the same name (in that repository, not a fork), then run the job again. Merge this
repository's pull request first, then re-run the docs one's CI and merge it.

## What's new entries

A change store staff will notice ships with a `whats-new/<slug>.yaml` entry (Greek and English,
plain words, the glossary's terms); it reaches the store admin only once its release is live.
Every `feat`, `fix` and `perf` pull request declares one line in its body, checked by CI:
`What's new: whats-new/<slug>.yaml`, `What's new: in <repo>#<n>` (the entry lives in another
repository's PR) or `What's new: none`. The schema, glossary, checks and pipeline live in
grooveshop-django-api: [`docs/whats-new.md`](https://github.com/vasilistotskas/grooveshop-django-api/blob/main/docs/whats-new.md).
