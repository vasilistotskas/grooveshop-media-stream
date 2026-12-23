import { Injectable } from '@nestjs/common'
import { PUBLIC_TENANT_SCHEMA } from '#microservice/common/constants/tenant.constant'

/**
 * Counters that a flush advances: one per tenant, and one per source file that
 * was flushed on its own.
 *
 * A request reads its epoch when it starts and writes its result to the cache
 * only while it still matches: a result built from data a flush meant to drop
 * must not outlive the flush. The flush advances the epoch before it clears
 * anything, so a write that lands after the clear is always seen as stale,
 * and a write that landed before is removed by the clear.
 *
 * A request's epoch is the sum of its tenant's counter and its source's. Both
 * only grow, so the sum moves when either flush lands, and a flush of one file
 * leaves the requests for every other file alone.
 *
 * In-process: each replica holds its own, advanced by its own flush or by the
 * broadcast of another replica's.
 */
@Injectable()
export class TenantCacheEpochs {
	private readonly tenants = new Map<string, number>()
	/** By `{tenant}/{sourceId}`; only files flushed since the process started are here. */
	private readonly sources = new Map<string, number>()

	current(tenantSchema: string | null | undefined, sourceId: string): number {
		return (this.tenants.get(this.tenantKey(tenantSchema)) ?? 0)
			+ (this.sources.get(this.sourceKey(tenantSchema, sourceId)) ?? 0)
	}

	advanceTenant(tenantSchema: string | null | undefined): void {
		this.advance(this.tenants, this.tenantKey(tenantSchema))
	}

	advanceSource(tenantSchema: string | null | undefined, sourceId: string): void {
		this.advance(this.sources, this.sourceKey(tenantSchema, sourceId))
	}

	/** Whether a flush of the tenant, or of this source, landed after `epoch` was read. */
	flushedSince(tenantSchema: string | null | undefined, sourceId: string, epoch: number): boolean {
		return this.current(tenantSchema, sourceId) !== epoch
	}

	private advance(counters: Map<string, number>, key: string): void {
		counters.set(key, (counters.get(key) ?? 0) + 1)
	}

	private tenantKey(tenantSchema: string | null | undefined): string {
		return tenantSchema || PUBLIC_TENANT_SCHEMA
	}

	private sourceKey(tenantSchema: string | null | undefined, sourceId: string): string {
		return `${this.tenantKey(tenantSchema)}/${sourceId}`
	}
}
