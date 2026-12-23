import type { INestApplication } from '@nestjs/common'
import type { Server } from 'node:http'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import * as process from 'node:process'
import { Test } from '@nestjs/testing'
import sharp from 'sharp'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { RedisCacheService } from '#microservice/Cache/services/redis-cache.service'
import { sourceIdPrefix, uploadSourceId } from '#microservice/common/utils/source-identity.util'
import MediaStreamModule from '#microservice/media-stream.module'
import { S3Server } from '../helpers/s3-server.js'

/**
 * A flush of single files, over the real thing: two replicas of the service
 * sharing Redis (required, as for the rest of the suite) and an S3-compatible
 * store, in front of an upstream whose files can be taken away.
 */

const SECRET = 'e2e-internal-secret'
const TENANT = `e2e_flush_${process.pid}`
const BUCKET = 'renditions'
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

	function flushFiles(app: INestApplication, files: string[]): request.Test {
		return request(app.getHttpServer())
			.post('/admin/cache/flush-files')
			.set('x-internal-secret', SECRET)
			.send({ tenantSchema: TENANT, files })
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
		vi.stubEnv('RENDITION_STORE_ENDPOINT', await store.listen())
		vi.stubEnv('RENDITION_STORE_BUCKET', BUCKET)
		vi.stubEnv('RENDITION_STORE_ACCESS_KEY_ID', 'key')
		vi.stubEnv('RENDITION_STORE_SECRET_ACCESS_KEY', 'secret')

		replicaA = await replica()
		replicaB = await replica()
	})

	beforeEach(() => {
		test++
		photo = `users/φωτό ${test}.png`
		other = `users/other-${test}.png`
	})

	afterEach(() => {
		store.failing = false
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
			broadcastReceivers: expect.any(Number),
			timestamp: expect.any(Number),
		})
		expect(body.broadcastReceivers).toBeGreaterThanOrEqual(2)
		expect(storedOf(photo)).toEqual([])
		expect(await inRedis(photo)).toEqual([])
		// Nothing but the file itself was listed.
		expect(new Set(store.calls.filter(call => call.startsWith('LIST')))).toEqual(new Set([`LIST ${TENANT}/${sourceIdPrefix(uploadSourceId(photo))}`]))

		await image(replicaA, encoded).expect(200)
		expect(fetches(photo)).toBe(fetched + 1)

		// What the first request just stored would hide a copy the other replica
		// kept in memory, so the replica is asked for another rendition.
		await vi.waitFor(async () => {
			const before = fetches(photo)
			await image(replicaB, encoded, COVER).expect(200)
			expect(fetches(photo)).toBe(before + 1)
		}, { timeout: 5000 })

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
		const making = image(maker(), encodeURIComponent(photo)).expect(200).then(() => undefined)
		await vi.waitFor(() => expect(fetches(photo)).toBe(1))

		store.calls.length = 0
		await flushFiles(replicaA, [`uploads/${photo}`]).expect(200)
		// Each replica lists the file once: then the other one has cleared too.
		await vi.waitFor(() => expect(store.calls.filter(call => call.startsWith('LIST'))).toHaveLength(2))
		release()
		await making

		expect(storedOf(photo)).toEqual([])
		expect(await inRedis(photo)).toEqual([])
		await image(maker(), encodeURIComponent(photo)).expect(200)
		expect(fetches(photo)).toBe(2)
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
})
