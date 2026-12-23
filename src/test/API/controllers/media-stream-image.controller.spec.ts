import type { Response } from 'express'
import type { MockedObject } from 'vitest'
import type { ResizeOptions } from '#microservice/API/dto/cache-image-request.dto'
import type { ImageRequestLog } from '#microservice/Correlation/utils/image-request-log.util'
import { BadRequestException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import MediaStreamImageController from '#microservice/API/controllers/media-stream-image.controller'
import { ImageStreamService } from '#microservice/API/services/image-stream.service'
import { RequestValidatorService } from '#microservice/API/services/request-validator.service'
import { UrlBuilderService } from '#microservice/API/services/url-builder.service'
import { RenditionSizeService } from '#microservice/Cache/services/rendition-size.service'
import { TenantSuspendedError } from '#microservice/common/errors/media-stream.errors'
import { ConfigService } from '#microservice/Config/config.service'
import { requestContextStorage } from '#microservice/Correlation/async-local-storage'
import { CorrelationService } from '#microservice/Correlation/services/correlation.service'
import { CorrelatedLogger } from '#microservice/Correlation/utils/logger.util'
import { MetricsService } from '#microservice/Metrics/services/metrics.service'
import { TenantDomainsService } from '#microservice/Validation/services/tenant-domains.service'
import { createConfigServiceMock } from '../../helpers/config-service.mock.js'

vi.mock('#microservice/API/services/image-stream.service')
vi.mock('#microservice/API/services/request-validator.service')
vi.mock('#microservice/API/services/url-builder.service')
vi.mock('#microservice/Correlation/services/correlation.service')
vi.mock('#microservice/Metrics/services/metrics.service')
vi.mock('#microservice/RateLimit/guards/adaptive-rate-limit.guard')
vi.mock('#microservice/Correlation/utils/performance-tracker.util', () => ({
	PerformanceTracker: {
		startPhase: vi.fn(),
		endPhase: vi.fn().mockReturnValue(100),
	},
}))

const AVIF_MAX_QUALITY = 55

describe('mediaStreamImageController', () => {
	let controller: MediaStreamImageController
	let mockImageStreamService: MockedObject<ImageStreamService>
	let mockRequestValidatorService: MockedObject<RequestValidatorService>
	let mockUrlBuilderService: MockedObject<UrlBuilderService>
	let mockCorrelationService: MockedObject<CorrelationService>
	let mockMetricsService: MockedObject<MetricsService>
	let mockTenantDomainsService: MockedObject<TenantDomainsService>
	let mockRenditionSizes: { isKnown: ReturnType<typeof vi.fn>, touch: ReturnType<typeof vi.fn> }
	let mockResponse: MockedObject<Response>

	beforeEach(async () => {
		mockImageStreamService = {
			processAndStream: vi.fn().mockResolvedValue(undefined),
		} as any

		mockRequestValidatorService = {
			validateRequest: vi.fn(),
			validateProfilePhotoAddress: vi.fn(),
			validateUrl: vi.fn(),
		} as any

		mockUrlBuilderService = {
			buildResourceUrl: vi.fn().mockReturnValue('http://localhost:8000/media/uploads/test/image.webp'),
		} as any

		mockCorrelationService = {
			getCorrelationId: vi.fn().mockReturnValue('test-correlation-id'),
		} as any

		mockMetricsService = {
			recordError: vi.fn(),
		} as any

		mockRenditionSizes = {
			isKnown: vi.fn().mockReturnValue(false),
			touch: vi.fn(),
		}
		mockTenantDomainsService = {
			isSuspended: vi.fn().mockReturnValue(false),
		} as any

		mockResponse = {
			header: vi.fn().mockReturnThis(),
			sendFile: vi.fn(),
			pipe: vi.fn(),
			on: vi.fn(),
			once: vi.fn(),
			end: vi.fn(),
			write: vi.fn(),
			destroy: vi.fn(),
			writable: true,
			writableEnded: false,
			writableFinished: false,
		} as any

		const module: TestingModule = await Test.createTestingModule({
			controllers: [MediaStreamImageController],
			providers: [
				{
					provide: ImageStreamService,
					useValue: mockImageStreamService,
				},
				{
					provide: RequestValidatorService,
					useValue: mockRequestValidatorService,
				},
				{
					provide: UrlBuilderService,
					useValue: mockUrlBuilderService,
				},
				{
					provide: CorrelationService,
					useValue: mockCorrelationService,
				},
				{
					provide: MetricsService,
					useValue: mockMetricsService,
				},
				{
					provide: TenantDomainsService,
					useValue: mockTenantDomainsService,
				},
				{
					provide: RenditionSizeService,
					useValue: mockRenditionSizes,
				},
				{
					provide: ConfigService,
					useValue: createConfigServiceMock({ 'processing.avifMaxQuality': AVIF_MAX_QUALITY }),
				},
			],
		}).compile()

		controller = await module.resolve<MediaStreamImageController>(MediaStreamImageController)
	})

	afterEach(() => {
		vi.clearAllMocks()
	})

	describe('suspended stores', () => {
		const TENANT_PATH = '/media_stream-image/media/acme/uploads/test/image.webp/100/100/contain/entropy/transparent/0/80.webp'

		it('refuses a suspended store\'s image before building the source URL or reading any cache', async () => {
			mockTenantDomainsService.isSuspended.mockReturnValue(true)

			await expect(controller.handleImageRequest({ path: TENANT_PATH } as any, mockResponse))
				.rejects
				.toBeInstanceOf(TenantSuspendedError)

			expect(mockTenantDomainsService.isSuspended).toHaveBeenCalledWith('acme')
			expect(mockUrlBuilderService.buildResourceUrl).not.toHaveBeenCalled()
			expect(mockImageStreamService.processAndStream).not.toHaveBeenCalled()
		})

		it('answers the refusal 503', async () => {
			mockTenantDomainsService.isSuspended.mockReturnValue(true)

			const error = await controller.handleImageRequest({ path: TENANT_PATH } as any, mockResponse).catch((caught: unknown) => caught)

			expect((error as TenantSuspendedError).status).toBe(503)
			expect((error as TenantSuspendedError).code).toBe('TENANT_SUSPENDED')
		})

		it('serves an active store', async () => {
			await controller.handleImageRequest({ path: TENANT_PATH } as any, mockResponse)

			expect(mockImageStreamService.processAndStream).toHaveBeenCalled()
		})

		it('never gates the shared static images', async () => {
			mockTenantDomainsService.isSuspended.mockReturnValue(true)

			await controller.handleImageRequest({ path: '/media_stream-image/static/images/default.png/100/100/contain/entropy/transparent/0/80.webp' } as any, mockResponse)

			expect(mockTenantDomainsService.isSuspended).not.toHaveBeenCalled()
			expect(mockImageStreamService.processAndStream).toHaveBeenCalled()
		})
	})

	describe('handleImageRequest', () => {
		it('should handle uploaded media image request', async () => {
			const mockRequest = {
				path: '/media_stream-image/media/acme/uploads/test/image.webp/100/100/contain/entropy/transparent/5/80.webp',
			} as any

			await controller.handleImageRequest(mockRequest, mockResponse)

			expect(mockRequestValidatorService.validateRequest).toHaveBeenCalled()
			expect(mockUrlBuilderService.buildResourceUrl).toHaveBeenCalled()
			expect(mockRequestValidatorService.validateUrl).toHaveBeenCalled()
			expect(mockImageStreamService.processAndStream).toHaveBeenCalled()
		})

		it('should handle static image request', async () => {
			mockUrlBuilderService.buildResourceUrl.mockReturnValue('http://localhost:8000/static/images/image.webp')
			const mockRequest = {
				path: '/media_stream-image/static/images/image.webp/100/100/contain/entropy/transparent/5/80.webp',
			} as any

			await controller.handleImageRequest(mockRequest, mockResponse)

			expect(mockRequestValidatorService.validateRequest).toHaveBeenCalled()
			expect(mockUrlBuilderService.buildResourceUrl).toHaveBeenCalled()
			expect(mockImageStreamService.processAndStream).toHaveBeenCalled()
		})

		it('should throw NotFoundException for invalid path', async () => {
			const mockRequest = {
				path: '/media_stream-image/invalid/path/that/does/not/match',
			} as any

			await expect(controller.handleImageRequest(mockRequest, mockResponse))
				.rejects
				.toThrow(NotFoundException)
		})

		it('should decode URL-encoded parameters', async () => {
			const mockRequest = {
				path: '/media_stream-image/media/acme/uploads/test%20type/image%20name.webp/100/100/contain/entropy/transparent/5/80.webp',
			} as any

			await controller.handleImageRequest(mockRequest, mockResponse)

			expect(mockRequestValidatorService.validateRequest).toHaveBeenCalledWith(
				expect.objectContaining({
					params: expect.objectContaining({
						imagePath: 'test type/image name.webp',
					}),
				}),
			)
		})

		// Loop-decode legitimate TinyMCE-style double-encoded URLs.
		// Site owner reported on 2026-05-16 that blog cover images were
		// returning ``Double-encoded URL detected`` rejections at high
		// volume; the source is TinyMCE serialising image URLs with
		// percent-encoded slashes (``%2F``) on top of percent-encoded
		// UTF-8 (``%25CF%2584``). Path-traversal defence has moved to
		// ``SecurityCheckerService.containsPathTraversal`` (which
		// multi-decodes and tests every traversal pattern against each
		// decoded variant), so the controller can safely canonicalise
		// the path by looping ``decodeURIComponent`` until stable.
		it('should loop-decode TinyMCE-style double-encoded image paths', async () => {
			// %252F is a double-encoded slash. Loop-decode: pass 1 →
			// "test%2Fpath", pass 2 → "test/path", stable. The regex
			// then matches imagePath="test/path/image.webp" via the
			// :imagePath+ wildcard.
			const mockRequest = {
				path: '/media_stream-image/media/acme/uploads/test%252Fpath/image.webp/100/100/contain/entropy/transparent/5/80.webp',
			} as any

			await controller.handleImageRequest(mockRequest, mockResponse)

			expect(mockRequestValidatorService.validateRequest).toHaveBeenCalledWith(
				expect.objectContaining({
					params: expect.objectContaining({
						imagePath: 'test/path/image.webp',
					}),
				}),
			)
		})

		it('should loop-decode quadruple-encoded Greek bytes (real prod case)', async () => {
			// %25CF%2584 is a double-encoded Greek τ; %2525CF%252584 is
			// quadruple-encoded. Loop terminates within 3 passes for
			// any reasonable input. After the loop the path is the
			// canonical UTF-8 string.
			const mockRequest = {
				path: '/media_stream-image/media/acme/uploads/blog/%2525CF%252584_cover.png/100/100/cover/entropy/transparent/5/80.webp',
			} as any

			await controller.handleImageRequest(mockRequest, mockResponse)

			expect(mockRequestValidatorService.validateRequest).toHaveBeenCalledWith(
				expect.objectContaining({
					params: expect.objectContaining({
						imagePath: 'blog/τ_cover.png',
					}),
				}),
			)
		})

		it('should 404 a deeply double-encoded path traversal attempt', async () => {
			// %25252e%25252e%2525252f loop-decodes to "../". The
			// resulting path does not start with ``media/uploads/`` /
			// ``static/images/`` so no IMAGE_SOURCES regex matches and
			// the request returns 404 — safe outcome. If a traversal
			// attempt happened to match the regex, the param-level
			// SecurityCheckerService would catch it.
			const mockRequest = {
				path: '/media_stream-image/%25252e%25252e%2525252f/image.webp/100/100/contain/entropy/transparent/5/80.webp',
			} as any

			await expect(controller.handleImageRequest(mockRequest, mockResponse))
				.rejects
				.toThrow(NotFoundException)
		})

		it('should reject malformed percent-encoding with 400', async () => {
			// ``%ZZ`` is not valid percent-encoding — decodeURIComponent
			// throws, and we surface it as a 400.
			const mockRequest = {
				path: '/media_stream-image/media/acme/uploads/test%ZZpath/image.webp/100/100/contain/entropy/transparent/5/80.webp',
			} as any

			await expect(controller.handleImageRequest(mockRequest, mockResponse))
				.rejects
				.toThrow('Invalid URL encoding in image path')
		})

		it('should decode URL-encoded Unicode characters (Greek)', async () => {
			// Test with Greek characters as sent by Facebook/Twitter crawlers
			// URL: /media/uploads/blog/πωσ_cover.png/1200/630/cover/entropy/transparent/5/80.png
			// Encoded: /media/uploads/blog/%CF%80%CF%89%CF%83_cover.png/1200/630/cover/entropy/transparent/5/80.png
			const mockRequest = {
				path: '/media_stream-image/media/acme/uploads/blog/%CF%80%CF%89%CF%83_cover.png/1200/630/cover/entropy/transparent/5/80.png',
			} as any

			await controller.handleImageRequest(mockRequest, mockResponse)

			expect(mockRequestValidatorService.validateRequest).toHaveBeenCalledWith(
				expect.objectContaining({
					params: expect.objectContaining({
						imagePath: 'blog/πωσ_cover.png', // Should be decoded to Greek characters
					}),
				}),
			)
		})

		it('should handle validation errors', async () => {
			mockRequestValidatorService.validateRequest.mockImplementation(() => {
				throw new Error('Invalid parameters')
			})
			const mockRequest = {
				path: '/media_stream-image/media/acme/uploads/test/image.webp/100/100/contain/entropy/transparent/5/80.webp',
			} as any

			await expect(controller.handleImageRequest(mockRequest, mockResponse))
				.rejects
				.toThrow('Invalid parameters')

			expect(mockMetricsService.recordError).toHaveBeenCalled()
		})

		it('should handle URL building errors', async () => {
			mockUrlBuilderService.buildResourceUrl.mockImplementation(() => {
				throw new Error('URL building failed')
			})
			const mockRequest = {
				path: '/media_stream-image/media/acme/uploads/test/image.webp/100/100/contain/entropy/transparent/5/80.webp',
			} as any

			await expect(controller.handleImageRequest(mockRequest, mockResponse))
				.rejects
				.toThrow('URL building failed')

			expect(mockMetricsService.recordError).toHaveBeenCalled()
		})

		it('caches shared static images under the public tenant', async () => {
			const mockRequest = {
				path: '/media_stream-image/static/images/logo.png/200/200/contain/center/white/5/90.png',
			} as any

			await controller.handleImageRequest(mockRequest, mockResponse)

			expect(mockImageStreamService.processAndStream).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ tenantSchema: 'public' }),
				mockResponse,
				mockRequest,
			)
		})

		it('passes literal "null" segments through verbatim (no sentinel coercion)', async () => {
			// The "null"→null sentinel is removed end-to-end: no client
			// emits it and no stored content carries such URLs. The
			// validator receives the raw string and rejects it as a
			// non-numeric width/height (400) — never a silent default.
			const mockRequest = {
				path: '/media_stream-image/media/acme/uploads/test/image.webp/null/null/contain/entropy/transparent/5/80.webp',
			} as any

			await controller.handleImageRequest(mockRequest, mockResponse)

			expect(mockRequestValidatorService.validateRequest).toHaveBeenCalledWith(
				expect.objectContaining({
					params: expect.objectContaining({
						width: 'null',
						height: 'null',
					}),
				}),
			)
		})
	})

	describe('avif quality ceiling', () => {
		async function requestedQuality(path: string): Promise<number> {
			await controller.handleImageRequest({ path } as any, mockResponse)
			return mockImageStreamService.processAndStream.mock.calls[0][1].resizeOptions.quality
		}

		it('clamps an AVIF request above the ceiling before the request is hashed', async () => {
			expect(await requestedQuality('/media_stream-image/media/acme/uploads/a.jpg/768/576/cover/attention/transparent/0/80.avif')).toBe(AVIF_MAX_QUALITY)
		})

		it('keeps an AVIF request below the ceiling as asked', async () => {
			expect(await requestedQuality('/media_stream-image/media/acme/uploads/a.jpg/768/576/cover/attention/transparent/0/40.avif')).toBe(40)
		})

		it('leaves other formats at the requested quality', async () => {
			expect(await requestedQuality('/media_stream-image/media/acme/uploads/a.jpg/768/576/cover/attention/transparent/0/80.webp')).toBe(80)
		})
	})

	describe('rendition presets', () => {
		async function requestedOptions(path: string): Promise<ResizeOptions> {
			await controller.handleImageRequest({ path } as any, mockResponse)
			return mockImageStreamService.processAndStream.mock.calls[0][1].resizeOptions
		}

		it('hashes an unknown size as the preset it snaps to, so neighbouring sizes share one entry', async () => {
			const options = await requestedOptions('/media_stream-image/media/acme/uploads/a.jpg/704/820/cover/attention/transparent/0/80.avif')
			expect(options).toMatchObject({ width: 752, height: 876 })
			expect(mockRenditionSizes.touch).toHaveBeenCalledWith('704x820')
		})

		it('answers a size the service has learned exactly', async () => {
			mockRenditionSizes.isKnown.mockImplementation((key: string) => key === '704x820')

			const options = await requestedOptions('/media_stream-image/media/acme/uploads/a.jpg/704/820/cover/attention/transparent/0/80.avif')

			expect(options).toMatchObject({ width: 704, height: 820 })
			expect(mockRenditionSizes.isKnown).toHaveBeenCalledWith('704x820')
		})

		it('sends the same options for two requests that snap to one preset', async () => {
			const first = await requestedOptions('/media_stream-image/media/acme/uploads/a.jpg/672/0/inside/entropy/transparent/0/80.avif')
			mockImageStreamService.processAndStream.mockClear()
			const second = await requestedOptions('/media_stream-image/media/acme/uploads/a.jpg/650/0/inside/center/transparent/0/100.avif')
			expect(second).toEqual(first)
		})

		it('bounds the original size at the widest preset', async () => {
			const options = await requestedOptions('/media_stream-image/media/acme/uploads/a.png/0/0/inside/center/transparent/0/90.png')
			expect(options).toMatchObject({ width: 2048, height: 0, quality: 90 })
		})
	})

	describe('youTube posters', () => {
		const POSTER_PATH = '/media_stream-image/youtube/eIiZ-JHL5aw/480/360/cover/centre/transparent/0/80.webp'

		it('matches the video id, under the public namespace', async () => {
			await controller.handleImageRequest({ path: POSTER_PATH } as any, mockResponse)

			expect(mockRequestValidatorService.validateRequest).toHaveBeenCalledWith(
				expect.objectContaining({
					source: expect.objectContaining({ name: 'youtube_poster' }),
					params: expect.objectContaining({ videoId: 'eIiZ-JHL5aw', width: '480', format: 'webp' }),
				}),
			)
		})

		it('does not match a path with another segment before the sizes', async () => {
			await expect(controller.handleImageRequest({
				path: '/media_stream-image/youtube/eIiZ-JHL5aw/extra/480/360/cover/centre/transparent/0/80.webp',
			} as any, mockResponse)).rejects.toThrow(NotFoundException)
		})
	})

	describe('uploaded media route requires a tenant segment', () => {
		it('keeps a literal "null" tenant segment as a string (no public fallback)', async () => {
			// `media/null/uploads/…` used to coerce tenantSchema to null via
			// the legacy "null" sentinel (meant for OPTIONAL RESIZE params
			// only), and the controller then fell back to the PUBLIC cache
			// namespace — an unvalidated tenant bypass. The segment must
			// stay the literal string and flow through validation like any
			// other unknown schema.
			const mockRequest = {
				path: '/media_stream-image/media/null/uploads/banner.jpg/800/600/cover/entropy/transparent/5/80.webp',
			} as any

			await controller.handleImageRequest(mockRequest, mockResponse)

			expect(mockRequestValidatorService.validateRequest).toHaveBeenCalledWith(
				expect.objectContaining({
					params: expect.objectContaining({ tenantSchema: 'null' }),
				}),
			)
		})

		it('should match UPLOADED_MEDIA for multi-tenant URLs, capturing tenantSchema', async () => {
			const mockRequest = {
				path: '/media_stream-image/media/acme/uploads/banner.jpg/800/600/cover/entropy/transparent/5/80.webp',
			} as any

			await controller.handleImageRequest(mockRequest, mockResponse)

			// The UPLOADED_MEDIA source must be selected — its routeParams include 'tenantSchema'
			expect(mockRequestValidatorService.validateRequest).toHaveBeenCalledWith(
				expect.objectContaining({
					source: expect.objectContaining({ name: 'uploaded_media' }),
					params: expect.objectContaining({ tenantSchema: 'acme' }),
				}),
			)
		})

		it('should 404 the pre-multi-tenant URL shape (no tenant segment)', async () => {
			// The legacy `media/uploads/...` route (UPLOADED_MEDIA_LEGACY) was
			// removed once every URL emitted by Django carried a tenant
			// segment. There is no special-casing — this shape simply fails
			// to match any IMAGE_SOURCES pattern and 404s naturally.
			const mockRequest = {
				path: '/media_stream-image/media/uploads/banner.jpg/800/600/cover/entropy/transparent/5/80.webp',
			} as any

			await expect(controller.handleImageRequest(mockRequest, mockResponse))
				.rejects
				.toThrow(NotFoundException)
		})
	})

	// The exception filter writes the one line for a thrown error; the controller adds none.
	describe('log levels', () => {
		const PATH = '/media_stream-image/media/acme/uploads/test/image.webp/100/100/contain/entropy/transparent/5/80.webp'

		it.each([
			[
				'a validation 400',
				new BadRequestException('Invalid width'),
			],
			[
				'a rate-limit 429',
				new HttpException('Rate limit exceeded', HttpStatus.TOO_MANY_REQUESTS),
			],
			[
				'an unexpected 500',
				new Error('boom'),
			],
		])('writes no line of its own for %s, and still counts it', async (_label, thrown) => {
			const error = vi.spyOn(CorrelatedLogger, 'error')
			const warn = vi.spyOn(CorrelatedLogger, 'warn')
			mockRequestValidatorService.validateRequest.mockImplementation(() => {
				throw thrown
			})

			await expect(controller.handleImageRequest({ path: PATH } as any, mockResponse)).rejects.toBe(thrown)

			expect(error).not.toHaveBeenCalled()
			expect(warn).not.toHaveBeenCalled()
			expect(mockMetricsService.recordError).toHaveBeenCalledWith('uploaded_media_request', thrown.constructor.name)
		})

		it('writes no line of its own for an unmatched path', async () => {
			const warn = vi.spyOn(CorrelatedLogger, 'warn')

			await expect(controller.handleImageRequest({ path: '/media_stream-image/nowhere' } as any, mockResponse)).rejects.toBeInstanceOf(NotFoundException)
			expect(warn).not.toHaveBeenCalled()
		})
	})

	describe('request log record', () => {
		function inRequest(log: ImageRequestLog, fn: () => Promise<void>): Promise<void> {
			return requestContextStorage.run({
				correlationId: 'c',
				timestamp: 0,
				clientIp: '127.0.0.1',
				method: 'GET',
				url: '/',
				startTime: 0n,
				imageRequest: log,
			}, fn)
		}

		function newLog(): ImageRequestLog {
			return {
				correlationId: 'c',
				startedAt: 0n,
				path: 'raw',
				admissionWaitMs: 0,
			}
		}

		it('describes the matched route: source, schema, decoded path and resize options', async () => {
			const log = newLog()
			const path = '/media_stream-image/media/acme/uploads/%CE%B1.png/640/480/cover/centre/transparent/0/80.avif'

			await inRequest(log, () => controller.handleImageRequest({ path } as any, mockResponse))

			expect(log).toMatchObject({
				source: 'UPLOADED_MEDIA',
				schema: 'acme',
				path: 'media/acme/uploads/α.png/640/480/cover/centre/transparent/0/80.avif',
				width: 640,
				height: 480,
				fit: 'cover',
				position: 'centre',
				format: 'avif',
				quality: 80,
			})
		})

		it('describes a request that fails validation, leaving out a number that does not parse', async () => {
			mockRequestValidatorService.validateRequest.mockImplementation(() => {
				throw new Error('Invalid parameters')
			})
			const log = newLog()
			const path = '/media_stream-image/static/images/logo.png/wide/100/contain/entropy/transparent/5/80.webp'

			await expect(inRequest(log, () => controller.handleImageRequest({ path } as any, mockResponse))).rejects.toThrow('Invalid parameters')

			expect(log).toMatchObject({
				source: 'STATIC_IMAGES',
				schema: 'public',
				height: 100,
				format: 'webp',
			})
			expect(log.width).toBeUndefined()
		})
	})
})
