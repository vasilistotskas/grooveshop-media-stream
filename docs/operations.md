---
title: Health checks, access, rate limits, upstream fetches and shutdown
description: Who may call each media stream endpoint, what the health checks test, how requests are rate limited, what the service may fetch, and how it shuts down.
---

# Health checks, access, rate limits and shutdown

This page describes how the running service protects itself and reports its state. Read it when you
operate it, or before you change an endpoint's access, a health check, the rate limit or the upstream
client.

## Endpoints

| Path | Who may call it | What it does |
|---|---|---|
| `GET /media_stream-image/*` | anyone, rate limited | [Images](processing-pipeline.md#image-urls) |
| `GET /metrics` | `Authorization: Bearer <METRICS_BEARER_TOKEN>`, rate limited | [Prometheus metrics](observability.md#metrics) |
| `POST /admin/cache/flush-tenant` | `x-internal-secret` | [Flushes one store](caching.md#flushing-one-store) |
| `GET /health` | anyone | Every indicator. 503 when one is down |
| `GET /health/detailed` | internal IPs | The same, with disk and memory figures |
| `GET /health/ready` | anyone | Sharp only. 503 while shutting down |
| `GET /health/live` | anyone | The V8 heap against its limit |
| `GET /health/dependencies` | internal IPs | Redis, upstream HTTP, cache, tenant feed |
| `GET /health/circuit-breaker` | anyone | Whether the breaker of the answering pod is open |
| `POST /health/circuit-breaker/reset` | `x-internal-secret` | Closes the breaker of the answering pod |

- The cluster's ingress routes only `/media_stream-image`.
- Both secrets are compared in constant time, and an empty one refuses every caller.
- Give `METRICS_BEARER_TOKEN` and `INTERNAL_ADMIN_SECRET` different values, so that the scraper cannot
  flush or reset anything. Nothing checks that they differ.
- In the cluster, `vmagent` scrapes `/metrics` through a `VMPodScrape` in `grooveshop-infrastructure`.

## Health checks

The indicators are disk space of the scratch directory, memory, upstream HTTP, cache, Redis, Sharp and
the tenant feed. Their thresholds are constants in the code.

- Readiness checks Sharp only. A memory peak or a Redis blip on every replica at once would otherwise
  leave no pod serving.
- Liveness checks the heap against V8's `heap_size_limit`.
- The memory indicator compares the process's resident memory with the container's limit, never with
  the host's free RAM.
- An indicator extends `BaseHealthIndicator` and may throw: the base turns that into `down`. Terminus
  would otherwise answer 500 with no body.
- The tenant feed indicator is `down` until the first successful read, and `up` when the feed is
  disabled.

## Rate limiting

`AdaptiveRateLimitGuard` is global. A refused request gets 429 with `Retry-After`, and counted
responses carry `X-RateLimit-*` headers.

| Bucket | Counted per | Default limit |
|---|---|---|
| Images | tenant and IP | 50 in 60 s |
| Health | IP and user agent | 1000 in 10 s |
| Everything else | IP and user agent | 100 in 60 s |

These requests are not limited:

- health probes, except `POST /health/circuit-breaker/reset`;
- static files under `public/`, never an image route;
- bots, by user agent, calling from an internal IP;
- calls from an internal IP whose `Referer` or `Origin` is in
  `RATE_LIMIT_BYPASS_WHITELISTED_DOMAINS` or is a tenant's domain.

Behaviour to know:

- The limit shrinks, to half at most, when the heap passes 85% of its limit.
- The counter is a Redis Lua script. Without Redis each pod counts in memory.
- A fault in the limiter lets the request through.
- `RATE_LIMIT_ENABLED=false` is the only switch that turns the limiter off. Development mode does not
  skip the limit.
- The client's address is `req.ip`, with two trusted proxy hops (`TRUSTED_PROXY_HOPS`). Never read
  `X-Forwarded-For` yourself.

## Upstream fetches

The service fetches only `http` and `https` URLs, and only from these hosts:

- `VALIDATION_ALLOWED_DOMAINS`, where an entry also covers its subdomains;
- the active tenants' domains from Django's tenant feed;
- `i.ytimg.com`, named by the YouTube source.

`TenantDomainsService` reads the feed from `TENANT_DOMAINS_REFRESH_URL`, by default
`{BACKEND_URL}/api/v1/tenant/internal/domains`, with `INTERNAL_DOMAINS_SECRET`.

- Without the secret the feed is off, and only the static list applies.
- It is read every `TENANT_DOMAINS_REFRESH_INTERVAL_MS` (5 minutes) and on every tenant flush.
- A failed read keeps the last answer and retries with a growing delay.
- The feed also lists suspended stores, whose images are refused. It is a deny list, so a new store is
  served at once and a feed that never loaded refuses nothing.

How a fetch behaves (`HTTP/services/http-client.service.ts`):

- Redirects are never followed, because one could lead to a host outside the list.
- `HTTP_TIMEOUT` bounds the wait for an answer, and `HTTP_BODY_TIMEOUT` the whole body.
- The errors `ECONNRESET`, `ETIMEDOUT`, `ECONNREFUSED` and `ENOTFOUND`, and the statuses 408, 429,
  500, 502, 503 and 504, are retried with a growing delay, `HTTP_MAX_RETRIES` times.
- A fetch that passes `HTTP_TIMEOUT` is not retried.
- Only network faults, broken bodies and 5xx count against the circuit breaker. A 404 is an answer, not
  an outage.
- The breaker trips when `HTTP_CIRCUIT_BREAKER_FAILURE_THRESHOLD` percent of the requests in
  `HTTP_CIRCUIT_BREAKER_MONITORING_PERIOD` fail, once there are at least
  `HTTP_CIRCUIT_BREAKER_MINIMUM_REQUESTS`.
- After `HTTP_CIRCUIT_BREAKER_RESET_TIMEOUT` it lets one trial request through.
- A streamed download is judged when its body ends. A refused source, or a file that cannot be written,
  counts neither way.
- Each pod has one breaker for all tenants. It saves its state to Redis, and a starting pod restores a
  recent one.

## Input checks and CORS

- `SecurityCheckerService` refuses parameters that look like script or SQL injection, path traversal,
  command injection, XXE or NoSQL operators. It checks the value as sent, decoded once and decoded twice.
- It also refuses malformed percent-encoding, values longer than `VALIDATION_MAX_STRING_LENGTH`, and
  high-entropy strings other than image file names.
- CORS allows the origins in `CORS_ORIGIN` and any active tenant's domain.

## Errors

An error is answered with one JSON body: `name`, `message`, `status`, `code`, `timestamp`, `path`,
`method` and `correlationId`. Internal context, such as the upstream URL, goes to the log only.

Two kinds of 503 have their own body:

- a request that arrives during shutdown;
- the health report of `/health`, `/health/detailed`, `/health/dependencies` or `/health/ready`.

## Starting and stopping

In production the start fails unless `BACKEND_URL`, `REDIS_PASSWORD` and an explicit `CORS_ORIGIN`
list are set.

On `SIGTERM` or `SIGINT`:

1. Every new request gets 503, health endpoints included.
2. Running requests get `SHUTDOWN_TIMEOUT` (30 s) to finish.
3. The application closes and exits.

After `SHUTDOWN_FORCE_TIMEOUT` (60 s) the process exits with code 1.

Middleware runs in this order: shutdown check, correlation ID, timing headers, metrics, and for images
the request log. The correlation middleware sets `x-correlation-id` once, and no service sets it again.
The timing headers are `x-request-start`, `x-request-end` and `x-response-time`.

## Source files

| File | What it does |
|---|---|
| `src/MediaStream/Health/controllers/health.controller.ts` | The health endpoints and the breaker reset |
| `src/MediaStream/RateLimit/guards/adaptive-rate-limit.guard.ts` | Rate limit, its buckets and bypasses |
| `src/MediaStream/HTTP/services/http-client.service.ts` | Upstream fetches and retries |
| `src/MediaStream/HTTP/utils/circuit-breaker.ts` | The circuit breaker |
| `src/MediaStream/Validation/services/tenant-domains.service.ts` | Django's tenant feed |
| `src/MediaStream/Validation/services/resource-validation.service.ts` | The host allowlist |
| `src/MediaStream/Validation/services/security-checker.service.ts` | Input checks |
| `src/MediaStream/common/filters/media-stream-exception.filter.ts` | The error body |
| `src/MediaStream/common/utils/graceful-shutdown.util.ts` | Shutdown |
| `src/MediaStream/media-stream.module.ts` | Middleware order |
| `src/main.ts` | Start-up, security headers, CORS |
