import type { OnModuleInit } from '@nestjs/common'
import type { RedisConfig, RenditionStoreConfig } from '#microservice/Config/interfaces/app-config.interface'
import type { CacheLayerName } from '../interfaces/cache-layer.interface.js'
import { randomUUID } from 'node:crypto'
import { Injectable } from '@nestjs/common'
import { TENANT_SCHEMA_PATTERN } from '#microservice/common/constants/tenant.constant'
import { FileFlushIncompleteError, TenantFlushIncompleteError } from '#microservice/common/errors/media-stream.errors'
import { errorMessage } from '#microservice/common/utils/error-message.util'
import { uploadSourceId } from '#microservice/common/utils/source-identity.util'
import { ConfigService } from '#microservice/Config/config.service'
import { CorrelatedLogger } from '#microservice/Correlation/utils/logger.util'
import { TenantDomainsService } from '#microservice/Validation/services/tenant-domains.service'
import { imageNamespace } from '../utils/cache-namespace.util.js'
import { MultiLayerCacheManager } from './multi-layer-cache.manager.js'
import { RedisCacheService } from './redis-cache.service.js'
import { RenditionStoreService } from './rendition-store.service.js'
import { FILE_HOLD_MS, TenantCacheEpochs } from './tenant-cache-epochs.service.js'

const TENANT_FLUSH_CHANNEL = 'mediastream:tenant-flush'
const FILE_FLUSH_CHANNEL = 'mediastream:file-flush'
const FILE_FLUSH_ACK_CHANNEL = 'mediastream:file-flush-ack'
/** A running file flush is kept under this key and its id, for a replica that subscribes after it was broadcast. */
const FILE_FLUSH_KEY_PREFIX = 'file-flush:'

/** For the acknowledgement to travel, on top of the writes it may have to wait for. */
const ACK_MARGIN_MS = 1000

/**
 * Layered tiers in the order they are cleared: a tier is cleared only after
 * every tier it can be refilled from (memory is backfilled from Redis, both
 * from the rendition store), so a request arriving mid-flush cannot copy a
 * stale entry into a tier that is already done. The store goes first, before
 * these.
 */
const LAYERS_BOTTOM_UP: readonly CacheLayerName[] = ['redis', 'memory']

interface TenantFlushMessage {
	tenantSchema: string
	/** The replica that took the request; it has already flushed itself. */
	origin: string
}

interface FileFlushMessage {
	tenantSchema: string
	/** Never the files' names: one can hold a person's. */
	sourceIds: string[]
	flushId: string
}

interface FileFlushAck {
	flushId: string
	/** The replica that will not hand out the files of that flush any more. */
	replica: string
}

interface LocalClear {
	objectsRemoved: number
	storeErrors: string[]
	/** Tiers that could not be cleared, with the reason. */
	failures: string[]
}

export interface TenantFlushResult {
	namespace: string
	objectsRemoved: number
	storeErrors: string[]
	/** Subscribers that received the broadcast, this replica included; 0 when Redis is unreachable. */
	broadcastReceivers: number
}

export interface FileFlushResult {
	/** Different files among the ones named. */
	files: number
	/** Replicas that received the broadcast, this one included; every one of them has acknowledged it. */
	broadcastReceivers: number
}

const SOURCE_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

function isTenantSchema(value: unknown): value is string {
	return typeof value === 'string' && TENANT_SCHEMA_PATTERN.test(value)
}

function isTenantFlushMessage(value: unknown): value is TenantFlushMessage {
	const { tenantSchema, origin } = (value ?? {}) as Partial<Record<keyof TenantFlushMessage, unknown>>
	return isTenantSchema(tenantSchema) && typeof origin === 'string'
}

function isFileFlushMessage(value: unknown): value is FileFlushMessage {
	const { tenantSchema, sourceIds, flushId } = (value ?? {}) as Partial<Record<keyof FileFlushMessage, unknown>>
	return isTenantSchema(tenantSchema) && typeof flushId === 'string'
		&& Array.isArray(sourceIds) && sourceIds.length > 0 && sourceIds.every(id => typeof id === 'string' && SOURCE_ID_PATTERN.test(id))
}

function isFileFlushAck(value: unknown): value is FileFlushAck {
	const { flushId, replica } = (value ?? {}) as Partial<Record<keyof FileFlushAck, unknown>>
	return typeof flushId === 'string' && typeof replica === 'string'
}

/**
 * Cache flush of a whole tenant, or of some of its files, across every replica.
 *
 * Redis and the rendition store are shared, but each replica also holds a
 * private memory tier that a request to one replica cannot reach, so both
 * flushes are broadcast over Redis pub/sub.
 *
 * **A tenant.** The replica that takes the request clears itself and then
 * broadcasts the tenant; every other replica clears itself the same way (the
 * store sweep is idempotent). Clearing a replica starts by re-reading Django's
 * tenant feed: Django sends the flush when a store is suspended or reactivated,
 * so the replica refuses or serves the store's images from then on, not from
 * its next poll, and a request arriving after the clear cannot refill a
 * suspended store's tiers. Then the store, then Redis, then memory (bottom-up,
 * see LAYERS_BOTTOM_UP), advancing the tenant's epoch before each tier. Every
 * cache write checks the epoch the request started with after it lands and
 * removes itself when it moved, so a write that lands after a tier was cleared
 * never survives, whether it came from a request that was already running or
 * from one that read a lower tier just before that tier was cleared. The answer
 * does not wait for the other replicas.
 *
 * **Files.** The answer means that no replica hands out a copy any more and
 * that none can come back, because the caller then drops the copies in front of
 * this service. One round of acknowledgements is enough for that:
 *
 * 1. On the broadcast every replica, this one included, holds the files
 *    (`TenantCacheEpochs`: read from no tier, nothing begun before is kept),
 *    drops them from memory, waits until none of its store writes of them can
 *    still land, and acknowledges. The acknowledgement goes out on the
 *    connection its Redis writes use, so Redis has run those before it.
 * 2. With every acknowledgement in, the shared tiers can only lose copies, so
 *    this replica clears them, within the hold: no replica reads them before
 *    they are clean.
 *
 * **A replica that cannot hear** is not counted by `PUBLISH` and misses both
 * kinds of flush. It keeps nothing, and drops its memory tier when it loses the
 * subscription (`onModuleInit`). A file flush is written to Redis before it is
 * broadcast, and a replica that subscribes, for the first time or again, holds
 * the files of the running ones before it keeps anything: it has either heard a
 * flush or finds it there.
 */
@Injectable()
export class TenantFlushService implements OnModuleInit {
	private readonly instanceId = randomUUID()
	private readonly tenantChannel: string
	private readonly fileChannel: string
	private readonly fileAckChannel: string
	private readonly ackTimeoutMs: number
	/** The file flushes this replica waits for, by id: what to do with the replica that acknowledged. */
	private readonly acknowledged = new Map<string, (replica: string) => void>()
	/** How often the flush channels were lost. */
	private losses = 0

	constructor(
		configService: ConfigService,
		private readonly redisCacheService: RedisCacheService,
		private readonly cacheManager: MultiLayerCacheManager,
		private readonly tenantCacheEpochs: TenantCacheEpochs,
		private readonly renditionStore: RenditionStoreService,
		private readonly tenantDomainsService: TenantDomainsService,
	) {
		// Pub/sub channels are server-wide, not per database: scope the channels to
		// the configured database so environments sharing a server stay apart.
		const { db } = configService.get<RedisConfig>('cache.redis')
		this.tenantChannel = `${TENANT_FLUSH_CHANNEL}:${db}`
		this.fileChannel = `${FILE_FLUSH_CHANNEL}:${db}`
		this.fileAckChannel = `${FILE_FLUSH_ACK_CHANNEL}:${db}`
		this.ackTimeoutMs = configService.get<RenditionStoreConfig>('renditions.store').writeTimeoutMs + ACK_MARGIN_MS
	}

	onModuleInit(): void {
		this.redisCacheService.watchSubscriptions({
			lost: () => this.stopHearing(),
			subscribed: () => this.hear(),
		})
		this.listen(this.tenantChannel, isTenantFlushMessage, message => this.flushAsPeer(message))
		this.listen(this.fileChannel, isFileFlushMessage, message => this.acknowledgeFiles(message))
		this.listen(this.fileAckChannel, isFileFlushAck, async ({ flushId, replica }) => this.acknowledged.get(flushId)?.(replica))
	}

	private stopHearing(): void {
		this.losses++
		if (!this.tenantCacheEpochs.isHearing) {
			return
		}
		this.tenantCacheEpochs.stopHearing()
		CorrelatedLogger.warn('Flush channels lost: the memory tier is dropped and nothing is cached until they are back', TenantFlushService.name)
		this.cacheManager.invalidateLayer('memory').catch((error: unknown) => {
			CorrelatedLogger.error(`Could not drop the memory tier: ${errorMessage(error)}`, undefined, TenantFlushService.name)
		})
	}

	/** Hold the files of every running flush, then start keeping again. */
	private async hear(): Promise<void> {
		const { losses } = this
		for (const flush of await this.redisCacheService.getByPrefix<unknown>(FILE_FLUSH_KEY_PREFIX)) {
			if (isFileFlushMessage(flush)) {
				await this.holdFiles(flush)
			}
		}
		if (losses !== this.losses) {
			return
		}
		this.tenantCacheEpochs.hear()
		CorrelatedLogger.log('Flush channels subscribed, caching', TenantFlushService.name)
		if (losses > 0) {
			// A missed tenant flush may have been a suspension; a failed read is
			// logged and retried by the service.
			void this.tenantDomainsService.refresh()
		}
	}

	/**
	 * Clear the tenant here and on every other replica.
	 * @throws TenantFlushIncompleteError (503) when a tier could not be cleared,
	 * after the broadcast, so the caller retries and the other replicas still flush.
	 */
	async flushTenant(tenantSchema: string): Promise<TenantFlushResult> {
		const namespace = imageNamespace(tenantSchema)
		CorrelatedLogger.log(`Flushing cache for tenant namespace: ${namespace}`, TenantFlushService.name)

		const local = await this.clearLocal(tenantSchema, namespace)
		const broadcastReceivers = await this.broadcast<TenantFlushMessage>(this.tenantChannel, { tenantSchema, origin: this.instanceId })

		if (local.failures.length > 0) {
			throw new TenantFlushIncompleteError({ tenantSchema, failures: local.failures, broadcastReceivers })
		}

		this.logCleared(`Cache flush complete for ${namespace}`, local, `, broadcast reached ${broadcastReceivers} subscriber(s)`)

		return {
			namespace,
			objectsRemoved: local.objectsRemoved,
			storeErrors: local.storeErrors,
			broadcastReceivers,
		}
	}

	/**
	 * Clear every rendition made from these uploads (paths under the tenant's
	 * `uploads/`), here and on every other replica. A file with no renditions is
	 * no error: nothing is left of it either way.
	 * @throws FileFlushIncompleteError (503) when a replica did not acknowledge or
	 * a shared tier could not be cleared in time, after clearing what it could,
	 * so the caller retries.
	 */
	async flushFiles(tenantSchema: string, uploadPaths: readonly string[]): Promise<FileFlushResult> {
		const sourceIds = [
			...new Set(uploadPaths.map(uploadSourceId)),
		]
		const namespace = imageNamespace(tenantSchema)
		const failures: string[] = []
		// Every hold begins after this, so the shared tiers are clean before one ends.
		const started = performance.now()
		const { losses } = this

		const { receivers, acknowledged } = await this.holdOnEveryReplica(tenantSchema, sourceIds)
		if (receivers === 0) {
			failures.push('broadcast: no replica received it')
		}
		else if (acknowledged < receivers) {
			failures.push(`broadcast: ${acknowledged} of ${receivers} replica(s) acknowledged it within ${this.ackTimeoutMs} ms`)
		}

		const [sweep] = await Promise.all([
			this.renditionStore.deleteSources(tenantSchema, sourceIds),
			this.cacheManager.invalidateSources(namespace, sourceIds, 'redis').catch((error: unknown) => {
				failures.push(`redis: ${errorMessage(error)}`)
			}),
		])
		if (!sweep.complete) {
			failures.push(`store: ${sweep.errors.join('; ')}`)
		}
		if (performance.now() - started >= FILE_HOLD_MS) {
			failures.push(`hold: the shared tiers were cleared after more than ${FILE_HOLD_MS} ms, when replicas may read them again`)
		}

		if (losses !== this.losses) {
			// Redis itself may have gone, and the record of this flush with it.
			failures.push('subscription: lost during the flush, a replica that lost it too may have read the shared tiers')
		}

		if (failures.length > 0) {
			throw new FileFlushIncompleteError({
				tenantSchema,
				files: sourceIds.length,
				failures,
				broadcastReceivers: receivers,
			})
		}

		CorrelatedLogger.log(`Cache flush complete for ${sourceIds.length} file(s) of ${namespace}: ${sweep.removed} stored rendition(s) removed, ${receivers} replica(s) acknowledged`, TenantFlushService.name)

		return { files: sourceIds.length, broadcastReceivers: receivers }
	}

	/** Broadcast the hold and wait, no longer than `ackTimeoutMs`, for every replica that received it to acknowledge. */
	private async holdOnEveryReplica(tenantSchema: string, sourceIds: string[]): Promise<{ receivers: number, acknowledged: number }> {
		const flushId = randomUUID()
		const replicas = new Set<string>()
		let receivers = Number.POSITIVE_INFINITY
		const everyone = Promise.withResolvers<void>()
		const deadline = setTimeout(everyone.resolve, this.ackTimeoutMs)
		// Registered first: an acknowledgement can arrive before PUBLISH answers.
		this.acknowledged.set(flushId, (replica) => {
			replicas.add(replica)
			if (replicas.size >= receivers) {
				everyone.resolve()
			}
		})
		try {
			receivers = await this.announce({ tenantSchema, sourceIds, flushId })
			if (replicas.size < receivers) {
				await everyone.promise
			}
			return { receivers, acknowledged: replicas.size }
		}
		finally {
			clearTimeout(deadline)
			this.acknowledged.delete(flushId)
		}
	}

	/** Record the flush for a replica that subscribes later, then broadcast it. */
	private async announce(message: FileFlushMessage): Promise<number> {
		try {
			await this.redisCacheService.set(`${FILE_FLUSH_KEY_PREFIX}${message.flushId}`, message, FILE_HOLD_MS / 1000)
		}
		catch (error: unknown) {
			CorrelatedLogger.warn(`Could not record a file flush: ${errorMessage(error)}`, TenantFlushService.name)
			return 0
		}
		return this.broadcast(this.fileChannel, message)
	}

	/** This replica's part of a file flush. One that fails is not acknowledged, which the replica that took the flush reports. */
	private async acknowledgeFiles(message: FileFlushMessage): Promise<void> {
		await this.holdFiles(message)
		await this.renditionStore.sourceWritesLanded(message.tenantSchema, message.sourceIds)
		await this.broadcast<FileFlushAck>(this.fileAckChannel, { flushId: message.flushId, replica: this.instanceId })
	}

	private async holdFiles({ tenantSchema, sourceIds }: FileFlushMessage): Promise<void> {
		for (const sourceId of sourceIds) {
			this.tenantCacheEpochs.holdSource(tenantSchema, sourceId)
		}
		await this.cacheManager.invalidateSources(imageNamespace(tenantSchema), sourceIds, 'memory')
	}

	/** The tenant feed, then the store, then each layered tier bottom-up, advancing the epoch before each; never stops at a failing step. */
	private async clearLocal(tenantSchema: string, namespace: string): Promise<LocalClear> {
		const failures: string[] = []
		let objectsRemoved = 0
		let storeErrors: string[] = []

		if (!(await this.tenantDomainsService.refresh())) {
			failures.push('tenant feed: could not be read, the store\'s suspension state is not current')
		}

		this.tenantCacheEpochs.advanceTenant(tenantSchema)
		try {
			const sweep = await this.renditionStore.deleteTenant(tenantSchema)
			objectsRemoved = sweep.removed
			storeErrors = sweep.errors
			if (!sweep.complete) {
				failures.push(`store: ${sweep.errors.join('; ')}`)
			}
		}
		catch (error: unknown) {
			failures.push(`store: ${errorMessage(error)}`)
		}

		for (const layer of LAYERS_BOTTOM_UP) {
			this.tenantCacheEpochs.advanceTenant(tenantSchema)
			try {
				await this.cacheManager.invalidateNamespace(namespace, layer)
			}
			catch (error: unknown) {
				failures.push(`${layer}: ${errorMessage(error)}`)
			}
		}

		return { objectsRemoved, storeErrors, failures }
	}

	/** A failed broadcast reaches no replica, which is reported as zero receivers. */
	private async broadcast<T>(channel: string, message: T): Promise<number> {
		try {
			return await this.redisCacheService.publish(channel, JSON.stringify(message))
		}
		catch (error: unknown) {
			CorrelatedLogger.warn(`Broadcast on ${channel} failed: ${errorMessage(error)}`, TenantFlushService.name)
			return 0
		}
	}

	/** Hand every valid message on `channel`, from any replica, to `handle`. */
	private listen<T>(channel: string, isMessage: (value: unknown) => value is T, handle: (message: T) => Promise<void>): void {
		this.redisCacheService.subscribe(channel, (raw) => {
			let message: unknown
			try {
				message = JSON.parse(raw)
			}
			catch {
				CorrelatedLogger.warn(`Ignoring a message on ${channel} with an unparsable payload`, TenantFlushService.name)
				return
			}
			if (!isMessage(message)) {
				CorrelatedLogger.warn(`Ignoring a message on ${channel} with an invalid payload`, TenantFlushService.name)
				return
			}
			handle(message).catch((error: unknown) => {
				CorrelatedLogger.error(`Message on ${channel} failed: ${errorMessage(error)}`, undefined, TenantFlushService.name)
			})
		})
	}

	private async flushAsPeer({ tenantSchema, origin }: TenantFlushMessage): Promise<void> {
		if (origin === this.instanceId) {
			return
		}
		const namespace = imageNamespace(tenantSchema)
		const local = await this.clearLocal(tenantSchema, namespace)
		for (const failure of local.failures) {
			CorrelatedLogger.error(`Peer flush of ${namespace} failed in the ${failure}`, undefined, TenantFlushService.name)
		}
		if (local.failures.length === 0) {
			this.logCleared(`Peer flush for ${namespace}`, local)
		}
	}

	private logCleared(what: string, local: LocalClear, suffix = ''): void {
		CorrelatedLogger.log(`${what}: ${local.objectsRemoved} stored rendition(s) removed${local.storeErrors.length
			? `, ${local.storeErrors.length} error(s)`
			: ''}${suffix}`, TenantFlushService.name)
	}
}
