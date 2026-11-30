import type { HealthIndicatorResult } from '@nestjs/terminus'
import os from 'node:os'
import process from 'node:process'
import * as v8 from 'node:v8'
import { Injectable } from '@nestjs/common'
import { bytesToMb } from '#microservice/common/utils/bytes.util'
import { BaseHealthIndicator } from '../base/base-health-indicator.js'

const TIMEOUT_MS = 1000
const PROCESS_MEMORY_WARNING_RATIO = 0.85
const PROCESS_MEMORY_CRITICAL_RATIO = 0.95
const HEAP_WARNING_RATIO = 0.90
/**
 * Shared with the /health/live probe: heapUsed against V8's actual ceiling
 * (`heap_size_limit`), not heapTotal, which V8 grows lazily during normal GC
 * churn. At 0.98 the indicator could never fire before kubelet restarts the pod.
 */
export const HEAP_CRITICAL_RATIO = 0.95

/**
 * Sizes are in whole megabytes and `memoryUsagePercentage` is a 0-1 ratio.
 * `totalMemory` is the process's memory limit (see `memoryLimit`), `usedMemory`
 * its resident set, `freeMemory` the headroom between them.
 */
export interface MemoryInfo {
	totalMemory: number
	freeMemory: number
	usedMemory: number
	memoryUsagePercentage: number
	processMemory: NodeJS.MemoryUsage
	heapUsagePercentage: number
}

@Injectable()
export class MemoryHealthIndicator extends BaseHealthIndicator {
	constructor() {
		super('memory', TIMEOUT_MS)
	}

	protected async performHealthCheck(): Promise<HealthIndicatorResult> {
		return this.executeWithTimeout(async () => {
			const memoryInfo = this.getMemoryInfo()

			if (memoryInfo.memoryUsagePercentage >= PROCESS_MEMORY_CRITICAL_RATIO) {
				return this.createUnhealthyResult(
					`Process memory critically high: ${(memoryInfo.memoryUsagePercentage * 100).toFixed(1)}% used`,
					memoryInfo,
				)
			}

			if (memoryInfo.heapUsagePercentage >= HEAP_CRITICAL_RATIO) {
				return this.createUnhealthyResult(
					`Heap memory critically high: ${(memoryInfo.heapUsagePercentage * 100).toFixed(1)}% of the V8 heap limit used`,
					memoryInfo,
				)
			}

			const detailStatus = memoryInfo.memoryUsagePercentage >= PROCESS_MEMORY_WARNING_RATIO || memoryInfo.heapUsagePercentage >= HEAP_WARNING_RATIO
				? 'warning'
				: 'healthy'

			return this.createHealthyResult({
				...memoryInfo,
				detailStatus,
				thresholds: {
					processMemoryWarning: PROCESS_MEMORY_WARNING_RATIO,
					processMemoryCritical: PROCESS_MEMORY_CRITICAL_RATIO,
					heapMemoryWarning: HEAP_WARNING_RATIO,
					heapMemoryCritical: HEAP_CRITICAL_RATIO,
				},
			})
		})
	}

	protected getDescription(): string {
		return 'Monitors resident memory against the container limit, and the V8 heap'
	}

	getCurrentMemoryInfo(): MemoryInfo {
		return this.getMemoryInfo()
	}

	/**
	 * The most memory this process may use: the cgroup (container) limit, or the
	 * host's RAM when there is none. `process.constrainedMemory()` reports an
	 * absent limit as 0 or as a value above the host's RAM, so the smaller of
	 * the two is the real ceiling. The host's own free memory says nothing about
	 * this pod: other pods and the page cache fill it.
	 */
	private memoryLimit(): number {
		const constrained = process.constrainedMemory()
		return constrained > 0
			? Math.min(constrained, os.totalmem())
			: os.totalmem()
	}

	private getMemoryInfo(): MemoryInfo {
		const processMemory = process.memoryUsage()
		const totalMemory = this.memoryLimit()
		const usedMemory = processMemory.rss
		const freeMemory = Math.max(totalMemory - usedMemory, 0)
		const heapLimit = v8.getHeapStatistics().heap_size_limit

		return {
			totalMemory: bytesToMb(totalMemory),
			freeMemory: bytesToMb(freeMemory),
			usedMemory: bytesToMb(usedMemory),
			memoryUsagePercentage: usedMemory / totalMemory,
			processMemory: {
				rss: bytesToMb(processMemory.rss),
				heapTotal: bytesToMb(processMemory.heapTotal),
				heapUsed: bytesToMb(processMemory.heapUsed),
				external: bytesToMb(processMemory.external),
				arrayBuffers: bytesToMb(processMemory.arrayBuffers),
			},
			heapUsagePercentage: processMemory.heapUsed / heapLimit,
		}
	}
}
