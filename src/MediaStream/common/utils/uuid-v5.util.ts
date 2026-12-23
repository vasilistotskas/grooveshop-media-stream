import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'

const NAMESPACE_URL = '6ba7b811-9dad-11d1-80b4-00c04fd430c8'

const DASH_RE = /-/g

/** A name-based UUID (RFC 9562, version 5): the same name always gives the same id. */
export function generateUUIDv5(name: string, namespace: string = NAMESPACE_URL): string {
	const ns = Buffer.from(namespace.replace(DASH_RE, ''), 'hex')
	const hash = createHash('sha1').update(Buffer.concat([
		ns,
		Buffer.from(name),
	])).digest()

	hash[6] = (hash[6] & 0x0F) | 0x50
	hash[8] = (hash[8] & 0x3F) | 0x80

	const hex = hash.subarray(0, 16).toString('hex')
	return (
		`${hex.substring(0, 8)}-`
		+ `${hex.substring(8, 12)}-`
		+ `${hex.substring(12, 16)}-`
		+ `${hex.substring(16, 20)}-`
		+ `${hex.substring(20)}`
	)
}
