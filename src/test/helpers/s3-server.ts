import type { Server } from 'node:http'
import { Buffer } from 'node:buffer'
import { createServer } from 'node:http'

const KEY_RE = /<Key>([^<]+)<\/Key>/g

/**
 * An S3-compatible server in this process, for tests that run the real SDK:
 * the calls `RenditionStoreService` makes (PUT, GET, HEAD, DELETE, list,
 * delete many) on one path-style bucket. Listings are paged like S3's.
 */
export class S3Server {
	readonly objects = new Map<string, Buffer>()
	/** What the store was asked, as `LIST prefix`, `DELETE key`, `PUT key`, … */
	readonly calls: string[] = []
	/** Answer every call with a 500. */
	failing = false
	/** Answer the deletion of a single object with a 500. */
	refusingDelete = false
	/** Holds every PUT back, stored and answered only once it resolves, whether or not the client still waits. */
	holdPuts: Promise<void> | null = null
	/** Holds every listing back until it resolves. */
	holdLists: Promise<void> | null = null
	/** Calls held back so far. */
	held = 0
	private readonly server: Server

	constructor(private readonly bucket: string) {
		this.server = createServer((req, res) => {
			const chunks: Buffer[] = []
			req.on('data', (chunk: Buffer) => chunks.push(chunk))
			req.on('end', async () => {
				const hold = req.method === 'PUT'
					? this.holdPuts
					: req.url?.includes('list-type')
						? this.holdLists
						: null
				if (hold) {
					this.held++
					await hold
				}
				const { status, body } = this.answer(req.method ?? '', new URL(req.url ?? '/', 'http://s3'), Buffer.concat(chunks))
				res.writeHead(status, {
					'Content-Type': 'application/xml',
					'Content-Length': body.length,
				})
				res.end(req.method === 'HEAD'
					? undefined
					: body)
			})
		})
	}

	async listen(): Promise<string> {
		await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
		const address = this.server.address()
		if (typeof address !== 'object' || !address) {
			throw new Error('The S3 server has no port')
		}
		return `http://127.0.0.1:${address.port}`
	}

	async close(): Promise<void> {
		this.server.closeAllConnections()
		await new Promise<void>(resolve => this.server.close(() => resolve()))
	}

	private answer(method: string, url: URL, body: Buffer): { status: number, body: Buffer } {
		const reply = (status: number, content: Buffer | string = ''): { status: number, body: Buffer } => ({
			status,
			body: Buffer.from(content),
		})
		const key = decodeURIComponent(url.pathname).slice(`/${this.bucket}/`.length)

		if (method === 'GET' && url.searchParams.has('list-type')) {
			const prefix = url.searchParams.get('prefix') ?? ''
			this.calls.push(`LIST ${prefix}`)
			return this.failing
				? reply(500)
				: reply(200, this.list(prefix, Number(url.searchParams.get('max-keys')), url.searchParams.get('continuation-token') ?? ''))
		}
		if (method === 'POST' && url.searchParams.has('delete')) {
			const keys = [
				...body.toString().matchAll(KEY_RE),
			].map(match => match[1])
			this.calls.push(...keys.map(name => `DELETE ${name}`))
			if (this.failing) {
				return reply(500)
			}
			keys.forEach(name => this.objects.delete(name))
			return reply(200, '<DeleteResult></DeleteResult>')
		}

		this.calls.push(`${method} ${key}`)
		if (this.failing) {
			return reply(500)
		}
		if (method === 'PUT') {
			this.objects.set(key, body)
			return reply(200)
		}
		if (method === 'DELETE') {
			if (this.refusingDelete) {
				return reply(500)
			}
			this.objects.delete(key)
			return reply(204)
		}
		const object = this.objects.get(key)
		return object
			? reply(200, object)
			: reply(404, '<Error><Code>NoSuchKey</Code></Error>')
	}

	private list(prefix: string, maxKeys: number, after: string): string {
		const keys = [
			...this.objects.keys(),
		].filter(key => key.startsWith(prefix) && key > after).sort()
		const page = keys.slice(0, maxKeys)
		const truncated = keys.length > page.length
		return `<ListBucketResult><IsTruncated>${truncated}</IsTruncated>${truncated
			? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>`
			: ''}${page.map(key => `<Contents><Key>${key}</Key></Contents>`).join('')}</ListBucketResult>`
	}
}
