import { canonicalUploadPath, uploadedSourcePath } from './upload-source.util.js'
import { generateUUIDv5 } from './uuid-v5.util.js'

/** Ends the source part of a resource id; no UUID holds it. */
const SOURCE_SEPARATOR = '_'

/** The identity of an upload, from its path under the tenant's `uploads/`, however that path is spelled. */
export function uploadSourceId(path: string): string {
	return generateUUIDv5(`upload:${canonicalUploadPath(path)}`)
}

/**
 * The identity of the file a rendition is made from, out of the upstream URL.
 * An upload is known by its path and not by the URL, so that a caller who has
 * only the file's name (`TenantFlushService.flushFiles`) finds its renditions.
 */
export function sourceIdOf(resourceTarget: string): string {
	const path = uploadedSourcePath(resourceTarget)
	return path === null
		? generateUUIDv5(resourceTarget)
		: uploadSourceId(path)
}

/** What the id of every rendition of a source starts with. */
export function sourceIdPrefix(sourceId: string): string {
	return `${sourceId}${SOURCE_SEPARATOR}`
}
