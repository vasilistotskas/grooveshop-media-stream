import type { AddressInfo } from 'node:net'
import { Buffer } from 'node:buffer'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { HttpModule as NestHttpModule } from '@nestjs/axios'
import { Test } from '@nestjs/testing'
import { describe, expect, it, vi } from 'vitest'
import CacheImageRequest, { ResizeOptions } from '#microservice/API/dto/cache-image-request.dto'
import UnableToFetchResourceException from '#microservice/API/exceptions/unable-to-fetch-resource.exception'
import { ResourceFetcher } from '#microservice/Cache/operations/resource-fetcher.service'
import { MultiLayerCacheManager } from '#microservice/Cache/services/multi-layer-cache.manager'
import { RedisCacheService } from '#microservice/Cache/services/redis-cache.service'
import { ConfigService } from '#microservice/Config/config.service'
import { HttpClientService } from '#microservice/HTTP/services/http-client.service'
import FetchResourceResponseJob from '#microservice/Processing/jobs/fetch-resource-response.job'
import { ResourceValidationService } from '#microservice/Validation/services/resource-validation.service'
import { createConfigServiceMock } from '../../helpers/config-service.mock.js'

/** A PNG signature and enough after it for the format to be sniffed. */
const PNG = Buffer.concat([
	Buffer.from([
		0x89,
		0x50,
		0x4E,
		0x47,
		0x0D,
		0x0A,
		0x1A,
		0x0A,
	]),
	Buffer.alloc(2048, 0x42),
])

/** How a source misbehaves after its headers. */
const SOURCES = {
	'goes silent': { headers: {}, first: PNG, drip: false },
	'sends a byte now and then': { headers: {}, first: PNG, drip: true },
	'goes silent inside a compressed body': {
		headers: { 'content-encoding': 'gzip' },
		first: gzipSync(PNG).subarray(0, 20),
		drip: false,
	},
}

describe('resourceFetcher body time limit', () => {
	it.each(Object.entries(SOURCES))('gives up on a source that %s and frees its connection', async (_name, source) => {
		const server = createServer((request, response) => {
			if (request.url === '/whole.png') {
				response.end(PNG)
				return
			}
			response.writeHead(200, source.headers)
			response.write(source.first)
			if (source.drip) {
				const timer = setInterval(() => response.write('x'), 20)
				response.on('close', () => clearInterval(timer))
			}
		})
		await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
		const module = await Test.createTestingModule({
			imports: [NestHttpModule],
			providers: [
				ResourceFetcher,
				FetchResourceResponseJob,
				HttpClientService,
				{
					provide: ConfigService,
					useValue: createConfigServiceMock({
						'http.bodyTimeout': 200,
						'http.connectionPool.maxSockets': 1,
						'http.maxRetries': 0,
						'http.timeout': 1000,
					}),
				},
				{
					provide: RedisCacheService,
					useValue: {
						get: vi.fn(),
						set: vi.fn(),
					},
				},
				{
					provide: MultiLayerCacheManager,
					useValue: {
						get: vi.fn(),
						set: vi.fn(),
					},
				},
				{
					provide: ResourceValidationService,
					useValue: {
						validateFileSize: () => true,
					},
				},
			],
		}).compile()
		const fetcher = module.get(ResourceFetcher)
		const directory = await mkdtemp(join(tmpdir(), 'fetch-timeout-'))
		const fetch = (file: string) => fetcher.fetchToTempFile(
			new CacheImageRequest({
				resourceTarget: `http://127.0.0.1:${(server.address() as AddressInfo).port}/${file}`,
				resizeOptions: new ResizeOptions(),
				tenantSchema: 'acme',
			}),
			'id',
			join(directory, file),
		)

		try {
			await expect(fetch('stalled.png')).rejects.toBeInstanceOf(UnableToFetchResourceException)
			await expect(access(join(directory, 'stalled.png'))).rejects.toThrow('ENOENT')
			// The pool holds one socket: this only goes out if it was given back.
			await expect(fetch('whole.png')).resolves.toEqual({ format: 'png', bytes: PNG.length })
		}
		finally {
			await module.close()
			server.closeAllConnections()
			server.close()
			await rm(directory, { recursive: true, force: true })
		}
	})
})
