import { HttpStatus } from '@nestjs/common'
import { MediaStreamError } from '#microservice/common/errors/media-stream.errors'

export default class UnableToFetchResourceException extends MediaStreamError {
	/** `upstreamStatus` is null when no complete answer came: a network fault or a body out of time. */
	constructor(resource: string, readonly upstreamStatus: number | null) {
		super(
			'Requested resource could not be fetched',
			HttpStatus.BAD_GATEWAY,
			'UNABLE_TO_FETCH_RESOURCE',
			{ resource },
		)
	}

	/** The source said it has no such image for us, as opposed to a failure that may pass. */
	get missing(): boolean {
		const status = this.upstreamStatus
		return status !== null
			&& status >= HttpStatus.BAD_REQUEST
			&& status < HttpStatus.INTERNAL_SERVER_ERROR
			&& status !== HttpStatus.REQUEST_TIMEOUT
			&& status !== HttpStatus.TOO_MANY_REQUESTS
	}
}
