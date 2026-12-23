import type { MockedObject } from 'vitest'
import type { MultiLayerCacheManager } from '#microservice/Cache/services/multi-layer-cache.manager'
import type { RedisCacheService, SubscriptionListener } from '#microservice/Cache/services/redis-cache.service'
import type { RenditionStoreService } from '#microservice/Cache/services/rendition-store.service'
import type { TenantDomainsService } from '#microservice/Validation/services/tenant-domains.service'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FILE_HOLD_MS, TenantCacheEpochs } from '#microservice/Cache/services/tenant-cache-epochs.service'
import { TenantFlushService } from '#microservice/Cache/services/tenant-flush.service'
import { FileFlushIncompleteError, TenantFlushIncompleteError } from '#microservice/common/errors/media-stream.errors'
import { uploadSourceId } from '#microservice/common/utils/source-identity.util'
import { CorrelatedLogger } from '#microservice/Correlation/utils/logger.util'
import { createConfigServiceMock } from '../../helpers/config-service.mock.js'
import 'reflect-metadata'

type Handler = (message: string) => void

const TENANT_CHANNEL = 'mediastream:tenant-flush:2'
const FILE_CHANNEL = 'mediastream:file-flush:2'
const ACK_CHANNEL = 'mediastream:file-flush-ack:2'
/** An upload of the store, and another nobody flushes. */
const PHOTO = 'users/a.png'
const PHOTO_ID = uploadSourceId(PHOTO)
const OTHER_ID = uploadSourceId('users/b.png')
/** The store's write deadline under test; with the margin, how long acknowledgements are awaited. */
const WRITE_TIMEOUT_MS = 400
const ACK_TIMEOUT_MS = WRITE_TIMEOUT_MS + 1000

describe('tenantFlushService', () => {
	let service: TenantFlushService
	let redis: MockedObject<RedisCacheService>
	let cacheManager: MockedObject<MultiLayerCacheManager>
	let epochs: TenantCacheEpochs
	let store: MockedObject<RenditionStoreService>
	let tenantFeed: MockedObject<TenantDomainsService>
	let handlers: Map<string, Handler>
	let subscriptions: SubscriptionListener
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
			watchSubscriptions: vi.fn((listener: SubscriptionListener) => {
				subscriptions = listener
			}),
			publish: vi.fn().mockResolvedValue(2),
			set: vi.fn().mockResolvedValue(undefined),
			getByPrefix: vi.fn().mockResolvedValue([]),
		} as unknown as MockedObject<RedisCacheService>
		cacheManager = {
			invalidateNamespace: vi.fn(async (namespace: string, layer: string) => {
				clears.push(`${layer}@${epochs.current(namespace.split(':')[1], PHOTO_ID)}`)
				return 1
			}),
			invalidateSources: vi.fn(async (_namespace: string, _sourceIds: string[], layer: string) => {
				clears.push(`${layer}@${epochs.current('acme', PHOTO_ID)}`)
				return 1
			}),
			invalidateLayer: vi.fn(async () => 1),
		} as unknown as MockedObject<MultiLayerCacheManager>
		store = {
			deleteTenant: vi.fn(async (schema: string) => {
				clears.push(`store@${epochs.current(schema, PHOTO_ID)}`)
				return { removed: 1, errors: [], complete: true }
			}),
			deleteSources: vi.fn(async () => {
				clears.push('store')
				return { removed: 1, errors: [], complete: true }
			}),
			sourceWritesLanded: vi.fn(async () => {
				clears.push('own writes landed')
			}),
		} as unknown as MockedObject<RenditionStoreService>
		tenantFeed = {
			refresh: vi.fn(async () => {
				clears.push('feed')
				return true
			}),
		} as unknown as MockedObject<TenantDomainsService>

		service = new TenantFlushService(
			createConfigServiceMock({ 'cache.redis.db': 2, 'renditions.store.writeTimeoutMs': WRITE_TIMEOUT_MS }),
			redis,
			cacheManager,
			epochs,
			store,
			tenantFeed,
		)
		service.onModuleInit()
	})

	describe('subscription', () => {
		it('subscribes to channels scoped to the configured Redis database', () => {
			expect([
				...handlers.keys(),
			]).toEqual([TENANT_CHANNEL, FILE_CHANNEL, ACK_CHANNEL])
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

	describe('subscribing and losing the subscription', () => {
		/** Whether a result begun now would be kept. */
		function keeps(): boolean {
			return epochs.mayKeep('acme', PHOTO_ID, epochs.current('acme', PHOTO_ID))
		}

		it('watches the subscriptions before it asks for any, so the first one is not missed', () => {
			expect(redis.watchSubscriptions.mock.invocationCallOrder[0]).toBeLessThan(redis.subscribe.mock.invocationCallOrder[0])
		})

		it('keeps nothing until it is subscribed for the first time', async () => {
			expect(keeps()).toBe(false)

			await subscriptions.subscribed()

			expect(keeps()).toBe(true)
			// The feed is loaded at start already.
			expect(tenantFeed.refresh).not.toHaveBeenCalled()
		})

		it('holds the files of every running flush before it keeps anything: it was not counted for them', async () => {
			let read = (_flushes: unknown[]): void => {}
			redis.getByPrefix.mockReturnValue(new Promise((resolve) => {
				read = resolve
			}))
			const subscribed = subscriptions.subscribed()
			expect(keeps()).toBe(false)

			read([
				{
					tenantSchema: 'acme',
					sourceIds: [PHOTO_ID],
					flushId: 'running',
				},
				'no flush',
			])
			await subscribed

			expect(redis.getByPrefix).toHaveBeenCalledExactlyOnceWith('file-flush:')
			expect(epochs.isHeld('acme', PHOTO_ID)).toBe(true)
			expect(cacheManager.invalidateSources).toHaveBeenCalledExactlyOnceWith('image:acme', [PHOTO_ID], 'memory')
			expect(redis.publish).not.toHaveBeenCalled()
			expect(keeps()).toBe(true)
		})

		it('keeps nothing when the running flushes cannot be read, and says so to the connection', async () => {
			redis.getByPrefix.mockRejectedValue(new Error('Redis not connected'))

			await expect(subscriptions.subscribed()).rejects.toThrow('Redis not connected')

			expect(keeps()).toBe(false)
		})

		it('drops the whole memory tier when the subscription is lost, once, and keeps nothing until it is back', async () => {
			await subscriptions.subscribed()

			subscriptions.lost()
			// Every attempt to reconnect that fails is a loss too.
			subscriptions.lost()

			expect(cacheManager.invalidateLayer).toHaveBeenCalledExactlyOnceWith('memory')
			expect(keeps()).toBe(false)

			await subscriptions.subscribed()
			expect(keeps()).toBe(true)
		})

		it('keeps nothing when the subscription is lost again while the running flushes are read', async () => {
			let read = (_flushes: unknown[]): void => {}
			redis.getByPrefix.mockReturnValue(new Promise((resolve) => {
				read = resolve
			}))
			const subscribed = subscriptions.subscribed()

			subscriptions.lost()
			read([])
			await subscribed

			expect(keeps()).toBe(false)
		})

		it('re-reads the tenant feed once it is back: a suspension may have been missed', async () => {
			await subscriptions.subscribed()
			subscriptions.lost()
			expect(tenantFeed.refresh).not.toHaveBeenCalled()

			await subscriptions.subscribed()

			expect(tenantFeed.refresh).toHaveBeenCalledOnce()
		})
	})

	describe('flushFiles', () => {
		/** The replicas that answer the broadcast besides this one, and what they do first. */
		let peers: Array<() => Promise<void>>

		beforeEach(() => {
			peers = [
				async () => {},
			]
			redis.publish.mockImplementation(async (channel: string, message: string) => {
				if (channel === FILE_CHANNEL) {
					const { flushId } = JSON.parse(message)
					handlers.get(FILE_CHANNEL)!(message)
					peers.forEach((first, index) => {
						void first().then(() => {
							clears.push('peer acknowledged')
							handlers.get(ACK_CHANNEL)!(JSON.stringify({ flushId, replica: `peer-${index}` }))
						})
					})
					return 1 + peers.length
				}
				handlers.get(channel)!(message)
				return 1 + peers.length
			})
		})

		afterEach(() => {
			vi.useRealTimers()
		})

		it('clears the shared tiers only once every replica holds the files, and leaves the tenant feed alone', async () => {
			let release = (): void => {}
			let asked = (): void => {}
			const peerAsked = new Promise<void>((resolve) => {
				asked = resolve
			})
			peers = [
				() => new Promise((resolve) => {
					release = resolve
					asked()
				}),
			]

			const flush = service.flushFiles('acme', [PHOTO])
			await peerAsked
			await new Promise(resolve => setImmediate(resolve))
			// This replica dropped its own copies; the other one has not answered.
			expect(clears).toEqual(['memory@1', 'own writes landed'])
			release()

			await expect(flush).resolves.toEqual({ files: 1, broadcastReceivers: 2 })
			expect(clears).toEqual([
				'memory@1',
				'own writes landed',
				'peer acknowledged',
				'store',
				'redis@1',
			])
			expect(store.deleteSources).toHaveBeenCalledExactlyOnceWith('acme', [PHOTO_ID])
			expect(cacheManager.invalidateSources).toHaveBeenCalledWith('image:acme', [PHOTO_ID], 'redis')
			expect(tenantFeed.refresh).not.toHaveBeenCalled()
		})

		it('holds the files it clears, no other file and no other tenant', async () => {
			await service.flushFiles('acme', [PHOTO])

			expect(epochs.isHeld('acme', PHOTO_ID)).toBe(true)
			expect(epochs.isHeld('acme', OTHER_ID)).toBe(false)
			expect(epochs.isHeld('other', PHOTO_ID)).toBe(false)
		})

		it('counts a file named twice, or spelled two ways, once', async () => {
			const result = await service.flushFiles('acme', [PHOTO, 'users//a.png', 'users/b.png'])

			expect(result).toEqual({ files: 2, broadcastReceivers: 2 })
			expect(store.deleteSources).toHaveBeenCalledExactlyOnceWith('acme', [PHOTO_ID, OTHER_ID])
		})

		it('records the flush for as long as a hold, before it broadcasts it', async () => {
			await service.flushFiles('acme', [PHOTO])

			const { flushId } = JSON.parse(redis.publish.mock.calls[0][1])
			expect(redis.set).toHaveBeenCalledExactlyOnceWith(`file-flush:${flushId}`, {
				tenantSchema: 'acme',
				sourceIds: [PHOTO_ID],
				flushId,
			}, FILE_HOLD_MS / 1000)
			expect(redis.set.mock.invocationCallOrder[0]).toBeLessThan(redis.publish.mock.invocationCallOrder[0])
		})

		it('names no file to Redis', async () => {
			await service.flushFiles('acme', [PHOTO])

			const [channel, message] = redis.publish.mock.calls[0]
			expect(channel).toBe(FILE_CHANNEL)
			expect(JSON.parse(message)).toEqual({
				tenantSchema: 'acme',
				sourceIds: [PHOTO_ID],
				flushId: expect.any(String),
			})
		})

		it('succeeds when nothing was stored for the file', async () => {
			store.deleteSources.mockResolvedValue({ removed: 0, errors: [], complete: true })
			cacheManager.invalidateSources.mockResolvedValue(0)

			await expect(service.flushFiles('acme', [PHOTO])).resolves.toEqual({ files: 1, broadcastReceivers: 2 })
		})

		async function failure(flush: Promise<unknown>): Promise<FileFlushIncompleteError> {
			const error = await flush.catch((caught: unknown) => caught)
			expect(error).toBeInstanceOf(FileFlushIncompleteError)
			expect((error as FileFlushIncompleteError).status).toBe(503)
			return error as FileFlushIncompleteError
		}

		it('fails with 503 at the deadline when a replica never acknowledges, after clearing the shared tiers', async () => {
			vi.useFakeTimers()
			peers = [
				async () => {},
				() => new Promise(() => {}),
			]

			const flush = failure(service.flushFiles('acme', [PHOTO]))
			await vi.advanceTimersByTimeAsync(ACK_TIMEOUT_MS - 1)
			expect(clears).not.toContain('store')
			await vi.advanceTimersByTimeAsync(1)

			expect((await flush).context).toEqual({
				tenantSchema: 'acme',
				files: 1,
				failures: [`broadcast: 2 of 3 replica(s) acknowledged it within ${ACK_TIMEOUT_MS} ms`],
				broadcastReceivers: 3,
			})
			expect(clears.slice(-2)).toEqual(['store', 'redis@1'])
		})

		it('counts each replica once, and no acknowledgement of another flush', async () => {
			vi.useFakeTimers()
			peers = [
				() => new Promise(() => {}),
			]
			const flush = failure(service.flushFiles('acme', [PHOTO]))
			await vi.advanceTimersByTimeAsync(0)
			const acknowledgements = redis.publish.mock.calls.filter(([channel]) => channel === ACK_CHANNEL)
			expect(acknowledgements).toHaveLength(1)

			handlers.get(ACK_CHANNEL)!(acknowledgements[0][1])
			handlers.get(ACK_CHANNEL)!(JSON.stringify({ flushId: 'another', replica: 'peer-0' }))
			await vi.advanceTimersByTimeAsync(ACK_TIMEOUT_MS)

			expect((await flush).context).toMatchObject({
				failures: [
					expect.stringContaining('1 of 2 replica(s)'),
				],
			})
		})

		it('fails with 503 when a shared tier could not be cleared, and names both', async () => {
			store.deleteSources.mockResolvedValue({
				removed: 0,
				errors: ['acme/x: AccessDenied'],
				complete: false,
			})
			cacheManager.invalidateSources.mockImplementation(async (_namespace: string, _sourceIds: readonly string[], layer: string) => {
				if (layer === 'redis') {
					throw new Error('Redis not connected')
				}
				return 0
			})

			expect((await failure(service.flushFiles('acme', [PHOTO]))).context).toMatchObject({
				failures: ['redis: Redis not connected', 'store: acme/x: AccessDenied'],
			})
		})

		it('fails with 503 when the subscription was lost meanwhile: the record of the flush may be gone with Redis', async () => {
			store.deleteSources.mockImplementation(async () => {
				subscriptions.lost()
				return { removed: 1, errors: [], complete: true }
			})

			expect((await failure(service.flushFiles('acme', [PHOTO]))).context).toMatchObject({
				failures: [
					expect.stringContaining('subscription'),
				],
			})
		})

		it('fails with 503 when the shared tiers were not clean before a hold could end', async () => {
			vi.useFakeTimers()
			store.deleteSources.mockImplementation(async () => {
				vi.advanceTimersByTime(FILE_HOLD_MS)
				return { removed: 1, errors: [], complete: true }
			})

			expect((await failure(service.flushFiles('acme', [PHOTO]))).context).toMatchObject({
				failures: [
					expect.stringContaining('hold'),
				],
			})
		})

		it.each([
			[
				'reached nobody',
				() => redis.publish.mockResolvedValue(0),
			],
			[
				'failed',
				() => redis.publish.mockRejectedValue(new Error('READONLY')),
			],
			[
				'could not be recorded first',
				() => redis.set.mockRejectedValue(new Error('OOM')),
			],
		])('fails with 503 at once when the broadcast %s, after clearing the shared tiers', async (_name, arrange) => {
			arrange()

			expect((await failure(service.flushFiles('acme', [PHOTO]))).context).toMatchObject({
				failures: ['broadcast: no replica received it'],
				broadcastReceivers: 0,
			})
			expect(clears).toEqual(['store', 'redis@0'])
		})
	})

	describe('file flushes of another replica', () => {
		const FLUSH = {
			tenantSchema: 'acme',
			sourceIds: [PHOTO_ID],
			flushId: 'flush-1',
		}

		it('holds the files, drops them from memory, waits for its own writes and only then acknowledges', async () => {
			let landed = (): void => {}
			store.sourceWritesLanded.mockImplementation(() => new Promise((resolve) => {
				landed = resolve
			}))

			await deliver(FLUSH, FILE_CHANNEL)

			expect(epochs.isHeld('acme', PHOTO_ID)).toBe(true)
			expect(cacheManager.invalidateSources).toHaveBeenCalledExactlyOnceWith('image:acme', [PHOTO_ID], 'memory')
			expect(store.sourceWritesLanded).toHaveBeenCalledExactlyOnceWith('acme', [PHOTO_ID])
			expect(redis.publish).not.toHaveBeenCalled()

			landed()
			await new Promise(resolve => setImmediate(resolve))

			expect(redis.publish).toHaveBeenCalledExactlyOnceWith(ACK_CHANNEL, expect.any(String))
			expect(JSON.parse(redis.publish.mock.calls[0][1])).toEqual({
				flushId: 'flush-1',
				replica: expect.any(String),
			})
			// The replica that took the flush clears the shared tiers.
			expect(store.deleteSources).not.toHaveBeenCalled()
		})

		it('does not acknowledge what it could not drop from memory', async () => {
			const error = vi.spyOn(CorrelatedLogger, 'error').mockImplementation(() => {})
			cacheManager.invalidateSources.mockRejectedValue(new Error('boom'))

			await deliver(FLUSH, FILE_CHANNEL)

			expect(redis.publish).not.toHaveBeenCalled()
			expect(error).toHaveBeenCalledWith(expect.stringContaining('boom'), undefined, 'TenantFlushService')
			error.mockRestore()
		})

		it.each([
			['unparsable JSON', '{nope'],
			['a null payload', 'null'],
			[
				'no files',
				{ ...FLUSH, sourceIds: undefined },
			],
			[
				'an empty list',
				{ ...FLUSH, sourceIds: [] },
			],
			[
				'a file that is not a source id',
				{
					...FLUSH,
					sourceIds: [PHOTO_ID, ''],
				},
			],
			[
				'a file that is not a string',
				{
					...FLUSH,
					sourceIds: [7],
				},
			],
			[
				'no flush id',
				{ ...FLUSH, flushId: undefined },
			],
			[
				'an invalid schema',
				{ ...FLUSH, tenantSchema: 'Bad-Schema' },
			],
		])('ignores a message with %s', async (_name, message) => {
			await deliver(message, FILE_CHANNEL)

			expect(epochs.isHeld('acme', PHOTO_ID)).toBe(false)
			expect(redis.publish).not.toHaveBeenCalled()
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
