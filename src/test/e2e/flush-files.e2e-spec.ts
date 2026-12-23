import type { INestApplication } from '@nestjs/common'
import type { Server } from 'node:http'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import * as process from 'node:process'
import { Test } from '@nestjs/testing'
import sharp from 'sharp'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { MultiLayerCacheManager } from '#microservice/Cache/services/multi-layer-cache.manager'
import { RedisCacheService } from '#microservice/Cache/services/redis-cache.service'
import { sourceIdPrefix, uploadSourceId } from '#microservice/common/utils/source-identity.util'
import MediaStreamModule from '#microservice/media-stream.module'
import { MetricsService } from '#microservice/Metrics/services/metrics.service'
import { TenantDomainsService } from '#microservice/Validation/services/tenant-domains.service'
import { S3Server } from '../helpers/s3-server.js'
import { whenHearing } from '../helpers/when-hearing.js'

/**
 * A flush of single files, over the real thing: two replicas of the service
 * sharing Redis (required, as for the rest of the suite) and an S3-compatible
 * store, in front of an upstream whose files can be taken away.
 */

const SECRET = 'e2e-internal-secret'
const TENANT = `e2e_flush_${process.pid}`
const BUCKET = 'renditions'
/** A database of its own: the flush channels are named after it, so no other process is counted. */
const REDIS_DB = 14
const CONTAIN = '64/64/contain/entropy/transparent/5/80.webp'
const COVER = '32/32/cover/center/transparent/5/90.png'

describe('flush of single files (e2e)', () => {
	let replicaA: INestApplication
	let replicaB: INestApplication
	let upstream: Server
	let upstreamRequests: string[]
	let store: S3Server
	/** Holds every upstream answer back until it is called. */
	let releaseUpstream: Promise<void> | null = null
	/** Redis's id of the connection replica B hears flushes on. */
	let subscriberB: string
	let photo: string
	let other: string
	let test = 0

	async function replica(): Promise<INestApplication> {
		const moduleFixture = await Test.createTestingModule({
			imports: [MediaStreamModule],
		}).compile()
		const app = moduleFixture.createNestApplication()
		await app.init()
		return app
	}

	/** Redis's id of the one connection, but the known ones, that has subscribed to this suite's channels. */
	async function newSubscriber(known: string[]): Promise<string> {
		return vi.waitFor(async () => {
			const list = String(await replicaA.get(RedisCacheService).getClient()!.client('LIST', 'TYPE', 'PUBSUB'))
			const ids = list.split('\n')
				.filter(line => line.includes(` db=${REDIS_DB} `) && / sub=[1-9]/.test(line))
				.map(line => /\bid=(\d+)/.exec(line)![1])
				.filter(id => !known.includes(id))
			if (ids.length !== 1) {
				throw new Error(`Expected one new subscriber, found ${ids.length}`)
			}
			return ids[0]
		})
	}

	function flushFiles(app: INestApplication, files: string[]): request.Test {
		return request(app.getHttpServer())
			.post('/admin/cache/flush-files')
			.set('x-internal-secret', SECRET)
			.send({ tenantSchema: TENANT, files })
	}

	/** A promise, and what settles it. */
	function gate(): { opened: Promise<void>, open: () => void } {
		const { promise, resolve } = Promise.withResolvers<void>()
		return { opened: promise, open: resolve }
	}

	/** Whether the request is still unanswered, once everything local has had time to run. */
	async function pending(answer: Promise<unknown>): Promise<boolean> {
		const still = Symbol('pending')
		return await Promise.race([
			answer,
			new Promise(resolve => setTimeout(resolve, 100, still)),
		]) === still
	}

	function image(app: INestApplication, path: string, options = CONTAIN): request.Test {
		return request(app.getHttpServer()).get(`/media_stream-image/media/${TENANT}/uploads/${path}/${options}`)
	}

	/** How often the upstream was asked for a path, however it was spelled. */
	function fetches(path: string): number {
		return upstreamRequests.filter(url => uploadSourceId(url) === uploadSourceId(path)).length
	}

	function storedOf(path: string): string[] {
		return [
			...store.objects.keys(),
		].filter(key => key.startsWith(`${TENANT}/${sourceIdPrefix(uploadSourceId(path))}`))
	}

	async function inRedis(path: string): Promise<string[]> {
		return await replicaA.get(RedisCacheService).getClient()!.keys(`image:${TENANT}:${sourceIdPrefix(uploadSourceId(path))}*`)
	}

	beforeAll(async () => {
		const noise = Buffer.alloc(100 * 100 * 3)
		for (let i = 0; i < noise.length; i++) {
			noise[i] = (i * 2654435761) % 256
		}
		const png = await sharp(noise, {
			raw: { width: 100, height: 100, channels: 3 },
		}).png().toBuffer()

		upstreamRequests = []
		upstream = createServer(async (req, res) => {
			upstreamRequests.push(decodeURIComponent(req.url!.split('/uploads/')[1] ?? ''))
			await releaseUpstream
			res.writeHead(200, {
				'Content-Type': 'image/png',
				'Content-Length': png.length,
			})
			res.end(png)
		})
		await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
		const address = upstream.address()
		if (typeof address !== 'object' || !address) {
			throw new Error('The upstream has no port')
		}
		store = new S3Server(BUCKET)

		vi.stubEnv('BACKEND_URL', `http://127.0.0.1:${address.port}`)
		vi.stubEnv('INTERNAL_ADMIN_SECRET', SECRET)
		vi.stubEnv('REDIS_DB', String(REDIS_DB))
		vi.stubEnv('RENDITION_STORE_ENDPOINT', await store.listen())
		vi.stubEnv('RENDITION_STORE_BUCKET', BUCKET)
		vi.stubEnv('RENDITION_STORE_ACCESS_KEY_ID', 'key')
		vi.stubEnv('RENDITION_STORE_SECRET_ACCESS_KEY', 'secret')
		// With it the wait for a replica that never answers: 2 s.
		vi.stubEnv('RENDITION_STORE_WRITE_TIMEOUT_MS', '1000')

		replicaA = await replica()
		await whenHearing(replicaA)
		const subscriberA = await newSubscriber([])
		replicaB = await replica()
		subscriberB = await newSubscriber([subscriberA])
		await whenHearing(replicaB)
	})

	beforeEach(() => {
		test++
		photo = `users/φωτό ${test}.png`
		other = `users/other-${test}.png`
	})

	afterEach(() => {
		vi.restoreAllMocks()
		store.failing = false
		store.refusingDelete = false
		store.holdPuts = null
		store.holdLists = null
		store.held = 0
		releaseUpstream = null
	})

	afterAll(async () => {
		const redis = replicaA.get(RedisCacheService).getClient()
		const left = await redis?.keys(`image:${TENANT}:*`) ?? []
		if (left.length > 0) {
			await redis!.del(...left)
		}
		await replicaA.close()
		await replicaB.close()
		await store.close()
		await new Promise<void>(resolve => upstream.close(() => resolve()))
		vi.unstubAllEnvs()
	})

	it('drops every copy of the file, in both replicas, however its URL was spelled, and no other file\'s', async () => {
		const encoded = encodeURIComponent(photo)
		const doubled = `users//${encodeURIComponent(photo.slice('users/'.length))}`
		for (const app of [replicaA, replicaB]) {
			await image(app, encoded).expect(200)
			await image(app, encoded, COVER).expect(200)
			await image(app, doubled).expect(200)
			await image(app, other).expect(200)
		}
		await vi.waitFor(() => expect(storedOf(photo)).toHaveLength(3))
		expect(await inRedis(photo)).toHaveLength(3)
		const fetchedOther = fetches(other)
		const fetched = fetches(photo)
		store.calls.length = 0

		const { body } = await flushFiles(replicaA, [`uploads/${photo}`]).expect(200)

		expect(body).toEqual({
			flushed: true,
			tenantSchema: TENANT,
			files: 1,
			broadcastReceivers: 2,
			timestamp: expect.any(Number),
		})
		expect(storedOf(photo)).toEqual([])
		expect(await inRedis(photo)).toEqual([])
		// Nothing but the file itself was listed.
		expect(new Set(store.calls.filter(call => call.startsWith('LIST')))).toEqual(new Set([`LIST ${TENANT}/${sourceIdPrefix(uploadSourceId(photo))}`]))

		await image(replicaA, encoded).expect(200)
		expect(fetches(photo)).toBe(fetched + 1)

		// The very first answer after the flush counts: it is what an edge that was
		// just purged would keep. The other rendition, as the request above stored
		// this one again.
		await image(replicaB, encoded, COVER).expect(200)
		expect(fetches(photo)).toBe(fetched + 2)

		await image(replicaA, other).expect(200)
		await image(replicaB, other).expect(200)
		expect(fetches(other)).toBe(fetchedOther)
	})

	it.each([
		[
			'the replica that took the flush',
			() => replicaA,
		],
		[
			'the other replica',
			() => replicaB,
		],
	])('does not keep a rendition %s was making while the file was flushed', async (_name, maker) => {
		let release = (): void => {}
		releaseUpstream = new Promise((resolve) => {
			release = resolve
		})
		const making = image(maker(), encodeURIComponent(photo)).expect(200).then(response => response)
		await vi.waitFor(() => expect(fetches(photo)).toBe(1))

		await flushFiles(replicaA, [`uploads/${photo}`]).expect(200)
		release()
		const { headers } = await making

		// Whoever purges the edge now must not find this late answer back there.
		expect(headers['cache-control']).toBe('no-store')

		expect(storedOf(photo)).toEqual([])
		expect(await inRedis(photo)).toEqual([])
		await image(maker(), encodeURIComponent(photo)).expect(200)
		expect(fetches(photo)).toBe(2)
	})

	it('answers only once a slow replica has dropped its copies', async () => {
		const encoded = encodeURIComponent(photo)
		await image(replicaB, encoded).expect(200)
		const manager = replicaB.get(MultiLayerCacheManager)
		const drop = manager.invalidateSources.bind(manager)
		const [entered, released] = [
			gate(),
			gate(),
		]
		vi.spyOn(manager, 'invalidateSources').mockImplementationOnce(async (...args) => {
			entered.open()
			await released.opened
			return drop(...args)
		})

		const flush = flushFiles(replicaA, [`uploads/${photo}`]).then(({ status }) => status)
		await entered.opened
		expect(await pending(flush)).toBe(true)
		expect(storedOf(photo)).toHaveLength(1)
		released.open()

		expect(await flush).toBe(200)
		await image(replicaB, encoded).expect(200)
		expect(fetches(photo)).toBe(2)
	})

	it('answers 503 when a replica does not say that it dropped them', async () => {
		vi.spyOn(replicaB.get(RedisCacheService), 'publish').mockResolvedValue(0)

		const { body } = await flushFiles(replicaA, [`uploads/${photo}`]).expect(503)

		expect(body).toMatchObject({ code: 'FILE_FLUSH_INCOMPLETE' })
	}, 10_000)

	it('waits for a store write the other replica had begun, and removes what it wrote even if that replica cannot', async () => {
		const landing = gate()
		store.holdPuts = landing.opened
		store.refusingDelete = true
		await image(replicaB, encodeURIComponent(photo)).expect(200)
		await vi.waitFor(() => expect(store.held).toBe(1))

		const flush = flushFiles(replicaA, [`uploads/${photo}`]).then(({ status }) => status)
		expect(await pending(flush)).toBe(true)
		landing.open()

		expect(await flush).toBe(200)
		// It did land: the flush, not the replica that wrote it, took it away.
		expect(store.calls.some(call => call.startsWith(`PUT ${TENANT}/${sourceIdPrefix(uploadSourceId(photo))}`))).toBe(true)
		expect(storedOf(photo)).toEqual([])
		expect(await inRedis(photo)).toEqual([])
	})

	it('answers 503 while a store write that was given up may still land', async () => {
		const landing = gate()
		store.holdPuts = landing.opened
		store.refusingDelete = true
		const gaveUp = vi.spyOn(replicaB.get(MetricsService), 'recordRenditionStoreOperation')
		await image(replicaB, encodeURIComponent(photo)).expect(200)
		await vi.waitFor(() => expect(gaveUp).toHaveBeenCalledWith('put', 'error'), { timeout: 3000 })

		await flushFiles(replicaA, [`uploads/${photo}`]).expect(503)

		landing.open()
		await vi.waitFor(() => expect(storedOf(photo)).toHaveLength(1))
	}, 10_000)

	it('serves no copy from a replica that starts while the file is being flushed', async () => {
		const encoded = encodeURIComponent(photo)
		await image(replicaA, encoded).expect(200)
		await vi.waitFor(() => expect(storedOf(photo)).toHaveLength(1))
		const listing = gate()
		store.holdLists = listing.opened
		const flush = flushFiles(replicaA, [`uploads/${photo}`]).then(({ status }) => status)
		await vi.waitFor(() => expect(store.held).toBe(1))

		const late = await replica()
		try {
			await whenHearing(late)
			// The store still holds the copy.
			expect(storedOf(photo)).toHaveLength(1)
			await image(late, encoded).expect(200)
			expect(fetches(photo)).toBe(2)
			listing.open()
			expect(await flush).toBe(200)
		}
		finally {
			await late.close()
		}
	})

	it('answers the same for a file that has no copies', async () => {
		const { body } = await flushFiles(replicaA, [`uploads/${photo}`, `uploads/${other}`]).expect(200)

		expect(body).toMatchObject({ flushed: true, files: 2 })
	})

	it('answers 503 while the store cannot be cleared, and 200 once it can', async () => {
		await image(replicaA, encodeURIComponent(photo)).expect(200)
		await vi.waitFor(() => expect(storedOf(photo)).toHaveLength(1))
		store.failing = true

		const { body } = await flushFiles(replicaA, [`uploads/${photo}`]).expect(503)

		expect(body).toMatchObject({
			code: 'FILE_FLUSH_INCOMPLETE',
			status: 503,
			correlationId: expect.any(String),
		})
		expect(JSON.stringify(body)).not.toContain('φωτό')

		store.failing = false
		await flushFiles(replicaA, [`uploads/${photo}`]).expect(200)
		expect(storedOf(photo)).toEqual([])
	})

	it('answers 503 while Redis is down: the other replicas cannot be told', async () => {
		const redisPort = process.env.REDIS_PORT
		vi.stubEnv('REDIS_PORT', '1')
		const alone = await replica()
		try {
			const { body } = await flushFiles(alone, [`uploads/${photo}`]).expect(503)

			expect(body).toMatchObject({ code: 'FILE_FLUSH_INCOMPLETE' })
		}
		finally {
			await alone.close()
			vi.stubEnv('REDIS_PORT', redisPort)
		}
	})

	it('takes the most names a request may hold, at the length and in the encoding Django sends them', async () => {
		const names = Array.from({ length: 50 }, (_, index) => `uploads/users/${String(index).padStart(2, '0')}${'φ'.repeat(239)}`)
		expect(names[0]).toHaveLength(255)
		// Python's json.dumps escapes every character outside ASCII to six bytes.
		const escaped = JSON.stringify({ tenantSchema: TENANT, files: names }).replaceAll('φ', '\\u03c6')

		const { body } = await request(replicaA.getHttpServer())
			.post('/admin/cache/flush-files')
			.set('x-internal-secret', SECRET)
			.set('Content-Type', 'application/json')
			.send(escaped)
			.expect(200)

		expect(body).toMatchObject({ files: 50 })
	})

	it('refuses a caller without the secret, and a body that names no upload', async () => {
		const server = replicaA.getHttpServer()
		const route = '/admin/cache/flush-files'
		const files = [`uploads/${photo}`]

		const refused = await request(server).post(route).send({ tenantSchema: TENANT, files })
		const wrongRoot = await flushFiles(replicaA, [photo])
		const flushTenantRefusal = await request(server).post('/admin/cache/flush-tenant').send({ tenantSchema: TENANT })

		expect(refused.status).toBe(flushTenantRefusal.status)
		expect(refused.body.code).toBe(flushTenantRefusal.body.code)
		expect(wrongRoot.status).toBe(400)
		expect(wrongRoot.body).toMatchObject({ code: 'HTTP_400', message: 'files[0] is invalid. Must name a file under uploads/' })
	})

	it('serves no copy from a replica that lost its Redis subscription and missed the flush, then or later', async () => {
		const encoded = encodeURIComponent(photo)
		await image(replicaB, encoded).expect(200)
		await image(replicaB, encoded, COVER).expect(200)
		await vi.waitFor(() => expect(storedOf(photo)).toHaveLength(2))
		const dropsMemory = vi.spyOn(replicaB.get(MultiLayerCacheManager), 'invalidateLayer')
		const refreshesFeed = vi.spyOn(replicaB.get(TenantDomainsService), 'refresh')
		await replicaA.get(RedisCacheService).getClient()!.client('KILL', 'ID', subscriberB)
		await vi.waitFor(() => expect(dropsMemory).toHaveBeenCalledExactlyOnceWith('memory'))

		const { body } = await flushFiles(replicaA, [`uploads/${photo}`]).expect(200)
		expect(body.broadcastReceivers).toBe(1)
		const { headers } = await image(replicaB, encoded).expect(200)
		expect(headers['cache-control']).toBe('no-store')
		expect(fetches(photo)).toBe(3)
		// ioredis reconnects after 2 s.
		await vi.waitFor(() => expect(refreshesFeed).toHaveBeenCalled(), { timeout: 5000 })
		await image(replicaB, encoded, COVER).expect(200)
		expect(fetches(photo)).toBe(4)

		// Back, it is counted, and caches, again.
		const again = await flushFiles(replicaA, [`uploads/${photo}`]).expect(200)
		expect(again.body.broadcastReceivers).toBe(2)
		await image(replicaB, other).expect(200)
		await image(replicaB, other).expect(200)
		expect(fetches(other)).toBe(1)
	}, 15_000)
})
