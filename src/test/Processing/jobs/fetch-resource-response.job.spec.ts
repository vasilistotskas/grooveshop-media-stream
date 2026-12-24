import { Test, TestingModule } from '@nestjs/testing'
import { AxiosError, AxiosHeaders } from 'axios'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import CacheImageRequest, { ResizeOptions } from '#microservice/API/dto/cache-image-request.dto'
import { CorrelatedLogger } from '#microservice/Correlation/utils/logger.util'
import { HttpClientService } from '#microservice/HTTP/services/http-client.service'
import FetchResourceResponseJob from '#microservice/Processing/jobs/fetch-resource-response.job'

describe('fetchResourceResponseJob', () => {
	let job: FetchResourceResponseJob
	let httpClientService: { request: ReturnType<typeof vi.fn> }

	beforeEach(async () => {
		httpClientService = {
			request: vi.fn(),
		}

		const module: TestingModule = await Test.createTestingModule({
			providers: [
				FetchResourceResponseJob,
				{
					provide: HttpClientService,
					useValue: httpClientService,
				},
			],
		}).compile()

		job = await module.resolve<FetchResourceResponseJob>(FetchResourceResponseJob)
	})

	describe('handle', () => {
		it('should successfully fetch resource response', async () => {
			const mockResponse = {
				status: 200,
				statusText: 'OK',
				headers: {},
				config: {},
				data: {},
			}

			const request = new CacheImageRequest({
				resourceTarget: 'http://example.com/image.jpg',
				resizeOptions: new ResizeOptions(),
			})

			httpClientService.request.mockResolvedValue(mockResponse)

			const result = await job.handle(request)

			expect(httpClientService.request).toHaveBeenCalledWith({
				url: request.resourceTarget,
				method: 'GET',
				responseType: 'stream',
			})
			expect(result).toEqual(mockResponse)
		})

		it('should handle error and return 404 response', async () => {
			// Errors with a response (HTTP-level 4xx/5xx from upstream) return a shaped
			// 404 object. Errors without a response (network-level, e.g. ECONNREFUSED)
			// throw UnableToFetchResourceException instead.
			const mockConfig = {
				headers: new AxiosHeaders(),
			}
			const mockError = new AxiosError('Not Found', 'ERR_BAD_RESPONSE', mockConfig, null, {
				status: 404,
				statusText: 'Not Found',
				headers: {} as any,
				config: mockConfig as any,
				data: null,
			} as any)

			const request = new CacheImageRequest({
				resourceTarget: 'http://example.com/image.jpg',
				resizeOptions: new ResizeOptions(),
			})

			httpClientService.request.mockRejectedValue(mockError)

			const result = await job.handle(request)

			expect(result).toEqual({
				status: 404,
				statusText: 'Not Found',
				headers: {},
				config: mockConfig,
				data: null,
			})
		})

		it('answers a 404 whose request config cannot be serialised', async () => {
			const warn = vi.spyOn(CorrelatedLogger, 'warn').mockImplementation(() => {})
			const config = {
				headers: new AxiosHeaders(),
				startedAt: 1n,
			}
			httpClientService.request.mockRejectedValue(new AxiosError('Request failed with status code 404', 'ERR_BAD_REQUEST', config as any, null, {
				status: 404,
				statusText: 'Not Found',
				headers: {} as any,
				config: config as any,
				data: null,
			} as any))

			const result = await job.handle(new CacheImageRequest({
				resourceTarget: 'http://example.com/image.jpg',
				resizeOptions: new ResizeOptions(),
			}))

			expect(result.status).toBe(404)
			expect(warn).toHaveBeenCalledWith(
				'Upstream returned 404 for http://example.com/image.jpg (GET, ERR_BAD_REQUEST): Request failed with status code 404',
				'FetchResourceResponseJob',
			)
			warn.mockRestore()
		})

		it.each([
			[404, 'warn'],
			[403, 'warn'],
			[502, 'error'],
		] as const)('logs an upstream %i at %s', async (status, level) => {
			const warn = vi.spyOn(CorrelatedLogger, 'warn').mockImplementation(() => {})
			const error = vi.spyOn(CorrelatedLogger, 'error').mockImplementation(() => {})
			const config = {
				headers: new AxiosHeaders(),
			}
			httpClientService.request.mockRejectedValue(new AxiosError('upstream', 'ERR_BAD_RESPONSE', config, null, {
				status,
				statusText: '',
				headers: {} as any,
				config: config as any,
				data: null,
			} as any))

			await job.handle(new CacheImageRequest({
				resourceTarget: 'http://example.com/image.jpg',
				resizeOptions: new ResizeOptions(),
			}))

			expect(level === 'warn'
				? warn
				: error).toHaveBeenCalledTimes(1)
			expect(level === 'warn'
				? error
				: warn).not.toHaveBeenCalled()
			warn.mockRestore()
			error.mockRestore()
		})
	})
})
