import type ResourceMetaData from '#microservice/HTTP/dto/resource-meta-data.dto'
import { PROFILE_PHOTO_FOLDER, PROFILE_PHOTO_LIFETIME_MS } from '#microservice/common/constants/profile-photo.constant'
import { IMAGE } from '#microservice/common/constants/route-prefixes.constant'
import { uploadedSourcePath } from './upload-source.util.js'

/**
 * Whether a path under `uploads/` is in the profile photo folder, however it is
 * spelled: the upstream serves `//users/./a.png` and `users/a.png` as one file.
 */
export function isProfilePhotoPath(path: string): boolean {
	return path.split('/').find(segment => segment !== '' && segment !== '.') === PROFILE_PHOTO_FOLDER
}

/**
 * Whether `requestPath`, a URL path as it was sent, is the address of the
 * profile photo `path`: each segment percent-encoded once, none empty or `.`.
 * It is the path the storefront writes and the one Django purges from the edge
 * (`file_media_purges` in `grooveshop-django-api`'s `src/core/cache/edge.py`).
 */
export function isProfilePhotoAddress(requestPath: string, tenantSchema: string, path: string): boolean {
	const segments = path.split('/')
	return segments.every(segment => segment !== '' && segment !== '.')
		&& requestPath.startsWith(`/${IMAGE}/media/${tenantSchema}/uploads/${segments.map(encodeURIComponent).join('/')}/`)
}

/** Whether an upstream URL is a profile photo's. */
export function isProfilePhoto(resourceTarget: string): boolean {
	const path = uploadedSourcePath(resourceTarget)
	return path !== null && isProfilePhotoPath(path)
}

/**
 * How long a copy of a profile photo may still be handed out, in milliseconds,
 * not positive when it may not. Counted from when its original was asked for,
 * whichever tier the copy went through since; one that does not say when is
 * from a release that kept photos like any image, and is over.
 */
export function profilePhotoTimeLeft({ originalRequestedAt }: ResourceMetaData): number {
	return originalRequestedAt === undefined
		? 0
		: originalRequestedAt + PROFILE_PHOTO_LIFETIME_MS - Date.now()
}
