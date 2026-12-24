import type { AxiosResponse } from 'axios'
import type CacheImageRequest from '#microservice/API/dto/cache-image-request.dto'
import type { StreamedResponse } from '#microservice/HTTP/interfaces/streamed-response.interface'
import { Injectable } from '@nestjs/common'
import { isAxiosError } from 'axios'
import UnableToFetchResourceException from '#microservice/API/exceptions/unable-to-fetch-resource.exception'
import { CorrelatedLogger } from '#microservice/Correlation/utils/logger.util'
import { HttpClientService } from '#microservice/HTTP/services/http-client.service'

/**
 * Fetches resources from remote URLs through HttpClientService (circuit
 * breaker, retry, connection pooling, `http.timeout`).
 * Stateless service - all request data is passed via method parameters.
 */
@Injectable()
export default class FetchResourceResponseJob {
	constructor(private readonly httpClientService: HttpClientService) {}

	/** The answer with its body to read, or the upstream's refusal without one. */
	async handle(request: CacheImageRequest): Promise<StreamedResponse | AxiosResponse<null>> {
		try {
			return await this.httpClientService.stream({
				url: request.resourceTarget,
				method: 'GET',
			})
		}
		catch (error: unknown) {
			if (isAxiosError(error)) {
				// Network-level errors (ECONNREFUSED, ENOTFOUND, timeout) have no
				// `error.response`. Re-throw these as a typed exception so callers
				// see a 502 instead of an opaque 500.
				if (!error.response) {
					CorrelatedLogger.error(`Network error fetching resource: ${error.message}`, error.stack, FetchResourceResponseJob.name)
					throw new UnableToFetchResourceException(request.resourceTarget, null)
				}

				// HTTP error responses (4xx/5xx from upstream): return a shaped object
				// so the caller can apply negative-cache logic based on status.
				// A 4xx is a missing or forbidden image, not a fault of either
				// service: WARN. A 5xx is the backend failing: ERROR.
				// Named fields only: the error also carries the request config, with
				// its headers and both connection pools, and serialising it throws on
				// a BigInt.
				const detail = `Upstream returned ${error.response.status} for ${request.resourceTarget} (GET, ${error.code}): ${error.message}`
				if (error.response.status >= 500) {
					CorrelatedLogger.error(detail, undefined, FetchResourceResponseJob.name)
				}
				else {
					CorrelatedLogger.warn(detail, FetchResourceResponseJob.name)
				}
				return {
					status: error.response.status,
					statusText: error.response.statusText,
					headers: {},
					config: error.config || {} as any,
					data: null,
				}
			}

			CorrelatedLogger.error('Unknown error occurred while fetching resource', undefined, FetchResourceResponseJob.name)
			throw error
		}
	}
}
