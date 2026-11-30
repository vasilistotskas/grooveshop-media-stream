import type { Response } from 'express'
import { ServiceUnavailableException } from '@nestjs/common'
import { HealthCheckService } from '@nestjs/terminus'
import { describe, expect, it, vi } from 'vitest'
import { HealthController } from '#microservice/Health/controllers/health.controller'

function upIndicator(key: string) {
	return vi.fn().mockResolvedValue({
		[key]: { status: 'up' },
	})
}

function createController(memory: ReturnType<typeof vi.fn>, sharp: ReturnType<typeof vi.fn>) {
	const health = {
		// Mirrors terminus: run every indicator, throw when one is down.
		check: vi.fn(async (indicators: Array<() => Promise<Record<string, { status: string }>>>) => {
			const details: Record<string, { status: string }> = Object.assign({}, ...(await Promise.all(indicators.map(indicator => indicator()))))
			if (Object.values(details).some(detail => detail.status === 'down')) {
				throw new ServiceUnavailableException({ status: 'error', details })
			}
			return { status: 'ok', details }
		}),
	} as unknown as HealthCheckService
	const controller = new HealthController(
		health,
		{} as never,
		{ isHealthy: memory } as never,
		{} as never,
		{} as never,
		{} as never,
		{ isHealthy: sharp } as never,
		{} as never,
		{} as never,
	)
	const res = {
		status: vi.fn(),
	} as unknown as Response
	return { controller, res }
}

describe('healthController readiness', () => {
	it('stays ready on a memory peak: memory is not a readiness check', async () => {
		const memory = vi.fn().mockResolvedValue({
			memory: { status: 'down' },
		})
		const { controller, res } = createController(memory, upIndicator('sharp'))

		const result = await controller.readiness(res)

		expect(result.status).toBe('ready')
		expect(memory).not.toHaveBeenCalled()
		expect(res.status).not.toHaveBeenCalled()
	})

	it('is not ready when Sharp is down', async () => {
		const sharp = vi.fn().mockResolvedValue({
			sharp: { status: 'down' },
		})
		const { controller, res } = createController(upIndicator('memory'), sharp)

		const result = await controller.readiness(res)

		expect(result.status).toBe('not ready')
		expect(res.status).toHaveBeenCalledWith(503)
	})
})
