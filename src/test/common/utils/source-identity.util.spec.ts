import { describe, expect, it } from 'vitest'
import { sourceIdOf, sourceIdPrefix, uploadSourceId } from '#microservice/common/utils/source-identity.util'

const UPLOADS = 'http://static-svc/media/acme/uploads/'

describe('sourceIdOf', () => {
	it('keeps the identity of a source stable across refactors (golden UUID)', () => {
		// Any other value makes every stored rendition a miss.
		expect(sourceIdOf(`${UPLOADS}users%2Fa.png`)).toBe('d51baeac-2c9f-5479-81f8-82c310365c51')
	})

	it.each([
		'users/a.png',
		'users/φωτό γάμου (1).png',
		'users/50%.png',
		'users/a%20b.png',
		'users/a?b#c&d+e.png',
		'users/a\'b"c.png',
		'α.png',
	])('knows the upload %s by the name the application gives it', (path) => {
		expect(sourceIdOf(`${UPLOADS}${encodeURIComponent(path)}`)).toBe(uploadSourceId(path))
	})

	// The upstream answers all of these with the same file.
	it.each([
		'users//a.png',
		'/users/a.png',
		'./users/a.png',
		'users/./a.png',
		'//users/.//a.png',
	])('is the same for the spelling %s of one path', (spelling) => {
		expect(sourceIdOf(`${UPLOADS}${encodeURIComponent(spelling)}`)).toBe(uploadSourceId('users/a.png'))
	})

	it('does not depend on the host the upload is fetched from', () => {
		expect(sourceIdOf('https://static.example.com/media/acme/uploads/users%2Fa.png')).toBe(uploadSourceId('users/a.png'))
	})

	it.each([
		['the same name in another folder', 'blog/a.png'],
		['a name in another case', 'users/A.png'],
		['a longer name', 'users/a.png.png'],
		['a name that only looks encoded', 'users%2Fa.png'],
	])('tells %s apart', (_name, path) => {
		expect(uploadSourceId(path)).not.toBe(uploadSourceId('users/a.png'))
	})

	it('tells the images that are no uploads apart by their URL', () => {
		const logo = sourceIdOf('http://static-svc/static/images/logo.png')

		expect(sourceIdOf('http://static-svc/static/images/logo.png')).toBe(logo)
		expect(sourceIdOf('http://static-svc/static/images/icon.png')).not.toBe(logo)
		expect(uploadSourceId('logo.png')).not.toBe(logo)
	})
})

describe('sourceIdPrefix', () => {
	it('ends the source part, so no other source\'s id starts with it', () => {
		expect(sourceIdPrefix('abc')).toBe('abc_')
	})
})
