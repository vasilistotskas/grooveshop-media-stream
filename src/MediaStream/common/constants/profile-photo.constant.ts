/** The folder under a tenant's `uploads/` that Django keeps its customers' profile photos in. */
export const PROFILE_PHOTO_FOLDER = 'users'

/**
 * How long after its original was asked for a copy of a profile photo may still
 * be handed out.
 *
 * Django promises that a removed photo disappears. It deletes the original and,
 * once every copy made of it is past this age, purges the edge in front of this
 * service. So the wait there (`grooveshop-django-api`,
 * `src/user/services/photo_removal.py`) is this time and a margin: raise it
 * there first. The two compare clocks of different machines, which have to agree
 * to well within that margin.
 */
export const PROFILE_PHOTO_LIFETIME_MS = 5 * 60 * 1000

/**
 * How long, in seconds, Cloudflare and a browser may keep a profile photo they
 * were given. Django's purge makes a removal quicker than that. A photo in use
 * is encoded again about as often.
 */
export const PROFILE_PHOTO_CACHE_SECONDS = 3600
