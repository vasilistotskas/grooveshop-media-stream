import { Injectable } from '@nestjs/common'
import { PUBLIC_TENANT_SCHEMA } from '#microservice/common/constants/tenant.constant'

/**
 * How long a flushed file is held: read from no cache tier. The replica that
 * takes the flush has to have cleared the shared tiers within it.
 */
export const FILE_HOLD_MS = 30_000

/**
 * What keeps a flushed copy from coming back in this replica.
 *
 * **Epochs**: counters that a flush advances, one per tenant, one per source
 * file that was flushed on its own, and one for the whole replica. A request
 * reads its epoch when it starts, the sum of the three. They only grow, so the
 * sum moves when any of them does, and a flush of one file leaves the requests
 * for every other file alone. A result is kept in a cache only while the epoch
 * still matches (`mayKeep`): one built from data a flush meant to drop must
 * not outlive the flush.
 *
 * **Holds**: a file flushed on its own is read from no tier until its hold ends
 * (`FILE_HOLD_MS`), so the shared tiers can be cleared in any order and
 * nothing a request finds in one meanwhile is served or copied to another.
 *
 * **Hearing**: flushes reach a replica over Redis pub/sub. While it is not
 * subscribed, a new one included, it cannot know what was flushed, so it keeps
 * nothing, and when it hears again every request that ran meanwhile is out of
 * date.
 */
@Injectable()
export class TenantCacheEpochs {
	private readonly tenants = new Map<string, number>()
	/** By `{tenant}/{sourceId}`; only files flushed since the process started are here. */
	private readonly sources = new Map<string, number>()
	/** When each hold ends, on the monotonic clock, by `{tenant}/{sourceId}`. */
	private readonly holds = new Map<string, number>()
	private replica = 0
	private hearing = false

	current(tenantSchema: string | null | undefined, sourceId: string): number {
		return this.replica
			+ (this.tenants.get(this.tenantKey(tenantSchema)) ?? 0)
			+ (this.sources.get(this.sourceKey(tenantSchema, sourceId)) ?? 0)
	}

	advanceTenant(tenantSchema: string | null | undefined): void {
		this.advance(this.tenants, this.tenantKey(tenantSchema))
	}

	/** Advance the file's epoch and read it from no tier for `FILE_HOLD_MS`. */
	holdSource(tenantSchema: string | null | undefined, sourceId: string): void {
		const key = this.sourceKey(tenantSchema, sourceId)
		this.advance(this.sources, key)
		this.holds.set(key, performance.now() + FILE_HOLD_MS)
	}

	isHeld(tenantSchema: string | null | undefined, sourceId: string): boolean {
		const key = this.sourceKey(tenantSchema, sourceId)
		const until = this.holds.get(key)
		if (until === undefined) {
			return false
		}
		if (performance.now() < until) {
			return true
		}
		this.holds.delete(key)
		return false
	}

	get isHearing(): boolean {
		return this.hearing
	}

	/** No flush can be missed from now on; whatever ran until now may have missed one. */
	hear(): void {
		this.replica++
		this.hearing = true
	}

	/** From now on a flush can be missed. A request that starts now shares nothing with those before it. */
	stopHearing(): void {
		this.replica++
		this.hearing = false
	}

	/** Whether a flush of the tenant, or of this source, landed after `epoch` was read. */
	flushedSince(tenantSchema: string | null | undefined, sourceId: string, epoch: number): boolean {
		return this.current(tenantSchema, sourceId) !== epoch
	}

	/** Whether a result begun at `epoch` may be kept in a cache: no flush landed since, and none could have been missed. */
	mayKeep(tenantSchema: string | null | undefined, sourceId: string, epoch: number): boolean {
		return this.hearing && !this.flushedSince(tenantSchema, sourceId, epoch)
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
