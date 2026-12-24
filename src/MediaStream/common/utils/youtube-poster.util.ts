/**
 * The pictures YouTube keeps of a video, best first. `oardefault` has the
 * video's own shape and exists for vertical videos; the others are landscape.
 * Every video has `hqdefault` (480x360); the larger ones it may lack, and
 * YouTube answers 404 for those.
 */
const PORTRAIT_THUMBNAILS = [
	'oardefault',
	'maxresdefault',
	'sddefault',
	'hqdefault',
]
const LANDSCAPE_THUMBNAILS = PORTRAIT_THUMBNAILS.slice(1)

const POSTER_URL_PATTERN = /^(https:\/\/i\.ytimg\.com\/vi\/[\w-]{11}\/)(\w+)\.jpg$/

/** The best picture for a poster of `width` by `height` (0 = unconstrained). */
export function youTubeThumbnail(width: number, height: number): string {
	return width > 0 && height > width
		? PORTRAIT_THUMBNAILS[0]
		: LANDSCAPE_THUMBNAILS[0]
}

/** What to ask for, in order, when `url` answers 404; empty for any other source. */
export function smallerYouTubePosters(url: string): string[] {
	const match = POSTER_URL_PATTERN.exec(url)
	if (!match) {
		return []
	}
	const [, folder, thumbnail] = match
	return PORTRAIT_THUMBNAILS
		.slice(PORTRAIT_THUMBNAILS.indexOf(thumbnail) + 1)
		.map(name => `${folder}${name}.jpg`)
}
