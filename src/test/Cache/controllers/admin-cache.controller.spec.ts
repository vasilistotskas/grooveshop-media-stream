import type { MockedObject } from 'vitest'
import { BadRequestException } from '@nestjs/common'
import { Test, TestingModule } from '@nestjs/testing'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AdminCacheController, MAX_FLUSH_FILES } from '#microservice/Cache/controllers/admin-cache.controller'
import { TenantFlushService } from '#microservice/Cache/services/tenant-flush.service'
import { InternalSecretGuard } from '#microservice/common/guards/internal-secret.guard'
import 'reflect-metadata'

describe('adminCacheController', () => {
	let controller: AdminCacheController
	let tenantFlushService: MockedObject<TenantFlushService>

	beforeEach(async () => {
		const mockTenantFlushService = {
			flushTenant: vi.fn().mockImplementation(async (tenantSchema: string) => ({
				namespace: `image:${tenantSchema}`,
				objectsRemoved: 0,
				storeErrors: [],
				broadcastReceivers: 2,
			})),
			flushFiles: vi.fn().mockImplementation(async (_tenantSchema: string, uploadPaths: string[]) => ({
				files: uploadPaths.length,
				broadcastReceivers: 2,
			})),
		}

		const module: TestingModule = await Test.createTestingModule({
			controllers: [AdminCacheController],
			providers: [
				{ provide: TenantFlushService, useValue: mockTenantFlushService },
			],
		})
			.overrideGuard(InternalSecretGuard)
			.useValue({
				canActivate: () => true,
			})
			.compile()

		controller = module.get<AdminCacheController>(AdminCacheController)
		tenantFlushService = module.get(TenantFlushService)
	})

	describe('flushTenant', () => {
		it('flushes a valid tenant schema and reports the documented response shape', async () => {
			const result = await controller.flushTenant({ tenantSchema: 'acme' })

			expect(result).toEqual({
				flushed: true,
				tenantSchema: 'acme',
				namespace: 'image:acme',
				broadcastReceivers: 2,
				timestamp: expect.any(Number),
			})
			expect(tenantFlushService.flushTenant).toHaveBeenCalledExactlyOnceWith('acme')
		})

		it.each(['public', '_tenant_123', 'tenant_a'])('accepts the schema %s', async (tenantSchema) => {
			const result = await controller.flushTenant({ tenantSchema })

			expect(result.tenantSchema).toBe(tenantSchema)
			expect(result.namespace).toBe(`image:${tenantSchema}`)
			expect(tenantFlushService.flushTenant).toHaveBeenCalledWith(tenantSchema)
		})

		it.each([
			'UPPERCASE',
			'bad-schema',
			'sch@ma!',
			'',
		])('rejects the schema %j', async (tenantSchema) => {
			await expect(controller.flushTenant({ tenantSchema })).rejects.toThrow(BadRequestException)
			expect(tenantFlushService.flushTenant).not.toHaveBeenCalled()
		})

		it('rejects a body without tenantSchema', async () => {
			await expect(controller.flushTenant({} as never)).rejects.toThrow(BadRequestException)
			expect(tenantFlushService.flushTenant).not.toHaveBeenCalled()
		})

		it('reports zero broadcast receivers when the other replicas could not be reached', async () => {
			tenantFlushService.flushTenant.mockResolvedValue({
				namespace: 'image:acme',
				objectsRemoved: 1,
				storeErrors: [],
				broadcastReceivers: 0,
			})

			const result = await controller.flushTenant({ tenantSchema: 'acme' })

			expect(result.flushed).toBe(true)
			expect(result.broadcastReceivers).toBe(0)
		})
	})

	describe('flushFiles', () => {
		it('flushes the named uploads and reports the documented response shape', async () => {
			const result = await controller.flushFiles({
				tenantSchema: 'acme',
				files: ['uploads/users/a.png', 'uploads/users/φωτό (1).png'],
			})

			expect(result).toEqual({
				flushed: true,
				tenantSchema: 'acme',
				files: 2,
				broadcastReceivers: 2,
				timestamp: expect.any(Number),
			})
			expect(tenantFlushService.flushFiles).toHaveBeenCalledExactlyOnceWith('acme', ['users/a.png', 'users/φωτό (1).png'])
			expect(tenantFlushService.flushTenant).not.toHaveBeenCalled()
		})

		it('accepts as many files as one request may name', async () => {
			const files = Array.from({ length: MAX_FLUSH_FILES }, (_, index) => `uploads/users/${index}.png`)

			await expect(controller.flushFiles({ tenantSchema: 'acme', files })).resolves.toMatchObject({ files: MAX_FLUSH_FILES })
		})

		it.each([
			['no files', undefined],
			['one name instead of a list', 'uploads/users/a.png'],
			['an empty list', []],
			[
				'more files than one request may name',
				Array.from({ length: MAX_FLUSH_FILES + 1 }).fill('uploads/users/a.png'),
			],
		])('rejects %s', async (_name, files) => {
			await expect(controller.flushFiles({ tenantSchema: 'acme', files } as never)).rejects.toThrow(`files is required and must be an array of 1 to ${MAX_FLUSH_FILES} names`)
			expect(tenantFlushService.flushFiles).not.toHaveBeenCalled()
		})

		it.each([
			'users/maria.png',
			'uploads/',
			'uploads/../maria.png',
			'',
			7,
			null,
		])('rejects the file %j by its position, without repeating it', async (name) => {
			const error = await controller.flushFiles({
				tenantSchema: 'acme',
				files: ['uploads/users/a.png', name],
			} as never).catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(BadRequestException)
			expect((error as BadRequestException).message).toBe('files[1] is invalid. Must name a file under uploads/')
			expect(tenantFlushService.flushFiles).not.toHaveBeenCalled()
		})

		it.each(['bad-schema', '', undefined])('rejects the schema %j', async (tenantSchema) => {
			await expect(controller.flushFiles({
				tenantSchema,
				files: ['uploads/users/a.png'],
			} as never)).rejects.toThrow(BadRequestException)
			expect(tenantFlushService.flushFiles).not.toHaveBeenCalled()
		})
	})
})
