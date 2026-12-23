import { beforeEach, describe, expect, it } from 'vitest'
import { TenantCacheEpochs } from '#microservice/Cache/services/tenant-cache-epochs.service'

const PHOTO = 'photo-source'
const OTHER = 'other-source'

describe('tenantCacheEpochs', () => {
	let epochs: TenantCacheEpochs

	beforeEach(() => {
		epochs = new TenantCacheEpochs()
	})

	it('starts every source of every tenant at epoch 0', () => {
		expect(epochs.current('acme', PHOTO)).toBe(0)
	})

	it('advances every source of one tenant without touching another tenant', () => {
		epochs.advanceTenant('acme')
		epochs.advanceTenant('acme')

		expect(epochs.current('acme', PHOTO)).toBe(2)
		expect(epochs.current('acme', OTHER)).toBe(2)
		expect(epochs.current('other', PHOTO)).toBe(0)
	})

	it('advances one source without touching the tenant\'s others, or the same source of another tenant', () => {
		epochs.advanceSource('acme', PHOTO)

		expect(epochs.current('acme', PHOTO)).toBe(1)
		expect(epochs.current('acme', OTHER)).toBe(0)
		expect(epochs.current('other', PHOTO)).toBe(0)
	})

	it.each([
		[
			'the tenant',
			(counters: TenantCacheEpochs) => counters.advanceTenant('acme'),
		],
		[
			'the source',
			(counters: TenantCacheEpochs) => counters.advanceSource('acme', PHOTO),
		],
	])('reports a flush of %s only to a reader that started before it', (_name, flush) => {
		// Both counters have moved before: neither flush may hide behind the other.
		epochs.advanceTenant('acme')
		epochs.advanceSource('acme', PHOTO)
		const before = epochs.current('acme', PHOTO)
		flush(epochs)

		expect(epochs.flushedSince('acme', PHOTO, before)).toBe(true)
		expect(epochs.flushedSince('acme', PHOTO, epochs.current('acme', PHOTO))).toBe(false)
	})

	it.each([undefined, null, ''])('treats %j as the public tenant, like the cache namespace does', (schema) => {
		epochs.advanceTenant(schema)
		epochs.advanceSource(schema, PHOTO)

		expect(epochs.current('public', PHOTO)).toBe(2)
		expect(epochs.flushedSince(schema, PHOTO, 0)).toBe(true)
	})
})
