/**
 * Configuration schema utility for reducing repetitive config parsing
 */

export type ConfigType = 'string' | 'number' | 'boolean' | 'array'

export interface ConfigSchemaEntry {
	env: string
	default: any
	type: ConfigType
}

export type ConfigSchema = Record<string, ConfigSchemaEntry>

/**
 * Parse environment value based on type
 */
export function parseEnvValue(
	getValue: (key: string) => string | undefined,
	schema: ConfigSchemaEntry,
): any {
	const rawValue = getValue(schema.env)

	if (rawValue === undefined || rawValue === null || rawValue === '') {
		return schema.default
	}

	switch (schema.type) {
		case 'number': {
			// parseFloat (not parseInt) so fractional values like
			// PROCESSING_CPU_CORES=1.5 survive; invalid input falls back to the
			// schema default instead of propagating NaN into the config tree.
			const parsed = Number.parseFloat(rawValue)
			return Number.isNaN(parsed)
				? schema.default
				: parsed
		}
		case 'boolean':
			return typeof rawValue === 'string'
				? rawValue.toLowerCase() === 'true'
				: Boolean(rawValue)
		case 'array':
			// Items are trimmed but NOT lowercased — entries such as health-check
			// URLs can be case-sensitive.
			return typeof rawValue === 'string'
				? rawValue.split(',').map(s => s.trim()).filter(s => s.length > 0)
				: rawValue
		case 'string':
		default:
			return rawValue
	}
}

/**
 * Build configuration object from schema
 */
export function buildConfigFromSchema<T>(
	getValue: (key: string) => string | undefined,
	schema: ConfigSchema,
): T {
	const result: Record<string, any> = {}

	for (const [path, entry] of Object.entries(schema)) {
		setNestedValue(result, path, parseEnvValue(getValue, entry))
	}

	return result as T
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Set a nested value in an object using dot notation path.
 * Guards against prototype pollution by rejecting unsafe keys.
 */
export function setNestedValue(obj: Record<string, any>, path: string, value: any): void {
	const keys = path.split('.')
	let current = obj

	for (let i = 0; i < keys.length - 1; i++) {
		const key = keys[i]
		if (UNSAFE_KEYS.has(key)) {
			throw new Error(`Unsafe key "${key}" in config path: ${path}`)
		}
		if (!(key in current)) {
			current[key] = {}
		}
		current = current[key]
	}

	const finalKey = keys.at(-1)!
	if (UNSAFE_KEYS.has(finalKey)) {
		throw new Error(`Unsafe key "${finalKey}" in config path: ${path}`)
	}
	current[finalKey] = value
}

/**
 * Configuration schema definition for the application
 */
export const APP_CONFIG_SCHEMA: ConfigSchema = {
	// Server configuration
	'server.port': { env: 'PORT', default: 3003, type: 'number' },
	'server.host': { env: 'HOST', default: '0.0.0.0', type: 'string' },
	// Comma-separated PLATFORM origins (scheme://host[:port]). Store origins are
	// never listed here — they are admitted per request from the dynamic
	// tenant-domain allowlist (see buildCorsOrigin). '*' is a dev-only default.
	'server.cors.origin': {
		env: 'CORS_ORIGIN',
		default: ['*'],
		type: 'array',
	},
	'server.cors.methods': { env: 'CORS_METHODS', default: 'GET', type: 'string' },
	'server.cors.maxAge': { env: 'CORS_MAX_AGE', default: 86400, type: 'number' },

	// Upstream Django API that images are fetched from. Required in production
	// (ConfigService.validate); empty in specs, which never fetch.
	'backend.url': { env: 'BACKEND_URL', default: '', type: 'string' },

	// Shared secret for the internal admin endpoints (cache flush,
	// circuit-breaker reset). Empty keeps those endpoints closed.
	'admin.secret': { env: 'INTERNAL_ADMIN_SECRET', default: '', type: 'string' },

	// Memory cache configuration
	'cache.memory.maxSize': { env: 'CACHE_MEMORY_MAX_SIZE', default: 104857600, type: 'number' },
	// Seconds; applies only to writes that pass no TTL. Image entries use cache.image.privateTtl
	'cache.memory.defaultTtl': { env: 'CACHE_MEMORY_DEFAULT_TTL', default: 3600, type: 'number' },
	'cache.memory.checkPeriod': { env: 'CACHE_MEMORY_CHECK_PERIOD', default: 600, type: 'number' },
	'cache.memory.maxKeys': { env: 'CACHE_MEMORY_MAX_KEYS', default: 1000, type: 'number' },
	'cache.memory.warningThreshold': { env: 'CACHE_MEMORY_WARNING_THRESHOLD', default: 80, type: 'number' },

	// Redis configuration
	'cache.redis.host': { env: 'REDIS_HOST', default: 'localhost', type: 'string' },
	'cache.redis.port': { env: 'REDIS_PORT', default: 6379, type: 'number' },
	'cache.redis.password': { env: 'REDIS_PASSWORD', default: undefined, type: 'string' },
	'cache.redis.db': { env: 'REDIS_DB', default: 0, type: 'number' },
	// Seconds; applies only to writes that pass no TTL. Image entries use cache.image.privateTtl
	'cache.redis.ttl': { env: 'REDIS_TTL', default: 7200, type: 'number' },
	'cache.redis.maxRetries': { env: 'REDIS_MAX_RETRIES', default: 3, type: 'number' },
	// TTL (ms) for memoising the Redis health probe result
	'cache.redis.healthCheckCacheTtl': { env: 'REDIS_HEALTH_CACHE_TTL', default: 10000, type: 'number' },

	// Scratch directory: source downloads in flight and the fallback image's renditions
	'cache.file.directory': { env: 'CACHE_FILE_DIRECTORY', default: './storage', type: 'string' },

	// Image TTL configuration (in seconds — cache layers expect seconds)
	'cache.image.publicTtl': { env: 'CACHE_IMAGE_PUBLIC_TTL', default: 12 * 30 * 24 * 3600, type: 'number' },
	'cache.image.privateTtl': { env: 'CACHE_IMAGE_PRIVATE_TTL', default: 6 * 30 * 24 * 3600, type: 'number' },
	// Negative-cache TTL in seconds — suppresses retries for failed upstream fetches
	'cache.image.negativeCacheTtl': { env: 'CACHE_IMAGE_NEGATIVE_TTL', default: 300, type: 'number' },

	// Processing configuration — container CPU limit used to derive Sharp concurrency
	'processing.cpuCores': { env: 'PROCESSING_CPU_CORES', default: 1.5, type: 'number' },
	// Admission control for Sharp pipelines: 0 = derive from cpuCores (ceil)
	'processing.maxConcurrent': { env: 'PROCESSING_MAX_CONCURRENT', default: 0, type: 'number' },
	// Requests allowed to wait for a pipeline slot; beyond this the request is answered 503
	'processing.maxQueue': { env: 'PROCESSING_MAX_QUEUE', default: 16, type: 'number' },
	// Longest a request waits for a slot before it is answered 503
	'processing.queueTimeoutMs': { env: 'PROCESSING_QUEUE_TIMEOUT_MS', default: 10000, type: 'number' },
	// Sharp per-pipeline processing timeout (seconds); 0 disables
	'processing.timeoutSeconds': { env: 'PROCESSING_TIMEOUT_SECONDS', default: 20, type: 'number' },
	// AVIF quality ceiling (1-100); a lower requested quality still wins
	'processing.avifMaxQuality': { env: 'PROCESSING_AVIF_MAX_QUALITY', default: 55, type: 'number' },

	// Monitoring configuration
	'monitoring.enabled': { env: 'MONITORING_ENABLED', default: true, type: 'boolean' },
	'monitoring.systemMetricsInterval': { env: 'MONITORING_SYSTEM_METRICS_INTERVAL', default: 60000, type: 'number' },
	'monitoring.performanceMetricsInterval': { env: 'MONITORING_PERFORMANCE_METRICS_INTERVAL', default: 30000, type: 'number' },
	// Bearer token for GET /metrics. Separate from admin.secret so the scraper
	// holds a read-only credential. Empty keeps /metrics closed.
	'monitoring.metricsToken': { env: 'METRICS_BEARER_TOKEN', default: '', type: 'string' },

	// HTTP client configuration
	'http.timeout': { env: 'HTTP_TIMEOUT', default: 30000, type: 'number' },
	'http.bodyTimeout': { env: 'HTTP_BODY_TIMEOUT', default: 30000, type: 'number' },
	'http.maxRetries': { env: 'HTTP_MAX_RETRIES', default: 3, type: 'number' },
	'http.retryDelay': { env: 'HTTP_RETRY_DELAY', default: 1000, type: 'number' },
	'http.maxRetryDelay': { env: 'HTTP_MAX_RETRY_DELAY', default: 10000, type: 'number' },
	'http.connectionPool.maxSockets': { env: 'HTTP_POOL_MAX_SOCKETS', default: 50, type: 'number' },
	'http.connectionPool.keepAliveMsecs': { env: 'HTTP_POOL_KEEP_ALIVE_MS', default: 1000, type: 'number' },
	'http.circuitBreaker.enabled': { env: 'HTTP_CIRCUIT_BREAKER_ENABLED', default: true, type: 'boolean' },
	'http.circuitBreaker.failureThreshold': { env: 'HTTP_CIRCUIT_BREAKER_FAILURE_THRESHOLD', default: 50, type: 'number' },
	'http.circuitBreaker.resetTimeout': { env: 'HTTP_CIRCUIT_BREAKER_RESET_TIMEOUT', default: 30000, type: 'number' },
	'http.circuitBreaker.monitoringPeriod': { env: 'HTTP_CIRCUIT_BREAKER_MONITORING_PERIOD', default: 60000, type: 'number' },
	'http.circuitBreaker.minimumRequests': { env: 'HTTP_CIRCUIT_BREAKER_MINIMUM_REQUESTS', default: 10, type: 'number' },
	// Upstream endpoints probed by the HTTP health indicator (comma-separated; empty disables probing)
	'http.healthCheck.urls': { env: 'HTTP_HEALTH_CHECK_URLS', default: [], type: 'array' },
	'http.healthCheck.timeout': { env: 'HTTP_HEALTH_CHECK_TIMEOUT', default: 5000, type: 'number' },

	// Rate limit configuration
	'rateLimit.enabled': { env: 'RATE_LIMIT_ENABLED', default: true, type: 'boolean' },
	'rateLimit.default.windowMs': { env: 'RATE_LIMIT_DEFAULT_WINDOW_MS', default: 60000, type: 'number' },
	'rateLimit.default.max': { env: 'RATE_LIMIT_DEFAULT_MAX', default: 100, type: 'number' },
	'rateLimit.imageProcessing.windowMs': { env: 'RATE_LIMIT_IMAGE_PROCESSING_WINDOW_MS', default: 60000, type: 'number' },
	'rateLimit.imageProcessing.max': { env: 'RATE_LIMIT_IMAGE_PROCESSING_MAX', default: 50, type: 'number' },
	'rateLimit.healthCheck.windowMs': { env: 'RATE_LIMIT_HEALTH_CHECK_WINDOW_MS', default: 10000, type: 'number' },
	'rateLimit.healthCheck.max': { env: 'RATE_LIMIT_HEALTH_CHECK_MAX', default: 1000, type: 'number' },
	'rateLimit.bypass.healthChecks': { env: 'RATE_LIMIT_BYPASS_HEALTH_CHECKS', default: true, type: 'boolean' },
	'rateLimit.bypass.staticAssets': { env: 'RATE_LIMIT_BYPASS_STATIC_ASSETS', default: true, type: 'boolean' },
	// Comma-separated hostnames; an entry also covers its subdomains. Only honoured for internal-IP callers
	'rateLimit.bypass.whitelistedDomains': { env: 'RATE_LIMIT_BYPASS_WHITELISTED_DOMAINS', default: [], type: 'array' },
	'rateLimit.bypass.bots': { env: 'RATE_LIMIT_BYPASS_BOTS', default: true, type: 'boolean' },

	// Input validation configuration
	// Deployment-neutral default: loopback plus the in-cluster Service
	// names, which are identical in every environment. Public hostnames
	// are DEPLOYMENT DATA and arrive via VALIDATION_ALLOWED_DOMAINS (set
	// in full by both overlays); tenant storefront hosts arrive via the
	// dynamic allowlist below. Naming a tenant's domains here made the
	// first store's DNS a source-code constant that every later tenant
	// inherited and none of them could use.
	'validation.allowedDomains': {
		env: 'VALIDATION_ALLOWED_DOMAINS',
		default: [
			'localhost',
			'127.0.0.1',
			'backend-service',
			'static-svc',
			'frontend-nuxt-service',
			'media-stream-service',
		],
		type: 'array',
	},
	'validation.maxStringLength': { env: 'VALIDATION_MAX_STRING_LENGTH', default: 10000, type: 'number' },

	// Dynamic tenant-domain allowlist, polled from Django. Empty secret disables the
	// feature entirely — the static validation.allowedDomains list keeps working.
	// Empty refreshUrl means "derive from backend.url" (see TenantDomainsService).
	'tenantDomains.refreshUrl': { env: 'TENANT_DOMAINS_REFRESH_URL', default: '', type: 'string' },
	'tenantDomains.secret': { env: 'INTERNAL_DOMAINS_SECRET', default: '', type: 'string' },
	'tenantDomains.refreshIntervalMs': { env: 'TENANT_DOMAINS_REFRESH_INTERVAL_MS', default: 300000, type: 'number' },

	// The rendition store: an S3-compatible bucket (Cloudflare R2) every replica
	// reads and writes, behind the memory and Redis tiers. Every call has a short
	// timeout and fails fast to a miss (read) or to serving the image uncached
	// (write). Off while the endpoint or the bucket is empty.
	'renditions.store.endpoint': { env: 'RENDITION_STORE_ENDPOINT', default: '', type: 'string' },
	'renditions.store.bucket': { env: 'RENDITION_STORE_BUCKET', default: '', type: 'string' },
	'renditions.store.accessKeyId': { env: 'RENDITION_STORE_ACCESS_KEY_ID', default: '', type: 'string' },
	'renditions.store.secretAccessKey': { env: 'RENDITION_STORE_SECRET_ACCESS_KEY', default: '', type: 'string' },
	'renditions.store.readTimeoutMs': { env: 'RENDITION_STORE_READ_TIMEOUT_MS', default: 2000, type: 'number' },
	'renditions.store.writeTimeoutMs': { env: 'RENDITION_STORE_WRITE_TIMEOUT_MS', default: 5000, type: 'number' },

	// Exact sizes, learned: a requested size becomes exact (answered with no
	// extra pixel) once the service has rendered it for this many uploads, stays
	// exact while it is asked for within the window, and at most `maxKnown`
	// sizes are exact at once (the least recently asked leaves first). Any other
	// size snaps up the width ladder.
	'renditions.sizes.minSources': { env: 'RENDITION_SIZES_MIN_SOURCES', default: 10, type: 'number' },
	'renditions.sizes.windowDays': { env: 'RENDITION_SIZES_WINDOW_DAYS', default: 30, type: 'number' },
	'renditions.sizes.maxKnown': { env: 'RENDITION_SIZES_MAX_KNOWN', default: 300, type: 'number' },
	// Exact sizes, listed: the sizes other services publish as metadata with the
	// URL (og:image:width/height, a schema.org ImageObject), so they compute the
	// served size from the source size and must never see a snapped one. Always
	// exact, never counted, never evicted. The storefront's og image and its three
	// Article image ratios.
	'renditions.sizes.contract': {
		env: 'RENDITION_SIZES_CONTRACT',
		default: [
			'1200x630',
			'1200x675',
			'1200x900',
			'1200x1200',
		],
		type: 'array',
	},

	// Rendition pre-generation: the cron renders the renditions an upload is
	// shown at (learned from the renditions already made for its folder) before
	// anyone asks. Needs the store; off while the media directory is empty.
	'renditions.mediaDirectory': { env: 'RENDITIONS_MEDIA_DIRECTORY', default: '', type: 'string' },
	'renditions.cronSchedule': { env: 'RENDITIONS_CRON', default: '*/10 * * * *', type: 'string' },
	'renditions.minSources': { env: 'RENDITIONS_MIN_SOURCES', default: 3, type: 'number' },
	'renditions.maxPerSource': { env: 'RENDITIONS_MAX_PER_SOURCE', default: 16, type: 'number' },

	// Graceful shutdown configuration
	'shutdown.timeout': { env: 'SHUTDOWN_TIMEOUT', default: 30000, type: 'number' },
	'shutdown.forceTimeout': { env: 'SHUTDOWN_FORCE_TIMEOUT', default: 60000, type: 'number' },
}
