import type { MockedObject } from 'vitest'
import type { MultiLayerCacheManager } from '#microservice/Cache/services/multi-layer-cache.manager'
import type { RedisCacheService } from '#microservice/Cache/services/redis-cache.service'
import type { RenditionStoreService } from '#microservice/Cache/services/rendition-store.service'
import type { TenantDomainsService } from '#microservice/Validation/services/tenant-domains.service'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TenantCacheEpochs } from '#microservice/Cache/services/tenant-cache-epochs.service'
import { TenantFlushService } from '#microservice/Cache/services/tenant-flush.service'
import { FileFlushIncompleteError, TenantFlushIncompleteError } from '#microservice/common/errors/media-stream.errors'
import { uploadSourceId } from '#microservice/common/utils/source-identity.util'
import { CorrelatedLogger } from '#microservice/Correlation/utils/logger.util'
import { createConfigServiceMock } from '../../helpers/config-service.mock.js'
import 'reflect-metadata'

type Handler = (message: string) => void

const TENANT_CHANNEL = 'mediastream:tenant-flush:2'
const FILE_CHANNEL = 'mediastream:file-flush:2'
/** An upload of the store, and another nobody flushes. */
const PHOTO = 'users/a.png'
const PHOTO_ID = uploadSourceId(PHOTO)
const OTHER_ID = uploadSourceId('users/b.png')

describe('tenantFlushService', () => {
	let service: TenantFlushService
	let redis: MockedObject<RedisCacheService>
	let cacheManager: MockedObject<MultiLayerCacheManager>
	let epochs: TenantCacheEpochs
	let store: MockedObject<RenditionStoreService>
	let tenantFeed: MockedObject<TenantDomainsService>
	let handlers: Map<string, Handler>
	/** Every tier clear, in order, with the tenant's epoch at that moment. */
	let clears: string[]

	/** Delivers a message the way Redis would, then lets the async handler settle. */
	async function deliver(message: unknown, channel = TENANT_CHANNEL): Promise<void> {
		handlers.get(channel)!(typeof message === 'string'
			? message
			: JSON.stringify(message))
		await new Promise(resolve => setImmediate(resolve))
	}

	function publishedMessage(): { tenantSchema: string, origin: string } {
		return JSON.parse(redis.publish.mock.calls[0][1])
	}

	beforeEach(() => {
		clears = []
		handlers = new Map()
		epochs = new TenantCacheEpochs()
		redis = {
			subscribe: vi.fn((channel: string, handler: Handler) => {
				handlers.set(channel, handler)
			}),
			publish: vi.fn().mockResolvedValue(2),
		} as unknown as MockedObject<RedisCacheService>
		cacheManager = {
			invalidateNamespace: vi.fn(async (namespace: string, layer: string) => {
				clears.push(`${layer}@${epochs.current(namespace.split(':')[1], PHOTO_ID)}`)
				return 1
			}),
			invalidateSources: vi.fn(async (namespace: string, _sourceIds: string[], layer: string) => {
				clears.push(`${layer}@${epochs.current(namespace.split(':')[1], PHOTO_ID)}`)
				return 1
			}),
		} as unknown as MockedObject<MultiLayerCacheManager>
		store = {
			deleteTenant: vi.fn(async (schema: string) => {
				clears.push(`store@${epochs.current(schema, PHOTO_ID)}`)
				return { removed: 1, errors: [], complete: true }
			}),
			deleteSources: vi.fn(async (schema: string) => {
				clears.push(`store@${epochs.current(schema, PHOTO_ID)}`)
				return { removed: 1, errors: [], complete: true }
			}),
		} as unknown as MockedObject<RenditionStoreService>
		tenantFeed = {
			refresh: vi.fn(async () => {
				clears.push('feed')
				return true
			}),
		} as unknown as MockedObject<TenantDomainsService>

		service = new TenantFlushService(
			createConfigServiceMock({ 'cache.redis.db': 2 }),
			redis,
			cacheManager,
			epochs,
			store,
			tenantFeed,
		)
		service.onModuleInit()
	})

	describe('subscription', () => {
		it('subscribes to one channel per kind of flush, scoped to the configured Redis database', () => {
			expect([
				...handlers.keys(),
			]).toEqual([TENANT_CHANNEL, FILE_CHANNEL])
		})
	})

	describe('flushTenant', () => {
		it('re-reads the tenant feed, then clears the store, then Redis, then memory, advancing the epoch before each tier', async () => {
			await service.flushTenant('acme')

			expect(clears).toEqual([
				'feed',
				'store@1',
				'redis@2',
				'memory@3',
			])
			expect(cacheManager.invalidateNamespace).toHaveBeenCalledWith('image:acme', 'redis')
			expect(cacheManager.invalidateNamespace).toHaveBeenCalledWith('image:acme', 'memory')
		})

		it('broadcasts only after the local clear', async () => {
			redis.publish.mockImplementation(async () => {
				clears.push('publish')
				return 2
			})

			await service.flushTenant('acme')

			expect(clears.at(-1)).toBe('publish')
		})

		it('advances only the flushed tenant\'s epoch', async () => {
			await service.flushTenant('tenant_a')

			expect(epochs.current('tenant_a', PHOTO_ID)).toBe(3)
			expect(epochs.current('tenant_b', PHOTO_ID)).toBe(0)
		})

		it('reports the namespace, the removed renditions and the broadcast receivers', async () => {
			store.deleteTenant.mockResolvedValue({
				removed: 4,
				errors: ['boom'],
				complete: true,
			})

			const result = await service.flushTenant('acme')

			expect(result).toEqual({
				namespace: 'image:acme',
				objectsRemoved: 4,
				storeErrors: ['boom'],
				broadcastReceivers: 2,
			})
		})

		it('broadcasts the tenant on the scoped channel', async () => {
			await service.flushTenant('acme')

			expect(redis.publish).toHaveBeenCalledExactlyOnceWith('mediastream:tenant-flush:2', expect.any(String))
			expect(publishedMessage()).toEqual({
				tenantSchema: 'acme',
				origin: expect.any(String),
			})
		})

		it('still succeeds locally, with zero receivers, when only the broadcast fails', async () => {
			redis.publish.mockRejectedValue(new Error('READONLY'))

			const result = await service.flushTenant('acme')

			expect(result.broadcastReceivers).toBe(0)
		})

		it('fails with 503 when a tier could not be cleared, after clearing the rest and broadcasting', async () => {
			cacheManager.invalidateNamespace.mockImplementation(async (_namespace: string, layer: string) => {
				if (layer === 'redis') {
					throw new Error('Redis not connected')
				}
				clears.push(layer)
				return 0
			})

			const error = await service.flushTenant('acme').catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(TenantFlushIncompleteError)
			expect((error as TenantFlushIncompleteError).status).toBe(503)
			expect((error as TenantFlushIncompleteError).context).toMatchObject({
				failures: ['redis: Redis not connected'],
			})
			expect(clears).toContain('memory')
			expect(redis.publish).toHaveBeenCalledOnce()
		})

		it('fails with 503 when a rendition of the tenant could not be removed from the store', async () => {
			store.deleteTenant.mockResolvedValue({
				removed: 0,
				errors: ['acme/x: AccessDenied'],
				complete: false,
			})

			const error = await service.flushTenant('acme').catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(TenantFlushIncompleteError)
			expect((error as TenantFlushIncompleteError).context).toMatchObject({
				failures: ['store: acme/x: AccessDenied'],
			})
		})

		it('still succeeds when the sweep reports errors but removed everything it listed', async () => {
			store.deleteTenant.mockResolvedValue({
				removed: 2,
				errors: ['listing warning'],
				complete: true,
			})

			await expect(service.flushTenant('acme')).resolves.toMatchObject({
				objectsRemoved: 2,
				storeErrors: ['listing warning'],
			})
		})

		it('fails with 503 when the store sweep throws', async () => {
			store.deleteTenant.mockRejectedValue(new Error('EIO'))

			await expect(service.flushTenant('acme')).rejects.toBeInstanceOf(TenantFlushIncompleteError)
		})

		// Django retries on 503, so a suspension whose state this replica could
		// not read is sent again rather than left to the next poll.
		it('fails with 503 when the tenant feed could not be read, after clearing every tier and broadcasting', async () => {
			tenantFeed.refresh.mockResolvedValue(false)

			const error = await service.flushTenant('acme').catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(TenantFlushIncompleteError)
			expect((error as TenantFlushIncompleteError).context).toMatchObject({
				failures: [
					expect.stringContaining('tenant feed'),
				],
			})
			expect(clears).toEqual(['store@1', 'redis@2', 'memory@3'])
			expect(redis.publish).toHaveBeenCalledOnce()
		})
	})

	describe('flushFiles', () => {
		it('clears the files from the store, then Redis, then memory, advancing the epoch before each tier, and leaves the tenant feed alone', async () => {
			await service.flushFiles('acme', [PHOTO])

			expect(clears).toEqual(['store@1', 'redis@2', 'memory@3'])
			expect(store.deleteSources).toHaveBeenCalledExactlyOnceWith('acme', [PHOTO_ID])
			expect(cacheManager.invalidateSources).toHaveBeenCalledWith('image:acme', [PHOTO_ID], 'redis')
			expect(cacheManager.invalidateSources).toHaveBeenCalledWith('image:acme', [PHOTO_ID], 'memory')
			expect(store.deleteTenant).not.toHaveBeenCalled()
			expect(cacheManager.invalidateNamespace).not.toHaveBeenCalled()
		})

		it('advances the epoch of the files it clears, of no other file and of no other tenant', async () => {
			await service.flushFiles('acme', [PHOTO])

			expect(epochs.current('acme', PHOTO_ID)).toBe(3)
			expect(epochs.current('acme', OTHER_ID)).toBe(0)
			expect(epochs.current('other', PHOTO_ID)).toBe(0)
		})

		it('counts a file named twice, or spelled two ways, once', async () => {
			const result = await service.flushFiles('acme', [PHOTO, 'users//a.png', 'users/b.png'])

			expect(result).toEqual({ files: 2, broadcastReceivers: 2 })
			expect(store.deleteSources).toHaveBeenCalledExactlyOnceWith('acme', [PHOTO_ID, OTHER_ID])
		})

		it('tells the other replicas while it clears, its own writes already fenced, and names no file to Redis', async () => {
			let epochAtPublish = 0
			let clearedAtPublish: string[] = []
			redis.publish.mockImplementation(async () => {
				epochAtPublish = epochs.current('acme', PHOTO_ID)
				clearedAtPublish = clears.filter(tier => tier.startsWith('memory'))
				return 2
			})

			await service.flushFiles('acme', [PHOTO])

			expect(epochAtPublish).toBe(1)
			expect(clearedAtPublish).toEqual([])
			expect(redis.publish).toHaveBeenCalledExactlyOnceWith(FILE_CHANNEL, expect.any(String))
			expect(publishedMessage()).toEqual({
				tenantSchema: 'acme',
				origin: expect.any(String),
				sourceIds: [PHOTO_ID],
			})
		})

		it('succeeds when nothing was stored for the file', async () => {
			store.deleteSources.mockResolvedValue({ removed: 0, errors: [], complete: true })
			cacheManager.invalidateSources.mockResolvedValue(0)

			await expect(service.flushFiles('acme', [PHOTO])).resolves.toEqual({ files: 1, broadcastReceivers: 2 })
		})

		it('fails with 503 when a tier could not be cleared, after clearing the rest and broadcasting', async () => {
			store.deleteSources.mockResolvedValue({
				removed: 0,
				errors: ['acme/x: AccessDenied'],
				complete: false,
			})

			const error = await service.flushFiles('acme', [PHOTO]).catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(FileFlushIncompleteError)
			expect((error as FileFlushIncompleteError).status).toBe(503)
			expect((error as FileFlushIncompleteError).context).toEqual({
				tenantSchema: 'acme',
				files: 1,
				failures: ['store: acme/x: AccessDenied'],
				broadcastReceivers: 2,
			})
			expect(clears).toEqual(['redis@2', 'memory@3'])
			expect(redis.publish).toHaveBeenCalledOnce()
		})

		// The caller purges the edge once it is answered, so a replica that was not
		// told would hand the photo straight back.
		it.each([
			[
				'reached nobody',
				() => redis.publish.mockResolvedValue(0),
			],
			[
				'failed',
				() => redis.publish.mockRejectedValue(new Error('READONLY')),
			],
		])('fails with 503 when the broadcast %s', async (_name, arrange) => {
			arrange()

			const error = await service.flushFiles('acme', [PHOTO]).catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(FileFlushIncompleteError)
			expect((error as FileFlushIncompleteError).context).toMatchObject({
				failures: [
					expect.stringContaining('broadcast'),
				],
				broadcastReceivers: 0,
			})
			expect(clears).toEqual(['store@1', 'redis@2', 'memory@3'])
		})
	})

	describe('peer broadcasts of files', () => {
		const PEER = 'another-replica'

		it('clears the files like the replica that took the request, and does not broadcast again', async () => {
			await deliver({
				tenantSchema: 'acme',
				origin: PEER,
				sourceIds: [PHOTO_ID],
			}, FILE_CHANNEL)

			expect(clears).toEqual(['store@1', 'redis@2', 'memory@3'])
			expect(store.deleteSources).toHaveBeenCalledExactlyOnceWith('acme', [PHOTO_ID])
			expect(epochs.current('acme', OTHER_ID)).toBe(0)
			expect(redis.publish).not.toHaveBeenCalled()
		})

		it('ignores its own broadcast', async () => {
			await service.flushFiles('acme', [PHOTO])
			const own = publishedMessage()
			clears = []

			await deliver(own, FILE_CHANNEL)

			expect(clears).toEqual([])
		})

		it.each([
			[
				'no files',
				{ tenantSchema: 'acme', origin: PEER },
			],
			[
				'an empty list',
				{ tenantSchema: 'acme', origin: PEER, sourceIds: [] },
			],
			[
				'a file that is not a source id',
				{
					tenantSchema: 'acme',
					origin: PEER,
					sourceIds: [PHOTO_ID, ''],
				},
			],
			[
				'a file that is not a string',
				{
					tenantSchema: 'acme',
					origin: PEER,
					sourceIds: [7],
				},
			],
			[
				'an invalid schema',
				{
					tenantSchema: 'Bad-Schema',
					origin: PEER,
					sourceIds: [PHOTO_ID],
				},
			],
		])('ignores a message with %s: it must not become a flush of the whole store', async (_name, message) => {
			await deliver(message, FILE_CHANNEL)

			expect(clears).toEqual([])
			expect(store.deleteTenant).not.toHaveBeenCalled()
		})
	})

	describe('peer broadcasts', () => {
		const PEER = 'another-replica'

		it('re-reads the tenant feed, then clears the store, then Redis, then memory, advancing the epoch before each tier', async () => {
			await deliver({ tenantSchema: 'acme', origin: PEER })

			expect(clears).toEqual([
				'feed',
				'store@1',
				'redis@2',
				'memory@3',
			])
		})

		it('names a tenant feed it could not read', async () => {
			const error = vi.spyOn(CorrelatedLogger, 'error').mockImplementation(() => {})
			tenantFeed.refresh.mockResolvedValue(false)

			await deliver({ tenantSchema: 'acme', origin: PEER })

			expect(error).toHaveBeenCalledWith(expect.stringContaining('tenant feed'), undefined, 'TenantFlushService')
			expect(clears).toEqual(['store@1', 'redis@2', 'memory@3'])
			error.mockRestore()
		})

		it('does not broadcast again', async () => {
			await deliver({ tenantSchema: 'acme', origin: PEER })

			expect(redis.publish).not.toHaveBeenCalled()
		})

		it('ignores its own broadcast', async () => {
			await service.flushTenant('acme')
			const own = publishedMessage()
			clears = []

			await deliver(own)

			expect(clears).toEqual([])
			expect(epochs.current('acme', PHOTO_ID)).toBe(3)
		})

		it.each([
			['unparsable JSON', '{nope'],
			['a non-object', '42'],
			['a null payload', 'null'],
			[
				'a missing origin',
				{ tenantSchema: 'acme' },
			],
			[
				'a missing tenant',
				{ origin: PEER },
			],
			[
				'a non-string tenant',
				{ tenantSchema: 7, origin: PEER },
			],
			[
				'an invalid schema',
				{ tenantSchema: 'Bad-Schema', origin: PEER },
			],
			[
				'a traversal attempt',
				{ tenantSchema: '../etc', origin: PEER },
			],
		])('ignores %s', async (_name, message) => {
			await deliver(message)

			expect(clears).toEqual([])
			expect(epochs.current('acme', PHOTO_ID)).toBe(0)
		})

		it('keeps clearing the remaining tiers when one fails, and names it', async () => {
			const error = vi.spyOn(CorrelatedLogger, 'error').mockImplementation(() => {})
			store.deleteTenant.mockRejectedValue(new Error('store gone'))

			await deliver({ tenantSchema: 'acme', origin: PEER })

			expect(cacheManager.invalidateNamespace).toHaveBeenCalledWith('image:acme', 'redis')
			expect(cacheManager.invalidateNamespace).toHaveBeenCalledWith('image:acme', 'memory')
			expect(error).toHaveBeenCalledWith(expect.stringContaining('store: store gone'), undefined, 'TenantFlushService')
			error.mockRestore()
		})
	})
})
