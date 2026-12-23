import type { INestApplication } from '@nestjs/common'
import { vi } from 'vitest'
import { TenantCacheEpochs } from '#microservice/Cache/services/tenant-cache-epochs.service'

/**
 * Resolves once the app hears cache flushes. Until then it caches nothing and
 * answers `no-store`; in the cluster a pod gets its first request well after.
 */
export async function whenHearing(app: INestApplication): Promise<void> {
	await vi.waitFor(() => {
		if (!app.get(TenantCacheEpochs).isHearing) {
			throw new Error('The app has not subscribed to the flush channels; is Redis running?')
		}
	})
}
