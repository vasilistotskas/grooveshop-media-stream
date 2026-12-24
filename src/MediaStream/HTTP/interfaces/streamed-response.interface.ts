import type { AxiosResponse } from 'axios'
import type { Readable } from 'node:stream'

/** An answer whose body is still to be read. */
export interface StreamedResponse extends AxiosResponse<Readable> {
	/**
	 * Pipe the body through `through` into `into` within `http.bodyTimeout`. The circuit
	 * breaker learns the request's outcome from how this ends, and holds a
	 * half-open trial until then: it must be called.
	 * @throws UpstreamBodyError when the upstream breaks it off (UpstreamBodyTimeoutError: not in time)
	 */
	pipeBody: (through: NodeJS.ReadWriteStream, into: NodeJS.WritableStream) => Promise<void>
}
