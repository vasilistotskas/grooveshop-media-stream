import os from 'node:os'
import process from 'node:process'
import { Test, TestingModule } from '@nestjs/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MemoryHealthIndicator } from '#microservice/Health/indicators/memory-health.indicator'
import 'reflect-metadata'

describe('memoryHealthIndicator', () => {
	let indicator: MemoryHealthIndicator

	beforeEach(async () => {
		const module: TestingModule = await Test.createTestingModule({
			providers: [MemoryHealthIndicator],
		}).compile()

		indicator = module.get<MemoryHealthIndicator>(MemoryHealthIndicator)
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	describe('health Check', () => {
		it('should be defined', () => {
			expect(indicator).toBeDefined()
			expect(indicator.key).toBe('memory')
		})

		it('should return healthy status when memory usage is normal', async () => {
			// Mock getMemoryInfo to return healthy values
			vi.spyOn(indicator as any, 'getMemoryInfo').mockReturnValue({
				totalMemory: 1000,
				freeMemory: 600,
				usedMemory: 400,
				memoryUsagePercentage: 0.4, // 40% system memory usage
				processMemory: {
					rss: 100,
					heapTotal: 50,
					heapUsed: 25,
					external: 10,
					arrayBuffers: 5,
				},
				heapUsagePercentage: 0.5, // 50% heap usage
			})

			const result = await indicator.isHealthy()

			expect(result).toHaveProperty('memory')
			expect(result.memory.status).toBe('up')
			expect(result.memory).toHaveProperty('timestamp')
		})

		it('should return warning status when memory usage is above warning threshold', async () => {
			vi.spyOn(indicator as any, 'getMemoryInfo').mockReturnValue({
				totalMemory: 1000,
				freeMemory: 150,
				usedMemory: 850,
				memoryUsagePercentage: 0.85, // 85% system memory usage (above 80% warning)
				processMemory: {
					rss: 100,
					heapTotal: 50,
					heapUsed: 25,
					external: 10,
					arrayBuffers: 5,
				},
				heapUsagePercentage: 0.5, // 50% heap usage
			})

			const result = await indicator.isHealthy()

			expect(result).toHaveProperty('memory')
			expect(result.memory.status).toBe('up') // Main health check status should be up
			// The warning status should be in the details, not the main status
		})

		it('should return unhealthy status when process memory usage is critical', async () => {
			vi.spyOn(indicator as any, 'getMemoryInfo').mockReturnValue({
				totalMemory: 1000,
				freeMemory: 50,
				usedMemory: 950,
				memoryUsagePercentage: 0.95, // 95% system memory usage (above 90% critical)
				processMemory: {
					rss: 100,
					heapTotal: 50,
					heapUsed: 25,
					external: 10,
					arrayBuffers: 5,
				},
				heapUsagePercentage: 0.5, // 50% heap usage
			})

			const result = await indicator.isHealthy()

			expect(result).toHaveProperty('memory')
			expect(result.memory.status).toBe('down')
			expect(result.memory).toHaveProperty('message')
			expect(result.memory.message).toContain('Process memory critically high')
		})

		it('should return unhealthy status when heap memory usage is critical', async () => {
			vi.spyOn(indicator as any, 'getMemoryInfo').mockReturnValue({
				totalMemory: 1000,
				freeMemory: 600,
				usedMemory: 400,
				memoryUsagePercentage: 0.4, // 40% system memory usage
				processMemory: {
					rss: 100,
					heapTotal: 50,
					heapUsed: 49,
					external: 10,
					arrayBuffers: 5,
				},
				heapUsagePercentage: 0.99, // 99% heap usage (above 98% critical)
			})

			const result = await indicator.isHealthy()

			expect(result).toHaveProperty('memory')
			expect(result.memory.status).toBe('down')
			expect(result.memory).toHaveProperty('message')
			expect(result.memory.message).toContain('Heap memory critically high')
		})

		it('should include threshold information in healthy response', async () => {
			vi.spyOn(indicator as any, 'getMemoryInfo').mockReturnValue({
				totalMemory: 1000,
				freeMemory: 600,
				usedMemory: 400,
				memoryUsagePercentage: 0.4,
				processMemory: {
					rss: 100,
					heapTotal: 50,
					heapUsed: 25,
					external: 10,
					arrayBuffers: 5,
				},
				heapUsagePercentage: 0.5,
			})

			const result = await indicator.isHealthy()

			expect(result.memory).toHaveProperty('thresholds')
			expect(result.memory.thresholds).toHaveProperty('processMemoryWarning')
			expect(result.memory.thresholds).toHaveProperty('processMemoryCritical')
			expect(result.memory.thresholds).toHaveProperty('heapMemoryWarning')
			expect(result.memory.thresholds).toHaveProperty('heapMemoryCritical')
		})
	})

	describe('getCurrentMemoryInfo', () => {
		it('should return current memory information', () => {
			const memoryInfo = indicator.getCurrentMemoryInfo()

			expect(memoryInfo).toHaveProperty('totalMemory')
			expect(memoryInfo).toHaveProperty('freeMemory')
			expect(memoryInfo).toHaveProperty('usedMemory')
			expect(memoryInfo).toHaveProperty('memoryUsagePercentage')
			expect(memoryInfo).toHaveProperty('processMemory')
			expect(memoryInfo).toHaveProperty('heapUsagePercentage')

			expect(typeof memoryInfo.totalMemory).toBe('number')
			expect(typeof memoryInfo.memoryUsagePercentage).toBe('number')
			expect(memoryInfo.memoryUsagePercentage).toBeGreaterThanOrEqual(0)
			expect(memoryInfo.memoryUsagePercentage).toBeLessThanOrEqual(1)
		})

		it('measures the resident set against the container limit, not the host RAM', () => {
			const limit = 1280 * 1024 * 1024
			vi.spyOn(process, 'constrainedMemory').mockReturnValue(limit)
			vi.spyOn(os, 'totalmem').mockReturnValue(16 * limit)
			vi.spyOn(process, 'memoryUsage').mockReturnValue({
				rss: limit / 4,
				heapTotal: 60 * 1024 * 1024,
				heapUsed: 50 * 1024 * 1024,
				external: 10 * 1024 * 1024,
				arrayBuffers: 5 * 1024 * 1024,
			})

			const memoryInfo = indicator.getCurrentMemoryInfo()

			expect(memoryInfo.totalMemory).toBe(1280)
			expect(memoryInfo.usedMemory).toBe(320)
			expect(memoryInfo.memoryUsagePercentage).toBe(0.25)
		})

		it.each([0, Number.MAX_SAFE_INTEGER * 1000])('falls back to the host RAM when the container limit is %s', (constrained) => {
			vi.spyOn(process, 'constrainedMemory').mockReturnValue(constrained)

			expect(indicator.getCurrentMemoryInfo().totalMemory).toBe(Math.round(os.totalmem() / (1024 * 1024)))
		})

		it('ignores the host being nearly out of free memory', async () => {
			const mib = 1024 * 1024
			vi.spyOn(process, 'constrainedMemory').mockReturnValue(1280 * mib)
			vi.spyOn(os, 'totalmem').mockReturnValue(16 * 1024 * mib)
			vi.spyOn(process, 'memoryUsage').mockReturnValue({
				rss: 200 * mib,
				heapTotal: 60 * mib,
				heapUsed: 50 * mib,
				external: 10 * mib,
				arrayBuffers: 5 * mib,
			})
			vi.spyOn(os, 'freemem').mockReturnValue(mib)

			const result = await indicator.isHealthy()

			expect(result.memory.status).toBe('up')
		})

		it('should format memory values in MB', () => {
			const memoryInfo = indicator.getCurrentMemoryInfo()

			// Values should be in MB (reasonable range for a Node.js process)
			expect(memoryInfo.totalMemory).toBeGreaterThan(0)
			expect(memoryInfo.processMemory.rss).toBeGreaterThan(0)
			expect(memoryInfo.processMemory.heapTotal).toBeGreaterThan(0)
			expect(memoryInfo.processMemory.heapUsed).toBeGreaterThan(0)
		})
	})

	describe('timeout Handling', () => {
		it('should complete within timeout period', async () => {
			const startTime = Date.now()
			await indicator.isHealthy()
			const duration = Date.now() - startTime

			// Should complete well within the 1 second timeout
			expect(duration).toBeLessThan(1000)
		})
	})
})
