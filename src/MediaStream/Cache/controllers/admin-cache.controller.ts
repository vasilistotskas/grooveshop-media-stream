import { BadRequestException, Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common'
import { TENANT_SCHEMA_PATTERN } from '#microservice/common/constants/tenant.constant'
import { InternalSecretGuard } from '#microservice/common/guards/internal-secret.guard'
import { uploadPathOfStorageName } from '#microservice/common/utils/upload-source.util'
import { TenantFlushService } from '../services/tenant-flush.service.js'

export interface FlushTenantBody {
	tenantSchema: string
}

export interface FlushFilesBody extends FlushTenantBody {
	/** Files as Django's storage names them: `uploads/users/a.png`. */
	files: string[]
}

/**
 * Most files one request may name. At this many a flush stays within a few
 * seconds, and names of 255 characters, each escaped to six bytes, stay under
 * the 100 kB a JSON body may have.
 */
export const MAX_FLUSH_FILES = 50

/**
 * Admin endpoint for cache management operations.
 * All routes are protected by InternalSecretGuard (x-internal-secret header).
 */
@Controller('admin/cache')
@UseGuards(InternalSecretGuard)
export class AdminCacheController {
	constructor(private readonly tenantFlushService: TenantFlushService) {}

	/**
	 * Flush all cache entries that belong to a specific tenant, on every replica.
	 *
	 * Cache keys are stored under the namespace ``image:{tenantSchema}``. The
	 * replica that takes this request clears the rendition store, the shared Redis
	 * tier and its memory tier (TenantFlushService), then broadcasts the tenant
	 * over Redis pub/sub so every other replica clears itself the same way.
	 * Keys/files from other tenants are not touched. This drops cached copies
	 * only: the originals stay where media-stream fetches them from.
	 *
	 * Body: ``{ "tenantSchema": "acme" }``
	 *
	 * Guards: requires ``x-internal-secret`` header matching INTERNAL_ADMIN_SECRET.
	 *
	 * Returns: ``{ flushed: true, tenantSchema, namespace, broadcastReceivers, timestamp }``.
	 * ``broadcastReceivers`` counts the subscribers that got the broadcast, this
	 * replica included: with N replicas a healthy flush reports N. A tier that
	 * could not be cleared (Redis unreachable) answers 503
	 * ``TENANT_FLUSH_INCOMPLETE`` so the caller retries.
	 */
	@Post('flush-tenant')
	@HttpCode(HttpStatus.OK)
	async flushTenant(@Body() body: FlushTenantBody): Promise<{
		flushed: boolean
		tenantSchema: string
		namespace: string
		broadcastReceivers: number
		timestamp: number
	}> {
		const tenantSchema = this.requireTenantSchema(body)
		const { namespace, broadcastReceivers } = await this.tenantFlushService.flushTenant(tenantSchema)

		return {
			flushed: true,
			tenantSchema,
			namespace,
			broadcastReceivers,
			timestamp: Date.now(),
		}
	}

	/**
	 * Drop the copies made of named files of a tenant, on every replica, without
	 * reading the store's other renditions (TenantFlushService.flushFiles).
	 *
	 * Body: ``{ "tenantSchema": "acme", "files": ["uploads/users/a.png"] }``, at
	 * most MAX_FLUSH_FILES names. A name is taken as it is, not percent-decoded.
	 *
	 * Guards: requires ``x-internal-secret`` header matching INTERNAL_ADMIN_SECRET.
	 *
	 * Returns: ``{ flushed: true, tenantSchema, files, broadcastReceivers, timestamp }``,
	 * ``files`` being how many different files were named. The answer is the same
	 * for a file that had no copies. When a tier could not be cleared, or no
	 * replica could be told, it is 503 ``FILE_FLUSH_INCOMPLETE`` and the caller retries.
	 */
	@Post('flush-files')
	@HttpCode(HttpStatus.OK)
	async flushFiles(@Body() body: FlushFilesBody): Promise<{
		flushed: boolean
		tenantSchema: string
		files: number
		broadcastReceivers: number
		timestamp: number
	}> {
		const tenantSchema = this.requireTenantSchema(body)
		const uploadPaths = this.requireUploadPaths(body)
		const { files, broadcastReceivers } = await this.tenantFlushService.flushFiles(tenantSchema, uploadPaths)

		return {
			flushed: true,
			tenantSchema,
			files,
			broadcastReceivers,
			timestamp: Date.now(),
		}
	}

	private requireTenantSchema(body: FlushTenantBody): string {
		const { tenantSchema } = body ?? {}

		if (!tenantSchema || typeof tenantSchema !== 'string') {
			throw new BadRequestException('tenantSchema is required and must be a string')
		}

		if (!TENANT_SCHEMA_PATTERN.test(tenantSchema)) {
			throw new BadRequestException(
				`tenantSchema "${tenantSchema}" is invalid. Must match /^[a-z_][a-z0-9_]{0,62}$/`,
			)
		}

		return tenantSchema
	}

	/** The paths under `uploads/`. A refusal gives the position, never the name: it is logged, and a name can hold a person's. */
	private requireUploadPaths({ files }: FlushFilesBody): string[] {
		if (!Array.isArray(files) || files.length === 0 || files.length > MAX_FLUSH_FILES) {
			throw new BadRequestException(`files is required and must be an array of 1 to ${MAX_FLUSH_FILES} names`)
		}

		return files.map((name: unknown, index) => {
			const path = typeof name === 'string'
				? uploadPathOfStorageName(name)
				: null
			if (path === null) {
				throw new BadRequestException(`files[${index}] is invalid. Must name a file under uploads/`)
			}
			return path
		})
	}
}
