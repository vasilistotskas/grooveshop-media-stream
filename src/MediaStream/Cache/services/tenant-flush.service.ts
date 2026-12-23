import type { OnModuleInit } from '@nestjs/common'
import type { RedisConfig } from '#microservice/Config/interfaces/app-config.interface'
import type { CacheLayerName } from '../interfaces/cache-layer.interface.js'
import type { StoreSweep } from './rendition-store.service.js'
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
import { TenantCacheEpochs } from './tenant-cache-epochs.service.js'

const TENANT_FLUSH_CHANNEL = 'mediastream:tenant-flush'
const FILE_FLUSH_CHANNEL = 'mediastream:file-flush'

/**
 * Layered tiers in the order they are cleared: a tier is cleared only after
 * every tier it can be refilled from (memory is backfilled from Redis, both
 * from the rendition store), so a request arriving mid-flush cannot copy a
 * stale entry into a tier that is already done. The store goes first, before
 * these.
 */
const LAYERS_BOTTOM_UP: readonly CacheLayerName[] = ['redis', 'memory']

interface FlushMessage {
	tenantSchema: string
	/** The replica that took the request; it clears itself. */
	origin: string
}

interface FileFlushMessage extends FlushMessage {
	sourceIds: string[]
}

/** What one flush clears, tier by tier. */
interface FlushScope {
	/** For the log: never a file's name, which can hold a person's. */
	label: string
	advanceEpoch: () => void
	clearStore: () => Promise<StoreSweep>
	clearLayer: (layer: CacheLayerName) => Promise<number>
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
	/** Subscribers that received the broadcast, this replica included; never 0. */
	broadcastReceivers: number
}

const SOURCE_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

function isFlushMessage(value: unknown): value is FlushMessage {
	if (typeof value !== 'object' || value === null) {
		return false
	}
	const { tenantSchema, origin } = value as Record<string, unknown>
	return typeof tenantSchema === 'string' && TENANT_SCHEMA_PATTERN.test(tenantSchema) && typeof origin === 'string'
}

function isFileFlushMessage(value: unknown): value is FileFlushMessage {
	if (!isFlushMessage(value)) {
		return false
	}
	const { sourceIds } = value as unknown as Record<string, unknown>
	return Array.isArray(sourceIds) && sourceIds.length > 0 && sourceIds.every(id => typeof id === 'string' && SOURCE_ID_PATTERN.test(id))
}

/**
 * Cache flush of a whole tenant, or of some of its files, across every replica.
 *
 * Redis and the rendition store are shared, but each replica also holds a
 * private memory tier that a request to one replica cannot reach. The replica
 * that takes the request clears itself and broadcasts what to clear over Redis
 * pub/sub; every other replica clears itself the same way (the store sweep is
 * idempotent).
 *
 * Clearing goes bottom-up: the store, then Redis, then memory (see
 * LAYERS_BOTTOM_UP), advancing the epoch before each tier. Every cache write
 * checks the epoch the request started with after it lands and removes itself
 * when it moved, so a write that lands after a tier was cleared never survives,
 * whether it came from a request that was already running or from one that read
 * a lower tier just before that tier was cleared.
 *
 * A tenant flush first re-reads Django's tenant feed: Django sends it when a
 * store is suspended or reactivated, so the replica refuses or serves the
 * store's images from then on, not from its next poll, and a request arriving
 * after the clear cannot refill a suspended store's tiers. A flush of files
 * says nothing about the store's state and skips that.
 */
@Injectable()
export class TenantFlushService implements OnModuleInit {
	private readonly instanceId = randomUUID()
	private readonly tenantChannel: string
	private readonly fileChannel: string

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
	}

	onModuleInit(): void {
		this.listen(this.tenantChannel, isFlushMessage, ({ tenantSchema }) => this.clearTenant(tenantSchema))
		this.listen(this.fileChannel, isFileFlushMessage, ({ tenantSchema, sourceIds }) => this.clearTiers(this.fileScope(tenantSchema, sourceIds)))
	}

	/**
	 * Clear the tenant here and on every other replica.
	 * @throws TenantFlushIncompleteError (503) when a tier could not be cleared,
	 * after the broadcast, so the caller retries and the other replicas still flush.
	 */
	async flushTenant(tenantSchema: string): Promise<TenantFlushResult> {
		const namespace = imageNamespace(tenantSchema)
		CorrelatedLogger.log(`Flushing cache for tenant namespace: ${namespace}`, TenantFlushService.name)

		const local = await this.clearTenant(tenantSchema)
		const broadcastReceivers = await this.broadcast(this.tenantChannel, { tenantSchema, origin: this.instanceId })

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
	 *
	 * The broadcast goes out while this replica clears, not after: the caller
	 * drops the copies in front of this service as soon as it is answered, and a
	 * replica that still held one would hand it straight back.
	 * @throws FileFlushIncompleteError (503) when a tier could not be cleared or no replica heard the broadcast
	 */
	async flushFiles(tenantSchema: string, uploadPaths: readonly string[]): Promise<FileFlushResult> {
		const sourceIds = [
			...new Set(uploadPaths.map(uploadSourceId)),
		]
		const scope = this.fileScope(tenantSchema, sourceIds)

		const [local, broadcastReceivers] = await Promise.all([
			// First: it advances the epoch before it awaits anything, so nothing this
			// replica still writes can reach a peer that has already cleared.
			this.clearTiers(scope),
			this.broadcast(this.fileChannel, { tenantSchema, origin: this.instanceId, sourceIds }),
		])
		// This replica subscribes too, so nobody listening means the others were not told.
		const failures = broadcastReceivers === 0
			? [...local.failures, 'broadcast: no replica received it, their memory tiers may still hold copies']
			: local.failures

		if (failures.length > 0) {
			throw new FileFlushIncompleteError({
				tenantSchema,
				files: sourceIds.length,
				failures,
				broadcastReceivers,
			})
		}

		this.logCleared(`Cache flush complete for ${scope.label}`, local, `, broadcast reached ${broadcastReceivers} subscriber(s)`)

		return { files: sourceIds.length, broadcastReceivers }
	}

	private async clearTenant(tenantSchema: string): Promise<LocalClear> {
		const feedRead = await this.tenantDomainsService.refresh()
		const namespace = imageNamespace(tenantSchema)
		const local = await this.clearTiers({
			label: namespace,
			advanceEpoch: () => this.tenantCacheEpochs.advanceTenant(tenantSchema),
			clearStore: () => this.renditionStore.deleteTenant(tenantSchema),
			clearLayer: layer => this.cacheManager.invalidateNamespace(namespace, layer),
		})
		if (!feedRead) {
			local.failures.unshift('tenant feed: could not be read, the store\'s suspension state is not current')
		}
		return local
	}

	private fileScope(tenantSchema: string, sourceIds: readonly string[]): FlushScope {
		const namespace = imageNamespace(tenantSchema)
		return {
			label: `${sourceIds.length} file(s) of ${namespace}`,
			advanceEpoch: () => {
				for (const sourceId of sourceIds) {
					this.tenantCacheEpochs.advanceSource(tenantSchema, sourceId)
				}
			},
			clearStore: () => this.renditionStore.deleteSources(tenantSchema, sourceIds),
			clearLayer: layer => this.cacheManager.invalidateSources(namespace, sourceIds, layer),
		}
	}

	/** The store, then each layered tier bottom-up, advancing the epoch before each; never stops at a failing step, never rejects. */
	private async clearTiers(scope: FlushScope): Promise<LocalClear> {
		const local: LocalClear = { objectsRemoved: 0, storeErrors: [], failures: [] }

		scope.advanceEpoch()
		try {
			const sweep = await scope.clearStore()
			local.objectsRemoved = sweep.removed
			local.storeErrors = sweep.errors
			if (!sweep.complete) {
				local.failures.push(`store: ${sweep.errors.join('; ')}`)
			}
		}
		catch (error: unknown) {
			local.failures.push(`store: ${errorMessage(error)}`)
		}

		for (const layer of LAYERS_BOTTOM_UP) {
			scope.advanceEpoch()
			try {
				await scope.clearLayer(layer)
			}
			catch (error: unknown) {
				local.failures.push(`${layer}: ${errorMessage(error)}`)
			}
		}

		return local
	}

	/** A failed broadcast leaves the other replicas unflushed, which is reported as zero receivers. */
	private async broadcast<T extends FlushMessage>(channel: string, message: T): Promise<number> {
		try {
			return await this.redisCacheService.publish(channel, JSON.stringify(message))
		}
		catch (error: unknown) {
			CorrelatedLogger.warn(`Flush broadcast failed, other replicas keep their cache: ${errorMessage(error)}`, TenantFlushService.name)
			return 0
		}
	}

	/** Clear this replica for every flush another one broadcasts on `channel`. */
	private listen<T extends FlushMessage>(channel: string, isMessage: (value: unknown) => value is T, clear: (message: T) => Promise<LocalClear>): void {
		this.redisCacheService.subscribe(channel, (raw) => {
			this.handleBroadcast(raw, isMessage, clear).catch((error: unknown) => {
				CorrelatedLogger.error(`Flush broadcast on ${channel} failed: ${errorMessage(error)}`, undefined, TenantFlushService.name)
			})
		})
	}

	private async handleBroadcast<T extends FlushMessage>(raw: string, isMessage: (value: unknown) => value is T, clear: (message: T) => Promise<LocalClear>): Promise<void> {
		let message: unknown
		try {
			message = JSON.parse(raw)
		}
		catch {
			CorrelatedLogger.warn('Ignoring flush broadcast with an unparsable payload', TenantFlushService.name)
			return
		}

		if (!isMessage(message)) {
			CorrelatedLogger.warn('Ignoring flush broadcast with an invalid payload', TenantFlushService.name)
			return
		}

		if (message.origin === this.instanceId) {
			return
		}

		const namespace = imageNamespace(message.tenantSchema)
		const local = await clear(message)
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
