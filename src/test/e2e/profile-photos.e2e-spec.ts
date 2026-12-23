import type { INestApplication } from '@nestjs/common'
import type { Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'
import { connect, createServer as createTcpServer } from 'node:net'
import * as process from 'node:process'
import { Test } from '@nestjs/testing'
import { Redis } from 'ioredis'
import sharp from 'sharp'
import request from 'supertest'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { RedisCacheService } from '#microservice/Cache/services/redis-cache.service'
import MediaStreamModule from '#microservice/media-stream.module'

/**
 * A copy of a profile photo lives five minutes from when its original was asked
 * for; every other image is kept like before. Over the real thing: two replicas
 * that share Redis (required, as for the rest of the suite), reached through a
 * proxy that can be cut, and an S3-compatible store.
 */

const TENANT = `e2e_photos_${process.pid}`
const OPTIONS = '64/64/contain/entropy/transparent/5/80.webp'
const LIFETIME_MS = 5 * 60 * 1000
const PUBLIC = 'max-age=31104000, s-maxage=31104000, public, immutable, stale-while-revalidate=604800, stale-if-error=2592000'

const PHOTO = 'max-age=3600, s-maxage=3600, public, immutable'

function route(path: string): string {
	return `/media_stream-image/media/${TENANT}/uploads/${path}/${OPTIONS}`
}

/** Other spellings of the path `{folder}/{name}`. */
function spellings(folder: string, name: string): string[] {
	return [
		`${folder}//${name}`,
		`/${folder}/${name}`,
		`${folder}/./${name}`,
		`${folder}%2F${name}`,
		`${folder}%252F${name}`,
	]
}

async function listen(server: { listen: (port: number, host: string, done: () => void) => unknown, address: () => unknown }): Promise<number> {
	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
	return (server.address() as AddressInfo).port
}

describe('profile photos and every other image (e2e)', () => {
	const replicas: INestApplication[] = []
	let upstream: Server
	let upstreamRequests: string[]
	/** Holds every upstream answer back until it resolves. */
	let holdUpstream: Promise<void> | null = null
	let store: Server
	const stored = new Map<string, Buffer>()
	const puts: string[] = []
	let redisProxy: ReturnType<typeof createTcpServer>
	const redisSockets = new Set<Socket>()

	function image(replica: INestApplication, path: string): request.Test {
		return request(replica.getHttpServer()).get(route(path))
	}

	function fetches(name: string): number {
		return upstreamRequests.filter(url => url.endsWith(name)).length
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
			upstreamRequests.push(decodeURIComponent(req.url!))
			await holdUpstream
			res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length })
			res.end(png)
		})
		store = createServer((req, res) => {
			const chunks: Buffer[] = []
			req.on('data', (chunk: Buffer) => chunks.push(chunk))
			req.on('end', () => {
				const key = req.url!.split('?')[0]
				if (req.method === 'PUT') {
					puts.push(key)
					stored.set(key, Buffer.concat(chunks))
				}
				const object = stored.get(key)
				res.writeHead(object
					? 200
					: 404)
				res.end(req.method === 'PUT'
					? ''
					: object ?? '<Error><Code>NoSuchKey</Code></Error>')
			})
		})
		const redisHost = process.env.REDIS_HOST ?? 'localhost'
		const redisPort = Number(process.env.REDIS_PORT ?? 6379)
		redisProxy = createTcpServer((client) => {
			const server = connect(redisPort, redisHost)
			for (const [from, to] of [
				[client, server],
				[server, client],
			]) {
				redisSockets.add(from)
				from.on('error', () => to.destroy())
				from.on('close', () => {
					redisSockets.delete(from)
					to.destroy()
				})
				from.pipe(to)
			}
		})

		vi.stubEnv('BACKEND_URL', `http://127.0.0.1:${await listen(upstream)}`)
		vi.stubEnv('REDIS_HOST', '127.0.0.1')
		vi.stubEnv('REDIS_PORT', String(await listen(redisProxy)))
		vi.stubEnv('RENDITION_STORE_ENDPOINT', `http://127.0.0.1:${await listen(store)}`)
		vi.stubEnv('RENDITION_STORE_BUCKET', 'renditions')
		vi.stubEnv('RENDITION_STORE_ACCESS_KEY_ID', 'key')
		vi.stubEnv('RENDITION_STORE_SECRET_ACCESS_KEY', 'secret')

		for (let count = 0; count < 2; count++) {
			const moduleFixture = await Test.createTestingModule({
				imports: [MediaStreamModule],
			}).compile()
			const app = moduleFixture.createNestApplication()
			await app.init()
			replicas.push(app)
		}
	})

	afterEach(() => {
		holdUpstream = null
		vi.useRealTimers()
	})

	afterAll(async () => {
		await Promise.all(replicas.map(app => app.close()))
		for (const server of [upstream, store]) {
			server.closeAllConnections()
			server.close()
		}
		redisProxy.close()
		vi.unstubAllEnvs()

		// The settings the replicas read, without the proxy.
		const redis = new Redis({
			host: process.env.REDIS_HOST ?? 'localhost',
			port: Number(process.env.REDIS_PORT ?? 6379),
			password: process.env.REDIS_PASSWORD || undefined,
			db: Number(process.env.REDIS_DB ?? 0),
		})
		try {
			const kept = await redis.keys(`image:${TENANT}:*`)
			if (kept.length > 0) {
				await redis.del(kept)
			}
		}
		finally {
			await redis.quit()
		}
	})

	describe('profile photo', () => {
		it('is dead in both replicas five minutes after its original was asked for, however it is copied meanwhile', async () => {
			vi.useFakeTimers({
				toFake: ['Date'],
			})
			const [a, b] = replicas
			await image(a, 'users/one.png').expect(200)

			vi.advanceTimersByTime(LIFETIME_MS - 60_000)
			// From Redis, and copied into the memory of the other replica.
			await image(b, 'users/one.png').expect(200)
			expect(fetches('one.png')).toBe(1)

			vi.advanceTimersByTime(60_000)
			await image(b, 'users/one.png').expect(200)
			expect(fetches('one.png')).toBe(2)
		})

		it('may be kept for an hour by the caches in front, whatever answers', async () => {
			const [a, b] = replicas
			const made = await image(a, 'users/kept.png').expect(200)
			const cached = await image(b, 'users/kept.png').expect(200)
			const head = await request(b.getHttpServer()).head(route('users/kept.png')).expect(200)
			const same = await image(b, 'users/kept.png').set('If-None-Match', cached.headers.etag).expect(304)

			expect([made, cached, head, same].map(response => response.headers['cache-control'])).toEqual(Array.from({ length: 4 }).fill(PHOTO))
			expect(fetches('kept.png')).toBe(1)
		})

		it.each(spellings('users', 'address.png'))('has one address: %s is refused', async (spelling) => {
			const response = await image(replicas[0], spelling).expect(400)

			expect(response.body).toMatchObject({ code: 'INVALID_REQUEST' })
			expect(response.headers).not.toHaveProperty('cache-control')
			expect(fetches('address.png')).toBe(0)
		})

		it('is not handed out by a request that took longer than its lifetime to make it', async () => {
			vi.useFakeTimers({
				toFake: ['Date'],
			})
			const { promise, resolve } = Promise.withResolvers<void>()
			holdUpstream = promise
			const answer = image(replicas[0], 'users/slow.png').expect(503).then(response => response)
			await vi.waitFor(() => expect(fetches('slow.png')).toBe(1))

			vi.advanceTimersByTime(LIFETIME_MS)
			resolve()

			expect((await answer).body).toMatchObject({ code: 'PROCESSING_TIMEOUT' })
		})

		it('is never stored', () => {
			expect(puts).toEqual([])
		})
	})

	// The numbers and the key are the ones of the release before profile photos
	// got a life of their own (3.15.7).
	describe('any other image', () => {
		it('keeps its id, its headers and its stored copy', async () => {
			const made = await image(replicas[0], 'products/one.png').expect(200)
			const head = await request(replicas[0].getHttpServer()).head(route('products/one.png')).expect(200)
			const same = await image(replicas[0], 'products/one.png').set('If-None-Match', made.headers.etag).expect(304)
			expect([made, head, same].map(response => response.headers['cache-control'])).toEqual([PUBLIC, PUBLIC, PUBLIC])

			await vi.waitFor(() => expect(puts).toHaveLength(1))
			expect(puts[0]).toMatch(new RegExp(`^/renditions/${TENANT}/[0-9a-f-]{36}$`))
			expect(stored.get(puts[0])!.toString('latin1')).not.toContain('originalRequestedAt')
		})

		it.each(spellings('products', 'spelled.png'))('is answered at %s too', async (spelling) => {
			const response = await image(replicas[0], spelling).expect(200)

			expect(response.headers['cache-control']).toBe(PUBLIC)
		})

		it('outlives five minutes in every tier', async () => {
			vi.useFakeTimers({
				toFake: ['Date'],
			})
			await image(replicas[0], 'products/two.png').expect(200)
			vi.advanceTimersByTime(30 * 24 * 3600 * 1000)

			for (const replica of replicas) {
				await image(replica, 'products/two.png').expect(200)
			}
			expect(fetches('two.png')).toBe(1)
		})

		it('is made once, stored once and public while Redis is cut', async () => {
			const names = Array.from({ length: 10 }, (_, index) => `cut-${index}.png`)
			const before = puts.length
			redisProxy.close()
			redisSockets.forEach(socket => socket.destroy())
			await vi.waitFor(() => {
				for (const replica of replicas) {
					expect(replica.get(RedisCacheService).isConnected).toBe(false)
				}
			})

			for (let round = 0; round < 5; round++) {
				for (const name of names) {
					await image(replicas[0], `products/${name}`).expect(200).expect('Cache-Control', PUBLIC)
				}
			}

			expect(names.map(fetches)).toEqual(names.map(() => 1))
			await vi.waitFor(() => expect(puts).toHaveLength(before + names.length))
		})
	})
})
