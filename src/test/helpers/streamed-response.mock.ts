import type { Readable } from 'node:stream'
import type { StreamedResponse } from '#microservice/HTTP/interfaces/streamed-response.interface'
import { pipeline } from 'node:stream/promises'

/** A 200 whose body is `body`, piped as `HttpClientService` does, without its time limit. */
export function streamedResponse(body: Readable, headers: Record<string, string> = {}): StreamedResponse {
	return {
		status: 200,
		statusText: 'OK',
		headers,
		data: body,
		config: {} as StreamedResponse['config'],
		pipeBody: (through, into) => pipeline(body, through, into),
	}
}
