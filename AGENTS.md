# AGENTS.md

Guidance for AI coding agents (Claude Code, Codex, Antigravity, OpenCode) working in this repository.
This file holds what every task needs. Details are in `docs/`.

## Project Overview

A NestJS service of the Grooveshop platform that resizes and converts images. It fetches a source from
the backend, processes it with Sharp, caches the result per tenant and streams it to the client.

## Commands

Run them from the repository root.

```bash
pnpm install              # Install dependencies
pnpm run dev              # Development with watch mode (nest start --watch, SWC)
pnpm run build            # Production build (SWC compiler via nest-cli)
pnpm run prod             # Run production build (node build/dist/main)
pnpm run lint             # ESLint with auto-fix (whole repo)
pnpm run lint:ci          # ESLint without fixing (what CI runs)
pnpm run type-check       # Two TypeScript passes: src (strict) + specs (tsconfig.spec.json)
pnpm run test             # Unit + integration tests (vitest; coverage off)
pnpm run test:coverage    # Same suite with coverage and the floors from vitest.config.ts
pnpm run test:e2e         # E2E tests (separate vitest config)
pnpm run test:perf        # Performance specs (wall-clock assertions; excluded from `test`)
pnpm run cache:clear      # FLUSHDB: empties the whole Redis database, not only images; + the scratch directory
```

Run one test file with `pnpm exec vitest run src/test/Cache/services/memory-cache.service.spec.ts --no-coverage`.
Use `pnpm exec`, never `npx`. Tests need Redis running locally (the CI service is in
`.github/workflows/ci.yml`).

Copy `.env.example` to `.env` first. It lists every setting with its default. The ones you are most
likely to set are `PORT`, `BACKEND_URL`, `REDIS_HOST`, `REDIS_PORT`, `INTERNAL_ADMIN_SECRET`,
`METRICS_BEARER_TOKEN` and `RENDITION_STORE_*`.

## Read before you change

| Before you change | Read |
|---|---|
| Routes, validation, fetching, Sharp or SVG processing | [docs/processing-pipeline.md](docs/processing-pipeline.md) |
| Cache tiers, TTLs, `Cache-Control`, the default image, profile photos, the tenant flush | [docs/caching.md](docs/caching.md) |
| Size and quality presets, the rendition store, pre-generation | [docs/renditions.md](docs/renditions.md) |
| A source size limit or format detection | [docs/image-limits.md](docs/image-limits.md) |
| A log field, a log level or a metric | [docs/observability.md](docs/observability.md) |
| Endpoint access, health checks, rate limits, upstream fetching, shutdown | [docs/operations.md](docs/operations.md) |

## Layout

All source is under `src/MediaStream/`, imported as `#microservice/*`. Each folder is a NestJS module.

| Folder | Holds |
|---|---|
| `API/` | The image controller, DTOs, image sources, request validation, URL building, streaming, the request log |
| `Cache/` | Memory, Redis and rendition-store tiers, the image cache operation, fetching, tenant flush and its endpoint |
| `Config/` | `ConfigService` and the DTOs that validate the configuration at start |
| `Correlation/` | Correlation IDs, timing, phase tracking, `CorrelatedLogger` |
| `Health/` | Health endpoints and indicators |
| `HTTP/` | Upstream client, retries, circuit breaker |
| `Metrics/` | Prometheus metrics (`@prometheus-io/client`) and `/metrics` |
| `Processing/` | Sharp jobs, admission control, Sharp settings |
| `RateLimit/` | The global rate limit guard |
| `Renditions/` | Pre-generation of an upload's renditions |
| `Validation/` | Security checks, upstream allowlist, the tenant feed |
| `common/` | Errors, filters, guards, constants, utilities |

A request goes: controller, validation, suspension check, upstream URL, preset, cache lookup, then on a
miss fetch, process, cache and send. `ImageStreamService` drives the part from the lookup on, and
`CacheImageResourceOperation` does the work of a miss.

## Rules

### Requests and processing

- Validate every route parameter before any work. A bad value is a 400, and later steps assume clean
  input.
- Check the store's suspension before reading any cache tier.
- Keep per-request state in the `OperationContext`, never on a service, because services are shared.
- Run every Sharp pipeline and SVG sanitisation through `ProcessingAdmissionService`.
- Pass `SHARP_INPUT_PIXEL_LIMIT` to every Sharp pipeline that reads a fetched file.
- Let capacity errors reach the client as 503. Never answer them with the default image.
- Bump `PROCESSING_VERSION` (`common/constants/image-encoding.constant.ts`) with any change to the
  produced bytes.
- Change a source limit in `image-limits.constant.ts` and `contract/image-limits.json` together.
  `grooveshop-django-api` copies the contract.
- Keep cache keys under `image:{tenantSchema}:`, and fence every image write with the request's flush
  epoch. The tenant flush depends on both.

### Configuration

- `APP_CONFIG_SCHEMA` (`common/utils/config-schema.util.ts`) is the only source of keys, variable
  names and defaults. The DTOs in `Config/dto/` hold constraints only.
- Add a key to the schema, the interface, the DTO and `.env.example` together.
- Keep the hostnames of a deployment or a store out of the code. The built-in allowed domains are
  loopback and in-cluster service names, and public hosts arrive by configuration or the tenant feed.
- `ConfigService.get` throws on an unknown key, and there is no optional variant.
- Only `NODE_ENV` and `LOG_LEVEL` are read straight from the environment. Read `NODE_ENV` through
  `common/utils/runtime-env.util.ts`.
- Schedule jobs with `SchedulerRegistry.addCronJob()` and a schedule from the configuration. Do not use
  `@Cron`. This is why `cron` is a direct dependency.

### Logging, metrics and errors

- Code on the request path logs with the static `CorrelatedLogger`. Code that runs only at start or on a
  timer, and `main.ts`, may use the Nest `Logger`.
- `CorrelatedLogger` prefixes each line with the request's correlation ID. Only `event` does not.
- Time a phase of a request with `PerformanceTracker.startPhase()` and `endPhase()`. Over 1 s it warns.
- The second argument of `CorrelatedLogger` is the context string, or the stack trace for `error`. Put
  data in the message.
- For structured fields use `CorrelatedLogger.event(level, message, fields, context)`. Name the
  correlation ID among the fields.
- The request line is written by `ImageRequestLogMiddleware`. Add a field through
  `currentImageRequest()`, never with a second line.
- The controller does not log a thrown error. The global exception filter does.
- Metric labels are closed sets. Nothing a client sends becomes a label, and there is no tenant label.
- Throw a `MediaStreamError` subclass (`common/errors/media-stream.errors.ts`) and branch with
  `instanceof`, never on the message.
- Read a caught value with `errorMessage(err)`, never `(err as Error).message`.

### Security and health

- Guards on secrets fail closed and compare with `common/utils/secret-compare.util.ts`.
- Never follow an upstream redirect, and never read `X-Forwarded-For` yourself.
- A health indicator extends `BaseHealthIndicator`, so it never rejects.
- `/health/ready` checks Sharp only, never memory or an external dependency.

### Helpers to reuse

Look in `common/utils/` before writing one. It has percent-decoding, byte sizes, client IPs, tenant
paths, ETags and the scratch directory (`storageDirectory`). Cache keys come from
`Cache/utils/cache-namespace.util.ts`.

## Code Style

- `@antfu/eslint-config` with tabs and single quotes. `eslint .` lints TS and JS only.
- ESM (`"type": "module"`), SWC builds (`nest-cli.json`), Vitest with `unplugin-swc`.
- Unit tests are `src/test/**/*.spec.ts`, E2E tests `src/test/e2e/*.e2e-spec.ts`, performance specs
  `src/test/performance/` with their own config.
- `createConfigServiceMock(overrides)` (`src/test/helpers/config-service.mock.ts`) gives a
  `ConfigService` with every default. Services read config in their constructor, so build a new instance
  per configuration under test.
- Prefer `vi.useFakeTimers` to real sleeps, and `vi.stubEnv` to writing `process.env`.
- Two TypeScript packages: `@typescript/native` runs `type-check`, by path because both ship a `tsc`.
  `typescript` is what typescript-eslint and the Nest CLI load.
- Node.js as in `engines`, pnpm as in `packageManager` (`package.json`).

## Documentation citations

The docs site (`grooveshop-docs`) cites this repository's files. Every pull request runs
`.github/workflows/docs-claims.yml` (job "Docs claims"), which fails a change that moves or removes a
cited one, naming the page and line.

1. Fix those pages in a `grooveshop-docs` pull request from a branch of the same name, in that
   repository and not a fork.
2. Run the job again.
3. Merge this repository's pull request first, then re-run the docs one's CI and merge it.

## What's new entries

A change store staff will notice ships with a `whats-new/<slug>.yaml` entry, in Greek and English,
plain words and the glossary's terms. It reaches the store admin once its release is live.

Every `feat`, `fix` and `perf` pull request declares one line in its body, checked by CI:

- `What's new: whats-new/<slug>.yaml`
- `What's new: in <repo>#<n>`, when the entry is in another repository's pull request
- `What's new: none`

The schema, glossary, checks and pipeline are in grooveshop-django-api:
[`docs/whats-new.md`](https://github.com/vasilistotskas/grooveshop-django-api/blob/main/docs/whats-new.md).
