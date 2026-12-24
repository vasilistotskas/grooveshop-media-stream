import type { MockedObject } from 'vitest'
import type { ImageProcessingContext } from '#microservice/API/types/image-source.types'
import type { OperationContext } from '#microservice/Cache/operations/cache-image-resource.operation'
import type { ProcessedImage } from '#microservice/Cache/operations/image-format-processor.service'
import type { ImageRequestLog } from '#microservice/Correlation/utils/image-request-log.util'
import { Buffer } from 'node:buffer'
import { Test, TestingModule } from '@nestjs/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import CacheImageRequest, { ResizeOptions, SupportedResizeFormats } from '#microservice/API/dto/cache-image-request.dto'
import UnableToFetchResourceException from '#microservice/API/exceptions/unable-to-fetch-resource.exception'
import { ImageStreamService } from '#microservice/API/services/image-stream.service'
import CacheImageResourceOperation from '#microservice/Cache/operations/cache-image-resource.operation'
import { PROFILE_PHOTO_LIFETIME_MS } from '#microservice/common/constants/profile-photo.constant'
import { CircuitBreakerOpenError, DefaultImageFallbackError, ProcessingOverloadedError, ProcessingTimeoutError, SvgSanitizationError, UnsupportedSourceFormatError, UpstreamResourceTooLargeError } from '#microservice/common/errors/media-stream.errors'
import { generateWeakETag } from '#microservice/common/utils/etag.util'
import { RequestDeduplicator } from '#microservice/common/utils/request-deduplication.util'
import { ConfigService } from '#microservice/Config/config.service'
import { requestContextStorage } from '#microservice/Correlation/async-local-storage'
import { CorrelatedLogger } from '#microservice/Correlation/utils/logger.util'
import ResourceMetaData from '#microservice/HTTP/dto/resource-meta-data.dto'
import { MetricsService } from '#microservice/Metrics/services/metrics.service'
import { createConfigServiceMock } from '../../helpers/config-service.mock.js'
import 'reflect-metadata'

/**
 * ImageStreamService orchestration: cached copy → 304 / stream, miss →
 * deduplicated execute → stream, anything failing → default image.
 */

function createMockResponse(): any {
	return {
		status: vi.fn().mockReturnThis(),
		header: vi.fn().mockReturnThis(),
		end: vi.fn().mockReturnThis(),
		send: vi.fn().mockReturnThis(),
	}
}

function createMockRequest(headers: Record<string, string> = {}): any {
	return { headers }
}

function createContext(): ImageProcessingContext {
	return {
		source: {
			name: 'test-source',
			urlPattern: '{baseUrl}/{path}',
			routePattern: 'test/:imagePath+',
			routeParams: ['imagePath'],
		},
		params: { imagePath: 'test/image.jpg', width: '200', height: '200' },
		correlationId: 'test-correlation-id',
	}
}

function createRequest(format: SupportedResizeFormats = SupportedResizeFormats.webp): CacheImageRequest {
	return new CacheImageRequest({
		resourceTarget: 'http://backend/test/image.jpg',
		resizeOptions: new ResizeOptions({ width: 200, height: 200, format }),
	})
}

function createMetadata(overrides: Partial<ResourceMetaData> = {}): ResourceMetaData {
	return new ResourceMetaData({
		size: '1024',
		format: 'webp',
		dateCreated: 1_700_000_000_000,
		publicTTL: 86_400_000,
		privateTTL: 43_200_000,
		...overrides,
	})
}

function createProcessedImage(content: string, overrides: Partial<ResourceMetaData> = {}): ProcessedImage {
	return {
		data: Buffer.from(content),
		metadata: createMetadata(overrides),
	}
}

function createLog(): ImageRequestLog {
	return {
		correlationId: 'test-correlation-id',
		startedAt: 0n,
		path: 'media/acme/uploads/x.png/200/200/contain/entropy/transparent/0/80.webp',
		admissionWaitMs: 0,
	}
}

/** Run `fn` inside a request context carrying `log`, the way ImageRequestLogMiddleware sets it up. */
function withLog<T>(log: ImageRequestLog, fn: () => Promise<T>): Promise<T> {
	return requestContextStorage.run(
		{
			correlationId: log.correlationId,
			timestamp: 0,
			clientIp: '127.0.0.1',
			method: 'GET',
			url: '/',
			startTime: 0n,
			imageRequest: log,
		},
		fn,
	)
}

function headerValue(res: any, name: string): string | undefined {
	const call = res.header.mock.calls.find(([header]: [string]) => header === name)
	return call?.[1]
}

describe('imageStreamService', () => {
	let service: ImageStreamService
	let cacheOp: MockedObject<CacheImageResourceOperation>
	let metricsService: MockedObject<MetricsService>
	let deduplicator: MockedObject<RequestDeduplicator<ProcessedImage>>
	let opCtx: OperationContext

	/** Make checkResourceExists() report a hit, from the memory tier or the rendition store. */
	function primeHit(cached: ProcessedImage, inStore = false): void {
		cacheOp.checkResourceExists.mockImplementation(async (ctx) => {
			ctx.metaData = cached.metadata
			ctx.cached = cached
			ctx.cacheTier = inStore
				? 'store'
				: 'memory'
			return true
		})
	}

	beforeEach(async () => {
		opCtx = {
			request: new CacheImageRequest({ resourceTarget: 'http://backend/test/image.jpg' }),
			id: 'test-resource',
			metaData: null,
			cached: null,
			cacheTier: null,
			flushEpoch: 3,
			tempToken: 'token',
			storeOnly: false,
		}

		cacheOp = {
			setup: vi.fn().mockResolvedValue(opCtx),
			checkResourceExists: vi.fn().mockResolvedValue(false),
			execute: vi.fn().mockResolvedValue(createProcessedImage('processed-image')),
			optimizeAndServeDefaultImage: vi.fn().mockResolvedValue(Buffer.from('default-image-data')),
		} as any

		metricsService = {
			recordError: vi.fn(),
		} as any

		deduplicator = {
			execute: vi.fn().mockImplementation(async (_key: string, fn: () => Promise<ProcessedImage>) => fn()),
		} as any

		const module: TestingModule = await Test.createTestingModule({
			providers: [
				ImageStreamService,
				{ provide: CacheImageResourceOperation, useValue: cacheOp },
				{ provide: MetricsService, useValue: metricsService },
				{ provide: RequestDeduplicator, useValue: deduplicator },
				{
					provide: ConfigService,
					useValue: createConfigServiceMock({ 'cache.image.negativeCacheTtl': 120 }),
				},
			],
		}).compile()

		service = module.get<ImageStreamService>(ImageStreamService)
	})

	describe('cache hit', () => {
		it('streams the layered payload kept on the context — no re-fetch, no deduplication, no processing', async () => {
			const res = createMockResponse()
			const cached = createProcessedImage('image-data')
			primeHit(cached)

			await service.processAndStream(createContext(), createRequest(), res)

			expect(opCtx.cached).toBe(cached)
			expect(res.end).toHaveBeenCalledWith(cached.data)
			expect(deduplicator.execute).not.toHaveBeenCalled()
			expect(cacheOp.execute).not.toHaveBeenCalled()
			expect(cacheOp.optimizeAndServeDefaultImage).not.toHaveBeenCalled()
		})

		it('writes the caching and validation headers from the metadata, without Vary or a correlation header', async () => {
			const res = createMockResponse()
			const cached = createProcessedImage('image-data', { format: 'avif', size: '1024', publicTTL: 86_400_000 })
			primeHit(cached)

			await service.processAndStream(createContext(), createRequest(), res)

			expect(headerValue(res, 'Content-Type')).toBe('image/avif')
			expect(headerValue(res, 'Content-Length')).toBe(String(cached.data.length))
			expect(headerValue(res, 'ETag')).toBe(generateWeakETag('1024', cached.metadata.dateCreated, 'avif'))
			expect(headerValue(res, 'Cache-Control')).toBe('max-age=86400, s-maxage=86400, public, immutable, stale-while-revalidate=604800, stale-if-error=2592000')
			expect(headerValue(res, 'Last-Modified')).toBe(new Date(cached.metadata.dateCreated).toUTCString())
			expect(headerValue(res, 'Expires')).toMatch(/GMT$/)
			expect(headerValue(res, 'X-Content-Type-Options')).toBe('nosniff')
			expect(headerValue(res, 'Vary')).toBeUndefined()
			expect(headerValue(res, 'X-Correlation-ID')).toBeUndefined()
		})

		it('streams a hit from the rendition store', async () => {
			const res = createMockResponse()
			const cached = createProcessedImage('stored-data')
			primeHit(cached, true)

			await service.processAndStream(createContext(), createRequest(), res)

			expect(res.end).toHaveBeenCalledWith(cached.data)
			expect(cacheOp.execute).not.toHaveBeenCalled()
		})

		it('processes the request when the existence check found a copy but no payload', async () => {
			const res = createMockResponse()
			cacheOp.checkResourceExists.mockResolvedValue(true)
			const processed = createProcessedImage('reprocessed')
			cacheOp.execute.mockResolvedValue(processed)

			await service.processAndStream(createContext(), createRequest(), res)

			expect(deduplicator.execute).toHaveBeenCalledWith(`${opCtx.flushEpoch}:${opCtx.id}`, expect.any(Function))
			expect(res.end).toHaveBeenCalledWith(processed.data)
			expect(cacheOp.optimizeAndServeDefaultImage).not.toHaveBeenCalled()
		})
	})

	describe('conditional requests', () => {
		it('answers a matching If-None-Match with 304 and never loads the payload', async () => {
			const res = createMockResponse()
			const cached = createProcessedImage('image-data')
			primeHit(cached)
			const etag = generateWeakETag(cached.metadata.size, cached.metadata.dateCreated, cached.metadata.format)

			await service.processAndStream(createContext(), createRequest(), res, createMockRequest({ 'if-none-match': etag }))

			expect(res.status).toHaveBeenCalledWith(304)
			expect(headerValue(res, 'ETag')).toBe(etag)
			expect(headerValue(res, 'Cache-Control')).toContain('max-age=86400')
			expect(res.end).toHaveBeenCalledWith()
			expect(cacheOp.execute).not.toHaveBeenCalled()
		})

		it('answers an If-Modified-Since at or after the creation time with 304', async () => {
			const res = createMockResponse()
			const cached = createProcessedImage('image-data')
			primeHit(cached)

			await service.processAndStream(createContext(), createRequest(), res, createMockRequest({
				'if-modified-since': new Date(cached.metadata.dateCreated + 60_000).toUTCString(),
			}))

			expect(res.status).toHaveBeenCalledWith(304)
		})

		it('streams the full response when the validators do not match', async () => {
			const res = createMockResponse()
			const cached = createProcessedImage('image-data')
			primeHit(cached)

			await service.processAndStream(createContext(), createRequest(), res, createMockRequest({ 'if-none-match': 'W/"stale"' }))

			expect(res.status).not.toHaveBeenCalledWith(304)
			expect(res.end).toHaveBeenCalledWith(cached.data)
		})
	})

	describe('cache miss', () => {
		it('deduplicates on the resource identity and streams the execute result directly', async () => {
			const res = createMockResponse()
			const processed = createProcessedImage('processed-image', { format: 'png', size: '15' })
			cacheOp.execute.mockResolvedValue(processed)

			await service.processAndStream(createContext(), createRequest(), res)

			expect(deduplicator.execute).toHaveBeenCalledWith(`${opCtx.flushEpoch}:${opCtx.id}`, expect.any(Function))
			expect(cacheOp.execute).toHaveBeenCalledWith(opCtx)
			expect(res.end).toHaveBeenCalledWith(processed.data)
			expect(headerValue(res, 'Content-Type')).toBe('image/png')
			expect(headerValue(res, 'Content-Length')).toBe(String(processed.data.length))
		})

		it('lets every waiter stream the shared result of one execute', async () => {
			const processed = createProcessedImage('shared')
			cacheOp.execute.mockResolvedValue(processed)
			deduplicator.execute.mockResolvedValue(processed)
			const first = createMockResponse()
			const second = createMockResponse()

			await Promise.all([
				service.processAndStream(createContext(), createRequest(), first),
				service.processAndStream(createContext(), createRequest(), second),
			])

			expect(first.end).toHaveBeenCalledWith(processed.data)
			expect(second.end).toHaveBeenCalledWith(processed.data)
		})

		describe('with the real deduplicator', () => {
			let real: RequestDeduplicator<ProcessedImage>
			let isolated: ImageStreamService
			let release: () => void

			beforeEach(async () => {
				real = new RequestDeduplicator<ProcessedImage>()
				const module = await Test.createTestingModule({
					providers: [
						ImageStreamService,
						{ provide: CacheImageResourceOperation, useValue: cacheOp },
						{ provide: MetricsService, useValue: metricsService },
						{ provide: RequestDeduplicator, useValue: real },
						{
							provide: ConfigService,
							useValue: createConfigServiceMock(),
						},
					],
				}).compile()
				isolated = module.get(ImageStreamService)
				// The first execute hangs until released; any later one answers at once.
				cacheOp.execute
					.mockImplementationOnce(() => new Promise((resolve) => {
						release = () => resolve(createProcessedImage('before'))
					}))
					.mockResolvedValue(createProcessedImage('after'))
			})

			afterEach(() => {
				real.onModuleDestroy()
			})

			it('never lets a request from after a flush join work that began before it', async () => {
				cacheOp.setup
					.mockResolvedValueOnce({ ...opCtx, flushEpoch: 0 })
					.mockResolvedValueOnce({ ...opCtx, flushEpoch: 1 })
				const before = createMockResponse()
				const after = createMockResponse()

				const first = isolated.processAndStream(createContext(), createRequest(), before)
				await vi.waitFor(() => expect(cacheOp.execute).toHaveBeenCalledTimes(1))
				const second = isolated.processAndStream(createContext(), createRequest(), after)
				await vi.waitFor(() => expect(cacheOp.execute).toHaveBeenCalledTimes(2))
				release()
				await Promise.all([first, second])

				expect(before.end).toHaveBeenCalledWith(Buffer.from('before'))
				expect(after.end).toHaveBeenCalledWith(Buffer.from('after'))
			})

			it('still shares in-flight work between requests of the same epoch', async () => {
				const one = createMockResponse()
				const two = createMockResponse()

				const first = isolated.processAndStream(createContext(), createRequest(), one)
				await vi.waitFor(() => expect(cacheOp.execute).toHaveBeenCalledTimes(1))
				const second = isolated.processAndStream(createContext(), createRequest(), two)
				await new Promise(resolve => setImmediate(resolve))
				release()
				await Promise.all([first, second])

				expect(cacheOp.execute).toHaveBeenCalledTimes(1)
				expect(one.end).toHaveBeenCalledWith(Buffer.from('before'))
				expect(two.end).toHaveBeenCalledWith(Buffer.from('before'))
			})
		})
	})

	describe('profile photo', () => {
		/** Answer a request for a photo whose original was asked for `age` ms before its copy was ready. */
		function answer(res: any, age: number): Promise<void> {
			cacheOp.execute.mockResolvedValue(createProcessedImage('photo', { originalRequestedAt: Date.now() - age }))
			const request = createRequest()
			request.resourceTarget = 'http://backend/media/acme/uploads/users%2Fa.png'
			return service.processAndStream(createContext(), request, res)
		}

		it('hands out one that was made within its lifetime', async () => {
			const res = createMockResponse()

			await answer(res, PROFILE_PHOTO_LIFETIME_MS - 1000)

			expect(res.end).toHaveBeenCalledWith(Buffer.from('photo'))
		})

		describe('in the caches in front of the service', () => {
			const HOUR = 'max-age=3600, s-maxage=3600, public, immutable'

			function photoRequest(): CacheImageRequest {
				const request = createRequest()
				request.resourceTarget = 'http://backend/media/acme/uploads/users%2Fa.png'
				return request
			}

			it('may be kept for an hour when it was just made', async () => {
				const res = createMockResponse()

				await answer(res, 0)

				expect(headerValue(res, 'Cache-Control')).toBe(HOUR)
				expect(new Date(headerValue(res, 'Expires')!).getTime()).toBeLessThanOrEqual(Date.now() + 3_600_000)
			})

			it('may be kept for an hour when it was cached', async () => {
				const res = createMockResponse()
				primeHit(createProcessedImage('photo', { publicTTL: 31_104_000_000 }))

				await service.processAndStream(createContext(), photoRequest(), res)

				expect(headerValue(res, 'Cache-Control')).toBe(HOUR)
			})

			it('may be kept for an hour more after a 304', async () => {
				const res = createMockResponse()
				const cached = createProcessedImage('photo', { publicTTL: 31_104_000_000 })
				primeHit(cached)

				await service.processAndStream(createContext(), photoRequest(), res, createMockRequest({
					'if-none-match': generateWeakETag(cached.metadata.size, cached.metadata.dateCreated, cached.metadata.format),
				}))

				expect(res.status).toHaveBeenCalledWith(304)
				expect(headerValue(res, 'Cache-Control')).toBe(HOUR)
			})

			it('keeps a public lifetime that is configured shorter', async () => {
				const res = createMockResponse()
				primeHit(createProcessedImage('photo', { publicTTL: 60_000 }))

				await service.processAndStream(createContext(), photoRequest(), res)

				expect(headerValue(res, 'Cache-Control')).toBe('max-age=60, s-maxage=60, public, immutable')
			})
		})

		it('refuses, as a timeout, one that took longer than its lifetime to make', async () => {
			const res = createMockResponse()

			await expect(answer(res, PROFILE_PHOTO_LIFETIME_MS)).rejects.toBeInstanceOf(ProcessingTimeoutError)

			expect(res.end).not.toHaveBeenCalled()
		})
	})

	describe('fallback image', () => {
		it('serves the default image when setup fails and records the error by class', async () => {
			const res = createMockResponse()
			const request = createRequest()
			cacheOp.setup.mockRejectedValue(new Error('Setup failed'))

			await service.processAndStream(createContext(), request, res)

			expect(cacheOp.optimizeAndServeDefaultImage).toHaveBeenCalledWith(request.resizeOptions)
			expect(res.header).toHaveBeenCalledWith('Content-Type', 'image/webp')
			expect(res.send).toHaveBeenCalledWith(Buffer.from('default-image-data'))
			expect(metricsService.recordError).toHaveBeenCalledWith('image_request', 'Error')
		})

		it('serves the default image when processing fails after a miss', async () => {
			const res = createMockResponse()
			cacheOp.execute.mockRejectedValue(new Error('upstream exploded'))

			await service.processAndStream(createContext(), createRequest(), res)

			expect(res.send).toHaveBeenCalledWith(Buffer.from('default-image-data'))
			expect(res.end).not.toHaveBeenCalled()
		})

		it('labels the fallback with the format Sharp actually encodes: avif stays avif, svg becomes png', async () => {
			const avifRes = createMockResponse()
			cacheOp.setup.mockRejectedValue(new Error('boom'))
			await service.processAndStream(createContext(), createRequest(SupportedResizeFormats.avif), avifRes)
			expect(avifRes.header).toHaveBeenCalledWith('Content-Type', 'image/avif')

			const svgRes = createMockResponse()
			await service.processAndStream(createContext(), createRequest(SupportedResizeFormats.svg), svgRes)
			expect(svgRes.header).toHaveBeenCalledWith('Content-Type', 'image/png')
		})

		it('recognises an open circuit breaker by type, not by message', async () => {
			const res = createMockResponse()
			cacheOp.setup.mockRejectedValue(new CircuitBreakerOpenError())

			await service.processAndStream(createContext(), createRequest(), res)

			expect(metricsService.recordError).toHaveBeenCalledWith('image_request', 'circuit_breaker_open')
			expect(res.send).toHaveBeenCalledWith(Buffer.from('default-image-data'))

			metricsService.recordError.mockClear()
			cacheOp.setup.mockRejectedValue(new Error('Circuit breaker is open'))
			await service.processAndStream(createContext(), createRequest(), createMockResponse())
			expect(metricsService.recordError).toHaveBeenCalledWith('image_request', 'Error')
		})

		it('serves the default image for an unfetchable source without an ERROR line (the fetch already logged why)', async () => {
			const error = vi.spyOn(CorrelatedLogger, 'error')
			const res = createMockResponse()
			cacheOp.execute.mockRejectedValue(new UnableToFetchResourceException('http://backend/missing.png', 404))

			await service.processAndStream(createContext(), createRequest(), res)

			expect(res.send).toHaveBeenCalledWith(Buffer.from('default-image-data'))
			expect(error).not.toHaveBeenCalled()
			expect(metricsService.recordError).toHaveBeenCalledWith('image_request', 'UnableToFetchResourceException')
			error.mockRestore()
		})

		const KEPT = 'max-age=120, s-maxage=120, public'
		const unfetchable = (status: number | null) => new UnableToFetchResourceException('http://backend/a.png', status)

		it.each([
			[
				'a source the upstream does not have (404)',
				unfetchable(404),
				KEPT,
			],
			[
				'a source the upstream refuses (403)',
				unfetchable(403),
				KEPT,
			],
			[
				'a source over its size limit',
				new UpstreamResourceTooLargeError('too large'),
				KEPT,
			],
			[
				'a source of no supported format',
				new UnsupportedSourceFormatError('not an image'),
				KEPT,
			],
			[
				'a timeout, a refused connection or a stalled body',
				unfetchable(null),
				'no-store',
			],
			[
				'an upstream 408',
				unfetchable(408),
				'no-store',
			],
			[
				'an upstream 429',
				unfetchable(429),
				'no-store',
			],
			[
				'an upstream 500',
				unfetchable(500),
				'no-store',
			],
			[
				'an upstream 503',
				unfetchable(503),
				'no-store',
			],
			[
				'an open circuit breaker',
				new CircuitBreakerOpenError(),
				'no-store',
			],
			[
				'an SVG the sanitiser gave up on',
				new SvgSanitizationError('worker failed'),
				'no-store',
			],
			[
				'any other failure',
				new Error('boom'),
				'no-store',
			],
		])('says what a cache may keep of the default image after %s', async (_cause, error, expected) => {
			const res = createMockResponse()
			cacheOp.execute.mockRejectedValue(error)

			await service.processAndStream(createContext(), createRequest(), res)

			expect(headerValue(res, 'Cache-Control')).toBe(expected)
		})

		it('propagates capacity errors (overloaded, timed out) instead of serving the default image', async () => {
			for (const error of [
				new ProcessingOverloadedError(2),
				new ProcessingTimeoutError(),
			]) {
				const res = createMockResponse()
				cacheOp.execute.mockRejectedValue(error)

				await expect(service.processAndStream(createContext(), createRequest(), res)).rejects.toBe(error)

				expect(cacheOp.optimizeAndServeDefaultImage).not.toHaveBeenCalled()
				expect(res.send).not.toHaveBeenCalled()
				expect(metricsService.recordError).toHaveBeenCalledWith('image_request', error.code)
			}
		})

		it('propagates a capacity error (overload or timeout) raised while producing the fallback itself', async () => {
			for (const error of [
				new ProcessingOverloadedError(2),
				new ProcessingTimeoutError(),
			]) {
				const res = createMockResponse()
				cacheOp.setup.mockRejectedValue(new Error('Setup failed'))
				cacheOp.optimizeAndServeDefaultImage.mockRejectedValue(error)

				await expect(service.processAndStream(createContext(), createRequest(), res)).rejects.toBe(error)

				expect(metricsService.recordError).not.toHaveBeenCalledWith('default_image_fallback', 'fallback_error')
			}
		})

		it('propagates DefaultImageFallbackError when the fallback itself fails', async () => {
			const res = createMockResponse()
			cacheOp.setup.mockRejectedValue(new Error('Setup failed'))
			cacheOp.optimizeAndServeDefaultImage.mockRejectedValue(new Error('Fallback also failed'))

			await expect(service.processAndStream(createContext(), createRequest(), res)).rejects.toBeInstanceOf(DefaultImageFallbackError)

			expect(metricsService.recordError).toHaveBeenCalledWith('default_image_fallback', 'fallback_error')
			expect(res.send).not.toHaveBeenCalled()
		})
	})
	describe('request log record', () => {
		it('records a layered hit: cache tier, outcome and what was sent', async () => {
			const log = createLog()
			const cached = createProcessedImage('image-data', { format: 'avif' })
			primeHit(cached)

			await withLog(log, () => service.processAndStream(createContext(), createRequest(), createMockResponse()))

			expect(log).toMatchObject({
				cache: 'memory',
				outcome: 'ok',
				outputFormat: 'avif',
				outputBytes: cached.data.length,
			})
			expect(log.error).toBeUndefined()
		})

		it('records a hit from the rendition store', async () => {
			const log = createLog()
			primeHit(createProcessedImage('disk-data'), true)

			await withLog(log, () => service.processAndStream(createContext(), createRequest(), createMockResponse()))

			expect(log).toMatchObject({ cache: 'store', outcome: 'ok' })
		})

		it('records a 304 as not_modified from the tier that validated it, with no output', async () => {
			const log = createLog()
			const cached = createProcessedImage('image-data')
			primeHit(cached)
			const etag = generateWeakETag(cached.metadata.size, cached.metadata.dateCreated, cached.metadata.format)

			await withLog(log, () => service.processAndStream(createContext(), createRequest(), createMockResponse(), createMockRequest({ 'if-none-match': etag })))

			expect(log).toMatchObject({ cache: 'memory', outcome: 'not_modified' })
			expect(log.outputBytes).toBeUndefined()
		})

		it('records a miss that led the processing', async () => {
			const log = createLog()
			const processed = createProcessedImage('processed', { format: 'png' })
			cacheOp.execute.mockResolvedValue(processed)

			await withLog(log, () => service.processAndStream(createContext(), createRequest(), createMockResponse()))

			expect(log).toMatchObject({
				cache: 'miss',
				outcome: 'ok',
				outputFormat: 'png',
				outputBytes: processed.data.length,
			})
			expect(log.coalesced).toBeUndefined()
		})

		it('marks a waiter that shared another request\'s processing as coalesced', async () => {
			const log = createLog()
			deduplicator.execute.mockResolvedValue(createProcessedImage('shared'))

			await withLog(log, () => service.processAndStream(createContext(), createRequest(), createMockResponse()))

			expect(log).toMatchObject({ cache: 'miss', coalesced: true, outcome: 'ok' })
		})

		it('records a fallback with the class of the error that caused it', async () => {
			const log = createLog()
			cacheOp.execute.mockRejectedValue(new CircuitBreakerOpenError())

			await withLog(log, () => service.processAndStream(createContext(), createRequest(SupportedResizeFormats.svg), createMockResponse()))

			expect(log).toMatchObject({
				cache: 'miss',
				outcome: 'fallback',
				error: 'CircuitBreakerOpenError',
				outputFormat: 'png',
				outputBytes: Buffer.from('default-image-data').length,
			})
		})

		it.each([
			new UpstreamResourceTooLargeError('too big'),
			new UnsupportedSourceFormatError(),
			new SvgSanitizationError('SVG sanitization unavailable'),
		])('records a refused source ($name) as rejected', async (error) => {
			const log = createLog()
			cacheOp.execute.mockRejectedValue(error)

			await withLog(log, () => service.processAndStream(createContext(), createRequest(), createMockResponse()))

			expect(log).toMatchObject({ outcome: 'rejected', error: error.constructor.name })
			expect(metricsService.recordError).toHaveBeenCalledWith('image_request', error.code)
		})

		it('leaves the outcome of a propagated capacity error to the exception filter', async () => {
			const log = createLog()
			cacheOp.execute.mockRejectedValue(new ProcessingOverloadedError(2))

			await expect(withLog(log, () => service.processAndStream(createContext(), createRequest(), createMockResponse()))).rejects.toBeInstanceOf(ProcessingOverloadedError)

			expect(log.cache).toBe('miss')
			expect(log.outcome).toBeUndefined()
		})
	})
})
