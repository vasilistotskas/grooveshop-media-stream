import type { MockedObject } from 'vitest'
import type { ImageProcessingContext, ImageProcessingParams } from '#microservice/API/types/image-source.types'
import { Test, TestingModule } from '@nestjs/testing'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RequestValidatorService } from '#microservice/API/services/request-validator.service'
import { InvalidRequestError } from '#microservice/common/errors/media-stream.errors'
import { ResourceValidationService } from '#microservice/Validation/services/resource-validation.service'
import { SecurityCheckerService } from '#microservice/Validation/services/security-checker.service'

function createContext(params: ImageProcessingParams): ImageProcessingContext {
	return {
		source: {
			name: 'test-source',
			urlPattern: '{baseUrl}/{imagePath}',
			routePattern: ':imagePath+',
			routeParams: Object.keys(params),
		},
		params,
		correlationId: 'test-correlation-id',
	}
}

describe('requestValidatorService', () => {
	let service: RequestValidatorService
	let resourceValidation: MockedObject<ResourceValidationService>
	let checker: MockedObject<SecurityCheckerService>

	beforeEach(async () => {
		const module: TestingModule = await Test.createTestingModule({
			providers: [
				RequestValidatorService,
				{
					provide: ResourceValidationService,
					useValue: {
						validateUrl: vi.fn().mockReturnValue(true),
					},
				},
				{
					provide: SecurityCheckerService,
					useValue: {
						checkForMaliciousContent: vi.fn().mockReturnValue(false),
					},
				},
			],
		}).compile()

		service = module.get(RequestValidatorService)
		resourceValidation = module.get(ResourceValidationService)
		checker = module.get(SecurityCheckerService)
	})

	describe('validateRequest', () => {
		it('should pass a clean request', () => {
			expect(() => service.validateRequest(createContext({
				imagePath: 'blog/cover.jpg',
				width: '800',
				height: '600',
				quality: '80',
				trimThreshold: '5',
			}))).not.toThrow()
		})

		it('should run the security checker on every string param', () => {
			service.validateRequest(createContext({ imagePath: 'a.jpg', width: '10' }))
			expect(checker.checkForMaliciousContent).toHaveBeenCalledWith('a.jpg')
			expect(checker.checkForMaliciousContent).toHaveBeenCalledWith('10')
		})

		it('should reject when a param is flagged as malicious', () => {
			checker.checkForMaliciousContent.mockReturnValue(true)

			expect(() => service.validateRequest(createContext({ imagePath: '../etc/passwd' })))
				.toThrow(InvalidRequestError)
		})

		it.each([
			['width', 'abc'],
			['height', '-5'],
			['width', '9999999'],
			['quality', '0'],
			['quality', '101'],
			['trimThreshold', '101'],
		])('should reject invalid numeric param %s=%s', (key, value) => {
			expect(() => service.validateRequest(createContext({ [key]: value })))
				.toThrow(InvalidRequestError)
		})

		it('should allow zero width/height (use-original-dimensions contract)', () => {
			expect(() => service.validateRequest(createContext({ width: '0', height: '0' }))).not.toThrow()
		})

		it('should allow missing optional numeric params', () => {
			expect(() => service.validateRequest(createContext({ imagePath: 'a.jpg' }))).not.toThrow()
		})

		it('should reject a resize target above the total pixel budget even when each axis is in range', () => {
			expect(() => service.validateRequest(createContext({ width: '8192', height: '8192' })))
				.toThrow(InvalidRequestError)
		})

		it('should accept a resize target exactly at the total pixel budget', () => {
			expect(() => service.validateRequest(createContext({ width: '7680', height: '4320' }))).not.toThrow()
		})

		it('should not count a zero axis against the pixel budget', () => {
			expect(() => service.validateRequest(createContext({ width: '8192', height: '0' }))).not.toThrow()
		})

		it.each([
			['width', 'null'],
			['height', 'null'],
			['quality', 'null'],
			['trimThreshold', 'null'],
		])('rejects the literal string "null" for numeric param %s', (key, value) => {
			expect(() => service.validateRequest(createContext({ [key]: value })))
				.toThrow(InvalidRequestError)
		})

		it.each([
			['fit', 'null'],
			['fit', 'banana'],
			['position', 'null'],
			['position', 'url(javascript:1)'],
			['format', 'null'],
			['format', 'exe'],
		])('rejects invalid enum param %s=%s with 400 instead of letting Sharp 500', (key, value) => {
			expect(() => service.validateRequest(createContext({ [key]: value })))
				.toThrow(InvalidRequestError)
		})

		it.each([
			['fit', 'cover'],
			['position', 'attention'],
			['format', 'avif'],
		])('accepts valid enum param %s=%s', (key, value) => {
			expect(() => service.validateRequest(createContext({ [key]: value }))).not.toThrow()
		})

		it.each([
			['acme'],
			['tenant_1'],
			['_private'],
		])('accepts a valid tenantSchema %s', (tenantSchema) => {
			expect(() => service.validateRequest(createContext({ tenantSchema }))).not.toThrow()
		})

		it.each(['eIiZ-JHL5aw', 'a--b_c-d-e1', '___________'])('accepts a YouTube video id %s', (videoId) => {
			expect(() => service.validateRequest(createContext({ videoId }))).not.toThrow()
		})

		it.each([
			'short',
			'twelve-chars',
			'../../../etc',
			'eIiZ-JHL5a?',
			'eIiZ-JHL5a/',
		])('rejects %s as a YouTube video id', (videoId) => {
			expect(() => service.validateRequest(createContext({ videoId }))).toThrow(InvalidRequestError)
		})

		it.each([
			['Acme'],
			['tenant-1'],
			['1tenant'],
			[
				'a'.repeat(64),
			],
		])('rejects an invalid tenantSchema %s', (tenantSchema) => {
			expect(() => service.validateRequest(createContext({ tenantSchema })))
				.toThrow(InvalidRequestError)
		})
	})

	describe('validateProfilePhotoAddress', () => {
		const ROUTE = '/media_stream-image/media/acme/uploads/'
		const REST = '/64/64/contain/center/transparent/0/80.webp'

		function validate(sent: string, imagePath: string): void {
			service.validateProfilePhotoAddress(`${ROUTE}${sent}${REST}`, createContext({ tenantSchema: 'acme', imagePath }))
		}

		it.each([
			['users/a.png', 'users/a.png'],
			['users/sub/a_1-2.webp', 'users/sub/a_1-2.webp'],
			['users/%CF%86%CF%89%CF%84%CF%8C%20(1).png', 'users/φωτό (1).png'],
		])('accepts a profile photo at its address, %s', (sent, imagePath) => {
			expect(() => validate(sent, imagePath)).not.toThrow()
		})

		it.each([
			['/users/a.png', '/users/a.png'],
			['users//a.png', 'users//a.png'],
			['./users/a.png', './users/a.png'],
			['users/./a.png', 'users/./a.png'],
			['users/a.png/', 'users/a.png/'],
			['users/a.png/.', 'users/a.png/.'],
			['users%2Fa.png', 'users/a.png'],
			['users%252Fa.png', 'users/a.png'],
			['%75sers/a.png', 'users/a.png'],
			['users/%cf%86.png', 'users/φ.png'],
		])('refuses any other spelling of it, %s', (sent, imagePath) => {
			expect(() => validate(sent, imagePath)).toThrow(InvalidRequestError)
		})

		it('refuses it under another spelling of the route or the tenant', () => {
			const context = createContext({ tenantSchema: 'acme', imagePath: 'users/a.png' })

			for (const start of ['/media_stream-image/media%2Facme/uploads/', '/media_stream-image/media/%61cme/uploads/', '/media_stream-image/media/acme/uploads%2F']) {
				expect(() => service.validateProfilePhotoAddress(`${start}users/a.png${REST}`, context)).toThrow(InvalidRequestError)
			}
		})

		it.each([
			['products//a.png', 'products//a.png'],
			['products%2Fa.png', 'products/a.png'],
			['blog/%25CF%2586.png', 'blog/φ.png'],
			['users2//a.png', 'users2//a.png'],
		])('leaves every other image all its spellings, %s', (sent, imagePath) => {
			expect(() => validate(sent, imagePath)).not.toThrow()
		})

		it('leaves the sources without a tenant alone', () => {
			expect(() => service.validateProfilePhotoAddress('/media_stream-image/static/images/users/64', createContext({ image: 'users' }))).not.toThrow()
		})
	})

	describe('validateUrl', () => {
		it('should pass URLs the resource validator accepts', () => {
			expect(() => service.validateUrl('http://backend:8000/a.jpg', 'cid')).not.toThrow()
		})

		it('should reject URLs the resource validator refuses', () => {
			resourceValidation.validateUrl.mockReturnValue(false)

			expect(() => service.validateUrl('javascript:alert(1)', 'cid')).toThrow(InvalidRequestError)
		})
	})
})
