/** `…/media/{tenantSchema}/uploads/{path}`: the upstream URL of a tenant upload (`IMAGE_SOURCES.UPLOADED_MEDIA`). */
const UPLOADED_SOURCE_RE = /\/media\/[^/]+\/uploads\/(.+)$/

/**
 * The path of an upload under its tenant's `uploads/` (`blog/a.png`), decoded,
 * from the upstream URL the request was built with; null for any other
 * source (the shared static images) or a path that is not valid percent-encoding.
 */
export function uploadedSourcePath(resourceTarget: string): string | null {
	const match = UPLOADED_SOURCE_RE.exec(resourceTarget)
	if (!match) {
		return null
	}
	try {
		return decodeURIComponent(match[1])
	}
	catch {
		return null
	}
}

/**
 * One spelling for every path that names the same upload. The upstream serves
 * `users//a.png`, `./users/a.png` and `users/a.png` as one file, and a visitor
 * may ask for any of them.
 */
export function canonicalUploadPath(path: string): string {
	return path.split('/').filter(segment => segment !== '' && segment !== '.').join('/')
}

/** Where Django keeps a tenant's uploads, inside the tenant's media folder. */
const UPLOADS_FOLDER = 'uploads/'

/**
 * The path under `uploads/` of a file named the way Django stores it
 * (`uploads/users/a.png`); null for a name that is not an upload's.
 */
export function uploadPathOfStorageName(name: string): string | null {
	if (!name.startsWith(UPLOADS_FOLDER)) {
		return null
	}
	const path = canonicalUploadPath(name.slice(UPLOADS_FOLDER.length))
	return path === '' || path.split('/').includes('..')
		? null
		: path
}

/**
 * What kind of image an upload is: the folder the application put it in
 * (`products`, `blog`, `tinymce`), which is what decides the sizes it is shown
 * at. Empty for a file directly under `uploads/`.
 */
export function uploadKind(source: string): string {
	const slash = source.indexOf('/')
	return slash === -1
		? ''
		: source.slice(0, slash)
}
