import type { OnModuleDestroy, OnModuleInit } from '@nestjs/common'
import type { RedisConfig } from '#microservice/Config/interfaces/app-config.interface'
import type { CacheStats, ICacheManager } from '../interfaces/cache-manager.interface.js'
import { Buffer } from 'node:buffer'
import { Injectable } from '@nestjs/common'
import { Redis } from 'ioredis'
import { errorMessage } from '#microservice/common/utils/error-message.util'
import { isProduction } from '#microservice/common/utils/runtime-env.util'
import { ConfigService } from '#microservice/Config/config.service'
import { CorrelatedLogger } from '#microservice/Correlation/utils/logger.util'
import { MetricsService } from '#microservice/Metrics/services/metrics.service'
import { IMAGE_KEY_PATTERN } from '../utils/cache-namespace.util.js'
import { decodeImageEnvelope, encodeImageEnvelope } from '../utils/image-envelope.util.js'

const USED_MEMORY_RE = /used_memory:(\d+)/
/** Reconnect backoff: 2s, 4s, … capped at 30s (ioredis drives the retries). */
const RECONNECT_MAX_DELAY_MS = 30000
const KEEP_ALIVE_MS = 30000
const CONNECT_TIMEOUT_MS = 10000
const COMMAND_TIMEOUT_MS = 5000
/**
 * Keys one SCAN call looks at. Measured over 60,000 keys: 57 calls of under a
 * millisecond each, about 40 ms in all, where 100 keys a call took 230 ms.
 */
export const SCAN_COUNT = 1000
/**
 * How often the subscriber is asked whether it is still connected. It only
 * listens, so without this a connection whose other end is gone (its node died)
 * goes unnoticed for minutes, and every message published meanwhile with it.
 */
const SUBSCRIBER_PING_MS = 5000

/** What a subscriber has to know about the time it could not hear. */
export interface SubscriptionListener {
	/** The connection is gone, or could not be made: messages are missed. */
	lost: () => void
	/** Every registered channel is subscribed, for the first time or again. The connection is given up when it rejects, and another one is tried. */
	subscribed: () => Promise<void>
}

@Injectable()
export class RedisCacheService implements ICacheManager, OnModuleInit, OnModuleDestroy {
	private redis!: Redis
	/** Dedicated pub/sub connection: a subscribed connection cannot run other commands. */
	private subscriber!: Redis
	private readonly subscriptions = new Map<string, (message: string) => void>()
	private subscriptionListener: SubscriptionListener | null = null
	private subscriberPing: NodeJS.Timeout | null = null
	private readonly config: RedisConfig
	private readonly keyspaceKeysRe: RegExp
	private readonly stats = {
		hits: 0,
		misses: 0,
		operations: 0,
		errors: 0,
	}

	constructor(
		configService: ConfigService,
		private readonly metricsService: MetricsService,
	) {
		this.config = configService.get<RedisConfig>('cache.redis')
		// `INFO keyspace` lists every populated DB; only the configured one counts.
		this.keyspaceKeysRe = new RegExp(`^db${this.config.db}:keys=(\\d+)`, 'm')
	}

	async onModuleInit(): Promise<void> {
		if (isProduction() && !this.config.password) {
			throw new Error('[RedisCacheService] REDIS_PASSWORD is required in production. Set the REDIS_PASSWORD environment variable and restart.')
		}

		this.redis = new Redis({
			host: this.config.host,
			port: this.config.port,
			password: this.config.password,
			db: this.config.db,
			maxRetriesPerRequest: this.config.maxRetries,
			lazyConnect: true,
			keepAlive: KEEP_ALIVE_MS,
			connectTimeout: CONNECT_TIMEOUT_MS,
			commandTimeout: COMMAND_TIMEOUT_MS,
			// A write the connection dropped is lost, not sent again on the next one:
			// by then the image it holds may have been flushed.
			autoResendUnfulfilledCommands: false,
			retryStrategy: times => Math.min(1000 * 2 ** times, RECONNECT_MAX_DELAY_MS),
		})

		this.redis.on('ready', () => {
			CorrelatedLogger.log('Redis connection ready', RedisCacheService.name)
			this.metricsService.updateActiveConnections('redis', 1)
		})

		this.redis.on('error', (error: unknown) => {
			this.stats.errors++
			CorrelatedLogger.error(`Redis connection error: ${errorMessage(error)}`, undefined, RedisCacheService.name)
			this.metricsService.updateActiveConnections('redis', 0)
		})

		this.redis.on('close', () => {
			CorrelatedLogger.warn('Redis connection closed', RedisCacheService.name)
			this.metricsService.updateActiveConnections('redis', 0)
		})

		// One explicit connect so dependants (circuit-breaker state restore)
		// see a ready client when Redis is up. If it is not, ioredis keeps
		// reconnecting on its own via retryStrategy — never call connect() again.
		try {
			await this.redis.connect()
		}
		catch (error: unknown) {
			CorrelatedLogger.warn(`Redis unavailable at startup, ioredis will keep retrying: ${errorMessage(error)}`, RedisCacheService.name)
		}

		this.openSubscriber()
	}

	async onModuleDestroy(): Promise<void> {
		if (this.subscriberPing) {
			clearInterval(this.subscriberPing)
		}
		await Promise.all([
			this.quit(this.redis, 'Redis'),
			this.quit(this.subscriber, 'Redis subscriber'),
		])
	}

	/** A connection that already dropped rejects its QUIT; shutdown goes on to the other one. */
	private async quit(client: Redis | undefined, name: string): Promise<void> {
		if (!client) {
			return
		}
		try {
			await client.quit()
			CorrelatedLogger.log(`${name} connection closed`, RedisCacheService.name)
		}
		catch (error: unknown) {
			CorrelatedLogger.warn(`${name} QUIT failed: ${errorMessage(error)}`, RedisCacheService.name)
		}
	}

	/**
	 * Run `handler` for every message published to `channel`, from any replica.
	 * Registrations may precede the connection: every `ready` of the subscriber
	 * subscribes them all, so a Redis that is down at startup is not a lost
	 * subscription. Handlers must not throw.
	 */
	subscribe(channel: string, handler: (message: string) => void): void {
		this.subscriptions.set(channel, handler)
		if (this.subscriber?.status === 'ready') {
			this.subscribeAll()
		}
	}

	/** Tell `listener` whenever the subscriptions are made and lost; register it before the channels. */
	watchSubscriptions(listener: SubscriptionListener): void {
		this.subscriptionListener = listener
	}

	/** Receivers of the message (every subscribed replica, this one included); 0 while disconnected. */
	async publish(channel: string, message: string): Promise<number> {
		if (!this.isConnected) {
			CorrelatedLogger.warn('Redis not connected, skipping PUBLISH operation', RedisCacheService.name)
			return 0
		}
		return this.redis.publish(channel, message)
	}

	private openSubscriber(): void {
		this.subscriber = this.redis.duplicate()

		this.subscriber.on('message', (channel: string, message: string) => {
			this.subscriptions.get(channel)?.(message)
		})
		this.subscriber.on('ready', () => this.subscribeAll())
		this.subscriber.on('close', () => this.subscriptionListener?.lost())
		this.subscriber.on('error', (error: unknown) => {
			CorrelatedLogger.error(`Redis subscriber error: ${errorMessage(error)}`, undefined, RedisCacheService.name)
		})

		this.subscriber.connect().catch((error: unknown) => {
			CorrelatedLogger.warn(`Redis subscriber unavailable at startup, ioredis will keep retrying: ${errorMessage(error)}`, RedisCacheService.name)
		})
		this.subscriberPing = setInterval(() => this.pingSubscriber(), SUBSCRIBER_PING_MS).unref()
	}

	private pingSubscriber(): void {
		if (this.subscriber.status !== 'ready') {
			return
		}
		this.subscriber.ping().catch((error: unknown) => this.reconnectSubscriber(`Redis subscriber does not answer: ${errorMessage(error)}`))
	}

	/** Deaf from now on, whether or not the socket has noticed. */
	private reconnectSubscriber(reason: string): void {
		CorrelatedLogger.error(reason, undefined, RedisCacheService.name)
		this.subscriptionListener?.lost()
		this.subscriber.disconnect(true)
	}

	private subscribeAll(): void {
		const channels = [
			...this.subscriptions.keys(),
		]
		if (channels.length === 0) {
			return
		}
		this.subscriber.subscribe(...channels).then(async () => {
			// One registered meanwhile has a SUBSCRIBE of its own on the way.
			if (channels.length === this.subscriptions.size) {
				await this.subscriptionListener?.subscribed()
			}
		}).catch((error: unknown) => {
			// A connection that closed meanwhile reconnects by itself.
			if (this.subscriber.status === 'ready') {
				this.reconnectSubscriber(`Redis SUBSCRIBE failed for ${channels.join(', ')}: ${errorMessage(error)}`)
			}
		})
	}

	get isConnected(): boolean {
		return this.redis?.status === 'ready'
	}

	/** Returns null (a miss) while disconnected; throws on a command error. */
	async get<T>(key: string): Promise<T | null> {
		if (!this.isConnected) {
			this.stats.misses++
			return null
		}

		this.stats.operations++
		let value: Buffer | null
		try {
			value = await this.redis.getBuffer(key)
		}
		catch (error: unknown) {
			this.stats.errors++
			this.stats.misses++
			throw error
		}

		if (value === null) {
			this.stats.misses++
			return null
		}

		this.stats.hits++
		return this.deserializeValue<T>(value)
	}

	/**
	 * `ttl` in seconds; 0/undefined means the configured `cache.redis.ttl`.
	 * Entries are never written without an expiry.
	 */
	async set<T>(key: string, value: T, ttl?: number): Promise<void> {
		if (!this.isConnected) {
			CorrelatedLogger.warn('Redis not connected, skipping SET operation', RedisCacheService.name)
			return
		}

		const effectiveTtl = ttl !== undefined && ttl > 0
			? ttl
			: this.config.ttl
		if (effectiveTtl <= 0) {
			throw new Error(`[RedisCacheService] Redis TTL must be > 0 — cache.redis.ttl is misconfigured (got ${effectiveTtl})`)
		}

		this.stats.operations++
		try {
			await this.redis.set(key, this.serializeValue(value), 'EX', effectiveTtl)
		}
		catch (error: unknown) {
			this.stats.errors++
			throw error
		}
	}

	/**
	 * Take `key` for `ttlSeconds` if nobody holds it (SET NX EX). False when it is
	 * held, and also while disconnected: work that needs the lock is skipped then,
	 * not run unguarded. There is no unlock: the lock lapses, or `delete(key)` frees it.
	 */
	async acquireLock(key: string, ttlSeconds: number): Promise<boolean> {
		if (!this.isConnected) {
			return false
		}
		this.stats.operations++
		try {
			return await this.redis.set(key, '1', 'EX', ttlSeconds, 'NX') === 'OK'
		}
		catch (error: unknown) {
			this.stats.errors++
			throw error
		}
	}

	async delete(key: string): Promise<void> {
		if (!this.isConnected) {
			CorrelatedLogger.warn('Redis not connected, skipping DELETE operation', RedisCacheService.name)
			return
		}

		this.stats.operations++
		try {
			await this.redis.del(key)
		}
		catch (error: unknown) {
			this.stats.errors++
			throw error
		}
	}

	/** The values of every key that starts with `prefix`. @throws while disconnected, or when a read fails: a part must not pass for the whole */
	async getByPrefix<T>(prefix: string): Promise<T[]> {
		if (!this.isConnected) {
			throw new Error('Redis not connected')
		}
		const values: T[] = []
		let cursor = '0'
		do {
			const [nextCursor, keys] = await this.redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', SCAN_COUNT)
			cursor = nextCursor
			for (const value of await Promise.all(keys.map(key => this.get<T>(key)))) {
				if (value !== null) {
					values.push(value)
				}
			}
		} while (cursor !== '0')
		return values
	}

	/**
	 * Remove every image entry (SCAN + DEL). Never FLUSHDB: the database also
	 * holds rate-limit counters and the circuit-breaker state.
	 */
	async clear(): Promise<void> {
		if (!this.isConnected) {
			CorrelatedLogger.warn('Redis not connected, skipping CLEAR operation', RedisCacheService.name)
			return
		}

		this.stats.operations++
		try {
			let deleted = 0
			let cursor = '0'
			do {
				const [nextCursor, keys] = await this.redis.scan(cursor, 'MATCH', IMAGE_KEY_PATTERN, 'COUNT', SCAN_COUNT)
				cursor = nextCursor
				if (keys.length > 0) {
					await this.redis.del(...keys)
					deleted += keys.length
				}
			} while (cursor !== '0')
			CorrelatedLogger.debug(`Redis cache CLEARED: ${deleted} image keys deleted`, RedisCacheService.name)
		}
		catch (error: unknown) {
			this.stats.errors++
			throw error
		}
	}

	async has(key: string): Promise<boolean> {
		if (!this.isConnected) {
			return false
		}

		this.stats.operations++
		try {
			return (await this.redis.exists(key)) === 1
		}
		catch (error: unknown) {
			this.stats.errors++
			CorrelatedLogger.error(`Redis cache HAS error for key ${key}: ${errorMessage(error)}`, undefined, RedisCacheService.name)
			return false
		}
	}

	async getStats(): Promise<CacheStats> {
		const total = this.stats.hits + this.stats.misses
		const hitRate = total > 0
			? this.stats.hits / total
			: 0
		this.metricsService.updateCacheHitRatio('redis', hitRate)

		let keys = 0
		let memoryUsage = 0
		if (this.isConnected) {
			try {
				const keyspace = await this.redis.info('keyspace')
				keys = Number.parseInt(keyspace.match(this.keyspaceKeysRe)?.[1] ?? '0', 10)

				const memory = await this.redis.info('memory')
				memoryUsage = Number.parseInt(memory.match(USED_MEMORY_RE)?.[1] ?? '0', 10)
			}
			catch (error: unknown) {
				CorrelatedLogger.warn(`Failed to get Redis info: ${errorMessage(error)}`, RedisCacheService.name)
			}
		}

		return {
			hits: this.stats.hits,
			misses: this.stats.misses,
			keys,
			ksize: 0,
			vsize: memoryUsage,
			hitRate,
		}
	}

	async ping(): Promise<string> {
		if (!this.isConnected) {
			throw new Error('Redis not connected')
		}
		return this.redis.ping()
	}

	/** Remaining TTL in seconds; -1 when disconnected, unknown, or without expiry. */
	async getTtl(key: string): Promise<number> {
		if (!this.isConnected) {
			return -1
		}

		try {
			return await this.redis.ttl(key)
		}
		catch (error: unknown) {
			CorrelatedLogger.error(`Redis TTL error for key ${key}: ${errorMessage(error)}`, undefined, RedisCacheService.name)
			return -1
		}
	}

	/** Raw client for atomic operations (rate-limit Lua, prefix SCANs); null while disconnected. */
	getClient(): Redis | null {
		return this.isConnected ? this.redis : null
	}

	getConnectionStatus(): { connected: boolean, stats: { hits: number, misses: number, operations: number, errors: number } } {
		return {
			connected: this.isConnected,
			stats: { ...this.stats },
		}
	}

	async getMemoryUsage(): Promise<{ used: number, peak: number, fragmentation: number }> {
		if (!this.isConnected) {
			return { used: 0, peak: 0, fragmentation: 0 }
		}

		try {
			const info = await this.redis.info('memory')
			return {
				used: this.extractMemoryValue(info, 'used_memory'),
				peak: this.extractMemoryValue(info, 'used_memory_peak'),
				fragmentation: this.extractMemoryValue(info, 'mem_fragmentation_ratio'),
			}
		}
		catch (error: unknown) {
			CorrelatedLogger.error(`Redis memory info error: ${errorMessage(error)}`, undefined, RedisCacheService.name)
			return { used: 0, peak: 0, fragmentation: 0 }
		}
	}

	private extractMemoryValue(info: string, key: string): number {
		const match = info.match(new RegExp(`${key}:(\\d+(?:\\.\\d+)?)`))
		return match
			? Number.parseFloat(match[1])
			: 0
	}

	/** Objects carrying a `data: Buffer` use the binary envelope; everything else is JSON. */
	private serializeValue<T>(value: T): Buffer {
		if (value && typeof value === 'object' && 'data' in value && Buffer.isBuffer((value as { data: unknown }).data)) {
			const { data, ...rest } = value as { data: Buffer } & Record<string, unknown>
			return encodeImageEnvelope(rest, data)
		}
		return Buffer.from(JSON.stringify(value), 'utf8')
	}

	/** The binary envelope's payload is returned as a subarray view: no copy of the image bytes. */
	private deserializeValue<T>(value: Buffer): T | null {
		const envelope = decodeImageEnvelope(value)
		if (envelope) {
			return { ...envelope.rest, data: envelope.data } as T
		}

		try {
			return JSON.parse(value.toString('utf8')) as T
		}
		catch {
			CorrelatedLogger.warn('Failed to deserialize Redis value, returning null', RedisCacheService.name)
			return null
		}
	}
}
