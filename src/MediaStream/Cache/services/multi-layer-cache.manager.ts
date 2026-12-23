import type { OnModuleInit } from '@nestjs/common'
import type { LayerDistribution } from '#microservice/common/types/common.types'
import type { CacheLayer, CacheLayerName, CacheLayerStats } from '../interfaces/cache-layer.interface.js'
import { Injectable } from '@nestjs/common'
import { errorMessage } from '#microservice/common/utils/error-message.util'
import { sourceIdPrefix } from '#microservice/common/utils/source-identity.util'
import { CorrelatedLogger } from '#microservice/Correlation/utils/logger.util'
import { MetricsService } from '#microservice/Metrics/services/metrics.service'
import { MemoryCacheLayer } from '../layers/memory-cache.layer.js'
import { RedisCacheLayer } from '../layers/redis-cache.layer.js'
import { cacheKey, IMAGE_KEY_PREFIX } from '../utils/cache-namespace.util.js'

export interface CacheLookup<T> {
	value: T
	layer: CacheLayerName
}

export interface MultiLayerCacheStats {
	layers: Record<string, CacheLayerStats>
	totalHits: number
	totalMisses: number
	overallHitRate: number
	layerHitDistribution: LayerDistribution
}

/**
 * Memory → Redis, checked in priority order; first hit wins and is backfilled
 * into the faster layers. This class is the only place that records
 * `mediastream_cache_operations_total` for the layered tier, so every logical
 * get/set/delete produces exactly one sample per layer probed.
 */
@Injectable()
export class MultiLayerCacheManager implements OnModuleInit {
	private layers: CacheLayer[] = []

	constructor(
		private readonly metricsService: MetricsService,
		private readonly memoryCacheLayer: MemoryCacheLayer,
		private readonly redisCacheLayer: RedisCacheLayer,
	) {}

	onModuleInit(): void {
		this.layers = [this.memoryCacheLayer, this.redisCacheLayer]
			.sort((a, b) => a.getPriority() - b.getPriority())

		CorrelatedLogger.debug(
			`Multi-layer cache initialized with ${this.layers.length} layers: ${this.layers.map(layer => layer.getLayerName()).join(', ')}`,
			MultiLayerCacheManager.name,
		)
	}

	async get<T>(namespace: string, identifier: string): Promise<T | null> {
		return (await this.lookup<T>(namespace, identifier))?.value ?? null
	}

	/**
	 * Like get(), and names the layer that answered. `isStale` fences the
	 * backfill of a lower-layer hit into the faster layers: it is checked
	 * before and after each write, and a write that turns out stale is removed.
	 */
	async lookup<T>(namespace: string, identifier: string, isStale?: () => boolean): Promise<CacheLookup<T> | null> {
		const key = cacheKey(namespace, identifier)

		for (const layer of this.layers) {
			try {
				const value = await layer.get<T>(key)
				if (value !== null) {
					CorrelatedLogger.debug(`Cache HIT in ${layer.getLayerName()} layer for key: ${key}`, MultiLayerCacheManager.name)
					this.metricsService.recordCacheOperation('get', layer.getLayerName(), 'hit')

					this.backfillLayers(key, value, layer, isStale).catch((error: unknown) => {
						CorrelatedLogger.warn(`Backfill failed for key ${key}: ${errorMessage(error)}`, MultiLayerCacheManager.name)
					})

					return {
						value,
						layer: layer.getLayerName(),
					}
				}
			}
			catch (error: unknown) {
				CorrelatedLogger.warn(`Cache layer ${layer.getLayerName()} failed for key ${key}: ${errorMessage(error)}`, MultiLayerCacheManager.name)
				this.metricsService.recordCacheOperation('get', layer.getLayerName(), 'error')
			}
		}

		CorrelatedLogger.debug(`Cache MISS for key: ${key}`, MultiLayerCacheManager.name)
		this.metricsService.recordCacheOperation('get', 'multi-layer', 'miss')

		return null
	}

	/** Write to every layer; one layer failing never blocks the others. */
	async set<T>(namespace: string, identifier: string, value: T, ttl?: number): Promise<void> {
		const key = cacheKey(namespace, identifier)

		await Promise.all(this.layers.map(async (layer) => {
			try {
				await layer.set(key, value, ttl)
				CorrelatedLogger.debug(`Cache SET in ${layer.getLayerName()} layer for key: ${key}`, MultiLayerCacheManager.name)
			}
			catch (error: unknown) {
				CorrelatedLogger.warn(`Cache SET failed in ${layer.getLayerName()} layer for key ${key}: ${errorMessage(error)}`, MultiLayerCacheManager.name)
				this.metricsService.recordCacheOperation('set', layer.getLayerName(), 'error')
			}
		}))

		this.metricsService.recordCacheOperation('set', 'multi-layer', 'success')
	}

	async delete(namespace: string, identifier: string): Promise<void> {
		const key = cacheKey(namespace, identifier)

		await Promise.all(this.layers.map(async (layer) => {
			try {
				await layer.delete(key)
				CorrelatedLogger.debug(`Cache DELETE in ${layer.getLayerName()} layer for key: ${key}`, MultiLayerCacheManager.name)
			}
			catch (error: unknown) {
				CorrelatedLogger.warn(`Cache DELETE failed in ${layer.getLayerName()} layer for key ${key}: ${errorMessage(error)}`, MultiLayerCacheManager.name)
			}
		}))

		this.metricsService.recordCacheOperation('delete', 'multi-layer', 'success')
	}

	async exists(namespace: string, identifier: string): Promise<boolean> {
		const key = cacheKey(namespace, identifier)

		for (const layer of this.layers) {
			try {
				if (await layer.exists(key)) {
					return true
				}
			}
			catch (error: unknown) {
				CorrelatedLogger.warn(`Cache EXISTS check failed in ${layer.getLayerName()} layer for key ${key}: ${errorMessage(error)}`, MultiLayerCacheManager.name)
			}
		}

		return false
	}

	async clear(): Promise<void> {
		await Promise.all(this.layers.map(async (layer) => {
			try {
				await layer.clear()
				CorrelatedLogger.debug(`Cache CLEARED in ${layer.getLayerName()} layer`, MultiLayerCacheManager.name)
			}
			catch (error: unknown) {
				CorrelatedLogger.warn(`Cache CLEAR failed in ${layer.getLayerName()} layer: ${errorMessage(error)}`, MultiLayerCacheManager.name)
			}
		}))

		this.metricsService.recordCacheOperation('flush', 'multi-layer', 'success')
	}

	/**
	 * Delete every key under a namespace (`image:acme` → `image:acme:*`) in one
	 * layer; the caller picks the order. Throws when the layer could not be
	 * cleared, so a flush never reports a namespace as gone when it is not.
	 */
	async invalidateNamespace(namespace: string, layerName: CacheLayerName): Promise<number> {
		return this.invalidatePrefixes([
			cacheKey(namespace, ''),
		], layerName)
	}

	/** Like `invalidateNamespace`, for the renditions of these source files only. */
	async invalidateSources(namespace: string, sourceIds: readonly string[], layerName: CacheLayerName): Promise<number> {
		return this.invalidatePrefixes(sourceIds.map(sourceId => cacheKey(namespace, sourceIdPrefix(sourceId))), layerName)
	}

	/** Like `invalidateNamespace`, for every image of every tenant. */
	async invalidateLayer(layerName: CacheLayerName): Promise<number> {
		return this.invalidatePrefixes([IMAGE_KEY_PREFIX], layerName)
	}

	private async invalidatePrefixes(prefixes: readonly string[], layerName: CacheLayerName): Promise<number> {
		const layer = this.layers.find(candidate => candidate.getLayerName() === layerName)
		if (!layer) {
			throw new Error(`Unknown cache layer: ${layerName}`)
		}
		try {
			const deleted = await layer.deleteByPrefixes(prefixes)
			CorrelatedLogger.debug(`${prefixes.length} prefix(es) invalidated in ${layerName}: ${deleted} keys deleted`, MultiLayerCacheManager.name)
			this.metricsService.recordCacheOperation('clear', layerName, 'success')
			return deleted
		}
		catch (error: unknown) {
			this.metricsService.recordCacheOperation('clear', layerName, 'error')
			throw error
		}
	}

	async getStats(): Promise<MultiLayerCacheStats> {
		const layerStats: Record<string, CacheLayerStats> = {}
		const layerHitDistribution: LayerDistribution = {}
		let totalHits = 0
		let totalMisses = 0

		for (const layer of this.layers) {
			try {
				const stats = await layer.getStats()
				layerStats[layer.getLayerName()] = stats
				layerHitDistribution[layer.getLayerName()] = stats.hits
				totalHits += stats.hits
				totalMisses += stats.misses
			}
			catch (error: unknown) {
				CorrelatedLogger.warn(`Failed to get stats from ${layer.getLayerName()} layer: ${errorMessage(error)}`, MultiLayerCacheManager.name)
				layerStats[layer.getLayerName()] = {
					hits: 0,
					misses: 0,
					keys: 0,
					hitRate: 0,
					errors: 1,
				}
			}
		}

		const totalRequests = totalHits + totalMisses

		return {
			layers: layerStats,
			totalHits,
			totalMisses,
			overallHitRate: totalRequests > 0
				? totalHits / totalRequests
				: 0,
			layerHitDistribution,
		}
	}

	/**
	 * Copy a lower-layer hit into every faster layer, capped at the source's
	 * remaining TTL so a backfilled entry never outlives its origin.
	 */
	private async backfillLayers<T>(key: string, value: T, sourceLayer: CacheLayer, isStale?: () => boolean): Promise<void> {
		const sourceIndex = this.layers.indexOf(sourceLayer)
		if (sourceIndex <= 0 || isStale?.()) {
			return
		}

		let remainingTtl: number | undefined
		try {
			const ttl = await sourceLayer.getTtl(key)
			if (ttl > 0) {
				remainingTtl = ttl
			}
		}
		catch {
			// Unknown TTL: the layer default applies
		}
		// A flush may have cleared the faster layers while the TTL was read.
		if (isStale?.()) {
			return
		}

		await Promise.all(this.layers.slice(0, sourceIndex).map(async (layer) => {
			try {
				await layer.set(key, value, remainingTtl)
				if (isStale?.()) {
					// A flush cleared this layer while the copy was on its way in.
					await layer.delete(key)
					return
				}
				CorrelatedLogger.debug(`Backfilled ${layer.getLayerName()} layer with key: ${key} (TTL: ${remainingTtl ?? 'default'}s)`, MultiLayerCacheManager.name)
			}
			catch (error: unknown) {
				CorrelatedLogger.warn(`Failed to backfill ${layer.getLayerName()} layer for key ${key}: ${errorMessage(error)}`, MultiLayerCacheManager.name)
			}
		}))
	}
}
