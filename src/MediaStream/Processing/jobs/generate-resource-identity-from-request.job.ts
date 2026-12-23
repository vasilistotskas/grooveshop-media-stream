import type CacheImageRequest from '#microservice/API/dto/cache-image-request.dto'
import type { ResourceIdentifierKP } from '#microservice/common/constants/key-properties.constant'
import { Injectable } from '@nestjs/common'
import { PROCESSING_VERSION } from '#microservice/common/constants/image-encoding.constant'
import { sourceIdOf, sourceIdPrefix } from '#microservice/common/utils/source-identity.util'
import { generateUUIDv5 } from '#microservice/common/utils/uuid-v5.util'

/**
 * Generates unique resource identifiers from cache image requests.
 * Stateless service - all request data is passed via method parameters.
 *
 * Multi-tenant isolation: the CacheImageRequest carries a `tenantSchema`
 * field which is serialized into the JSON input of the hash. That means
 * two tenants requesting the same source URL (e.g. via the shared
 * `static/images/...` route that has no tenant in the URL) produce
 * different UUIDs and cannot collide in cache or on disk.
 *
 * The id is `{source}_{rendition}`. The source part is the same for every
 * rendition of one file, so the copies of a file share a key prefix in every
 * tier and a flush finds them without reading the others.
 *
 * The rendition part is the cache identity: the `PROCESSING_VERSION` prefix
 * plus the JSON text. Field order and value shapes are pinned by the golden-id
 * spec, and the version re-keys every entry when the produced bytes change.
 */
@Injectable()
export default class GenerateResourceIdentityFromRequestJob {
	async handle(cacheImageRequest: CacheImageRequest): Promise<ResourceIdentifierKP> {
		const rendition = generateUUIDv5(`v${PROCESSING_VERSION}:${JSON.stringify(cacheImageRequest)}`)
		return `${sourceIdPrefix(sourceIdOf(cacheImageRequest.resourceTarget))}${rendition}`
	}
}
