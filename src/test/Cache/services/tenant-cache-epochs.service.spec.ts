import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FILE_HOLD_MS, TenantCacheEpochs } from '#microservice/Cache/services/tenant-cache-epochs.service'

const PHOTO = 'photo-source'
const OTHER = 'other-source'

describe('tenantCacheEpochs', () => {
	let epochs: TenantCacheEpochs

	beforeEach(() => {
		vi.useFakeTimers()
		epochs = new TenantCacheEpochs()
	})

	afterEach(() => {
		vi.useRealTimers()
	})

	it('starts every source of every tenant at epoch 0, held by nothing', () => {
		expect(epochs.current('acme', PHOTO)).toBe(0)
		expect(epochs.isHeld('acme', PHOTO)).toBe(false)
	})

	it('advances every source of one tenant without touching another tenant, and holds none', () => {
		epochs.advanceTenant('acme')
		epochs.advanceTenant('acme')

		expect(epochs.current('acme', PHOTO)).toBe(2)
		expect(epochs.current('acme', OTHER)).toBe(2)
		expect(epochs.current('other', PHOTO)).toBe(0)
		expect(epochs.isHeld('acme', PHOTO)).toBe(false)
	})

	it('advances and holds one source without touching the tenant\'s others, or the same source of another tenant', () => {
		epochs.holdSource('acme', PHOTO)

		expect(epochs.current('acme', PHOTO)).toBe(1)
		expect(epochs.isHeld('acme', PHOTO)).toBe(true)
		for (const [tenant, source] of [
			['acme', OTHER],
			['other', PHOTO],
		]) {
			expect(epochs.current(tenant, source)).toBe(0)
			expect(epochs.isHeld(tenant, source)).toBe(false)
		}
	})

	it('ends a hold when its time is over, counted from the last flush, and keeps the epoch', () => {
		epochs.holdSource('acme', PHOTO)
		vi.advanceTimersByTime(FILE_HOLD_MS - 1)
		expect(epochs.isHeld('acme', PHOTO)).toBe(true)

		epochs.holdSource('acme', PHOTO)
		vi.advanceTimersByTime(FILE_HOLD_MS - 1)
		expect(epochs.isHeld('acme', PHOTO)).toBe(true)

		vi.advanceTimersByTime(1)
		expect(epochs.isHeld('acme', PHOTO)).toBe(false)
		expect(epochs.current('acme', PHOTO)).toBe(2)
	})

	it.each([
		[
			'the tenant',
			(counters: TenantCacheEpochs) => counters.advanceTenant('acme'),
		],
		[
			'the source',
			(counters: TenantCacheEpochs) => counters.holdSource('acme', PHOTO),
		],
	])('reports a flush of %s only to a reader that started before it', (_name, flush) => {
		// Both counters have moved before: neither flush may hide behind the other.
		epochs.advanceTenant('acme')
		epochs.holdSource('acme', PHOTO)
		const before = epochs.current('acme', PHOTO)
		expect(epochs.mayKeep('acme', PHOTO, before)).toBe(true)
		flush(epochs)

		expect(epochs.flushedSince('acme', PHOTO, before)).toBe(true)
		expect(epochs.mayKeep('acme', PHOTO, before)).toBe(false)
		expect(epochs.flushedSince('acme', PHOTO, epochs.current('acme', PHOTO))).toBe(false)
	})

	it('keeps nothing while a flush can be missed, and nothing begun by then afterwards', () => {
		const before = epochs.current('acme', PHOTO)
		epochs.stopHearing()

		expect(epochs.flushedSince('acme', PHOTO, before)).toBe(true)
		expect(epochs.mayKeep('acme', PHOTO, before)).toBe(false)

		// Begun since, so not known to be flushed: served as usual, only not kept.
		const meanwhile = epochs.current('acme', PHOTO)
		expect(epochs.flushedSince('acme', PHOTO, meanwhile)).toBe(false)
		expect(epochs.mayKeep('acme', PHOTO, meanwhile)).toBe(false)

		epochs.hearAgain()

		expect(epochs.mayKeep('acme', PHOTO, before)).toBe(false)
		expect(epochs.mayKeep('acme', PHOTO, meanwhile)).toBe(false)
		expect(epochs.mayKeep('acme', PHOTO, epochs.current('acme', PHOTO))).toBe(true)
	})

	it.each([undefined, null, ''])('treats %j as the public tenant, like the cache namespace does', (schema) => {
		epochs.advanceTenant(schema)
		epochs.holdSource(schema, PHOTO)

		expect(epochs.current('public', PHOTO)).toBe(2)
		expect(epochs.isHeld('public', PHOTO)).toBe(true)
		expect(epochs.flushedSince(schema, PHOTO, 0)).toBe(true)
	})
})
