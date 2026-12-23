import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PROFILE_PHOTO_LIFETIME_MS } from '#microservice/common/constants/profile-photo.constant'
import { isProfilePhoto, isProfilePhotoPath, profilePhotoTimeLeft } from '#microservice/common/utils/profile-photo.util'
import ResourceMetaData from '#microservice/HTTP/dto/resource-meta-data.dto'

const UPLOADS = 'http://static-svc/media/acme/uploads/'

describe('the lifetime of a copy of a profile photo', () => {
	it('is the time grooveshop-django-api waits for, before it purges the edge', () => {
		// Its _MEDIA_COPY_LIFETIME (src/user/services/photo_removal.py). A longer one
		// here lets a removed photo back into the edge: raise it there first.
		expect(PROFILE_PHOTO_LIFETIME_MS).toBe(300_000)
	})
})

describe('isProfilePhoto', () => {
	// The upstream answers every one of these with a file of the folder. Only the
	// canonical one is served (`RequestValidatorService.validateProfilePhotoAddress`).
	const folders = [
		'users/',
		'/users/',
		'//users/',
		'./users/',
		'/./users/',
		'././/users//',
		'users//',
		'users/./',
		'users/.//./',
	]
	const names = [
		'a.png',
		'a.JPG',
		'sub/a.webp',
		'φωτό γάμου (1).png',
	]

	it.each(folders.flatMap(folder => names.map(name => `${folder}${name}`)))('knows %s', (path) => {
		expect(isProfilePhotoPath(path)).toBe(true)
		expect(isProfilePhoto(`${UPLOADS}${encodeURIComponent(path)}`)).toBe(true)
	})

	it.each([
		'products/a.png',
		'blog/users/a.png',
		'users2/a.png',
		'users.png',
		'Users/a.png',
		'.users/a.png',
		'a.png',
	])('takes %s for any other upload', (path) => {
		expect(isProfilePhotoPath(path)).toBe(false)
		expect(isProfilePhoto(`${UPLOADS}${encodeURIComponent(path)}`)).toBe(false)
	})

	it.each([
		'http://static-svc/static/images/users.png',
		'https://i.ytimg.com/vi/eIiZ-JHL5aw/hqdefault.jpg',
	])('is false for %s, which is no upload', (url) => {
		expect(isProfilePhoto(url)).toBe(false)
	})
})

describe('profilePhotoTimeLeft', () => {
	beforeEach(() => {
		vi.useFakeTimers()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it('counts from when the original was asked for, not from when the copy was made', () => {
		const metadata = new ResourceMetaData({
			originalRequestedAt: Date.now(),
		})
		vi.advanceTimersByTime(PROFILE_PHOTO_LIFETIME_MS - 1)
		metadata.dateCreated = Date.now()

		expect(profilePhotoTimeLeft(metadata)).toBe(1)
		vi.advanceTimersByTime(1)
		expect(profilePhotoTimeLeft(metadata)).toBe(0)
	})

	it('is over for a copy that does not say, from a release that kept photos like any image', () => {
		expect(profilePhotoTimeLeft(new ResourceMetaData({ privateTTL: 1e12 }))).toBe(0)
	})
})
