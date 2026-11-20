/**
 * Modules (potato fork): what a connection's module version is and where it came from, its installed package to
 * download, and a package to install. Lets a client carry custom modules (ones the module store can't supply)
 * from one Companion to another along with the connections that use them.
 *
 * Packages are gzipped tars in the layout Companion's "Import module package" takes (one root folder holding
 * companion/manifest.json), so they travel as application/gzip bodies rather than JSON.
 */

import crypto from 'node:crypto'
import path from 'node:path'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi'
import Express from 'express'
import fs from 'fs-extra'
import * as ts from 'tar-stream'
import z from 'zod'
import { ModuleInstanceType } from '@companion-app/shared/Model/Instance.js'
import type { Logger } from '../Log/Controller.js'
import { RestApiError } from '../Service/RestApi/errors.js'
import { requireScopes, type RestApiResponse } from '../Service/RestApi/RestApiAuth.js'
import { createSuccessSchema, errorResponses, successResponse } from '../Service/RestApi/schemas/common.js'
import {
	createRestEndpointSpecFactory,
	mountRestEndpoint,
	registerRestEndpoint,
	type RestEndpointSpec,
} from '../Service/RestApi/typedRoute.js'
import { makeIsLocalClient } from '../UI/TRPC.js'
import { MAX_MODULE_TAR_SIZE } from './Constants.js'
import type { InstanceController } from './Controller.js'
import { ModulePackageError } from './InstalledModulesManager.js'

export const MODULES_API_BASE_PATH = '/modules/v1'
const MODULES_API_TAGS = ['Modules']

const gzipP = promisify(zlib.gzip)

export type ModuleSource = 'builtin' | 'dev' | 'installed'

export interface ModuleVersionLookup {
	name: string
	source: ModuleSource
	/** Its folder on disk */
	basePath: string
}

/** The members of Companion's module services this resource uses (looked up per request) */
export interface ModulesSource {
	getVersion(moduleId: string, versionId: string): ModuleVersionLookup | null
	/** Whether the module store can supply this version (from its cached list) */
	isInStore(moduleId: string, versionId: string): boolean
	installPackage(
		tarGz: Buffer,
		isLocalClient: () => boolean
	): Promise<{ moduleType: string; moduleId: string; versionId: string; installed: boolean }>
}

export function modulesSourceOf(instance: InstanceController): ModulesSource {
	return {
		getVersion(moduleId, versionId) {
			const version = instance.modules.getModuleManifest(ModuleInstanceType.Connection, moduleId, versionId)
			if (!version) return null
			return {
				name: version.display.name,
				source: versionId === 'builtin' ? 'builtin' : versionId === 'dev' ? 'dev' : 'installed',
				basePath: version.basePath,
			}
		},
		isInStore(moduleId, versionId) {
			return !!instance.modulesStore.getCachedModuleVersionInfo(ModuleInstanceType.Connection, moduleId, versionId)
				?.tarUrl
		},
		installPackage: async (tarGz, isLocalClient) =>
			instance.userModulesManager.installModulePackage(tarGz, isLocalClient),
	}
}

type ModulesRestContext = { logger: Logger; source: () => ModulesSource }
const defineModulesEndpointSpec = createRestEndpointSpecFactory<ModulesRestContext>()

const versionParams = z.object({
	moduleId: z.string().min(1).describe('Connection module id, such as "aja-kumo".'),
	versionId: z.string().min(1).describe('Module version id, such as "1.2.0", or "builtin" / "dev".'),
})

const ModuleVersionResponseSchema = z
	.object({
		moduleId: z.string().describe('Connection module id.'),
		versionId: z.string().describe('Module version id.'),
		name: z.string().describe('Display name of the module.'),
		source: z
			.enum(['builtin', 'dev', 'installed'])
			.describe(
				'builtin: shipped with Companion; dev: from the developer modules folder; installed: installed from the store or a package.'
			),
		inStore: z
			.boolean()
			.describe(
				'Whether the module store (as last fetched) offers this version, so another Companion can install it by itself. False for modules imported as packages.'
			),
		packageAvailable: z.boolean().describe('Whether the package endpoint can supply this version (installed ones).'),
	})
	.meta({
		example: {
			moduleId: 'potato-alexa35',
			versionId: '0.3.1',
			name: 'ARRI ALEXA 35',
			source: 'installed',
			inStore: false,
			packageAvailable: true,
		},
	})

const InstallResponseSchema = z
	.object({
		moduleType: z.string().describe('Module type from its manifest, e.g. "connection".'),
		moduleId: z.string().describe('Module id from its manifest.'),
		versionId: z.string().describe('Module version from its manifest.'),
		installed: z.boolean().describe('false: this version was already installed and was left as it is.'),
	})
	.meta({ example: { moduleType: 'connection', moduleId: 'potato-alexa35', versionId: '0.3.1', installed: true } })

const modulesEndpointSpecs: RestEndpointSpec<ModulesRestContext>[] = [
	defineModulesEndpointSpec(
		{
			method: 'get',
			path: '/:moduleId/versions/:versionId',
			scopes: ['connections', 'read'],
			tags: MODULES_API_TAGS,
			summary: 'Get a module version',
			description:
				"Where a connection module version comes from: shipped with Companion, the module store, or a package imported by hand (which another Companion can't fetch by itself).",
			request: { params: versionParams },
			response: {
				status: 200,
				description: 'The module version',
				schema: createSuccessSchema(ModuleVersionResponseSchema),
			},
			errorResponses,
		},
		({ source }) =>
			({ params }) => {
				const modules = source()
				const version = modules.getVersion(params.moduleId, params.versionId)
				if (!version) throw RestApiError.notFound(`Module ${params.moduleId} v${params.versionId} is not installed`)
				return {
					body: successResponse({
						moduleId: params.moduleId,
						versionId: params.versionId,
						name: version.name,
						source: version.source,
						inStore: version.source === 'installed' && modules.isInStore(params.moduleId, params.versionId),
						packageAvailable: version.source === 'installed',
					}),
				}
			}
	),
]

/** A module folder as a package: a gzipped tar with one root folder (pkg/), as Companion's import takes */
export async function packModuleDir(dir: string): Promise<Buffer> {
	const pack = ts.pack()
	const chunks: Buffer[] = []
	pack.on('data', (chunk) => chunks.push(chunk as Buffer))
	const done = new Promise<void>((resolve, reject) => {
		pack.on('end', resolve)
		pack.on('error', reject)
	})
	const add = async (header: Partial<ts.Header> & { name: string }, data: Buffer = Buffer.alloc(0)) =>
		new Promise<void>((resolve, reject) => pack.entry(header, data, (e) => (e ? reject(e) : resolve())))

	await add({ name: 'pkg/', type: 'directory', mode: 0o755 })
	const walk = async (rel: string): Promise<void> => {
		const entries = (await fs.readdir(path.join(dir, rel), { withFileTypes: true })).sort((a, b) =>
			a.name.localeCompare(b.name)
		)
		for (const entry of entries) {
			const relPath = rel ? `${rel}/${entry.name}` : entry.name
			const full = path.join(dir, relPath)
			if (entry.isDirectory()) {
				await add({ name: `pkg/${relPath}/`, type: 'directory', mode: 0o755 })
				await walk(relPath)
			} else if (entry.isFile()) {
				const stat = await fs.stat(full)
				await add({ name: `pkg/${relPath}`, type: 'file', mode: stat.mode & 0o777 }, await fs.readFile(full))
			}
			// Symlinks are left out: an installed module is self-contained
		}
	}
	await walk('')
	pack.finalize()
	await done
	return gzipP(Buffer.concat(chunks))
}

export function createModulesRestApiRouter(logger: Logger, source: () => ModulesSource): Express.Router {
	const modulesRouter = Express.Router()
	const context: ModulesRestContext = { logger: logger.child({ source: 'modules/v1' }), source }

	for (const endpointSpec of modulesEndpointSpecs) {
		mountRestEndpoint(modulesRouter, endpointSpec.createEndpoint(context))
	}

	// The package of an installed version, as application/gzip
	modulesRouter.get(
		'/:moduleId/versions/:versionId/package',
		requireScopes(['connections', 'read']),
		async (req, res: RestApiResponse, next) => {
			try {
				const { moduleId, versionId } = versionParams.parse(req.params)
				const version = source().getVersion(moduleId, versionId)
				if (!version) throw RestApiError.notFound(`Module ${moduleId} v${versionId} is not installed`)
				if (version.source !== 'installed')
					throw RestApiError.conflict(`Module ${moduleId} v${versionId} is ${version.source}: it has no package`)
				const tarGz = await packModuleDir(version.basePath)
				res
					.status(200)
					.set({
						'Content-Type': 'application/gzip',
						'Content-Disposition': `attachment; filename="${moduleId}-${versionId}.tgz"`,
						'X-Content-SHA256': crypto.createHash('sha256').update(tarGz).digest('hex'),
					})
					.send(tarGz)
			} catch (e) {
				next(e instanceof z.ZodError ? RestApiError.badRequest('Invalid path parameters') : e)
			}
		}
	)

	// Install a package (application/gzip body)
	modulesRouter.post(
		'/packages',
		requireScopes(['connections', 'write']),
		Express.raw({
			type: ['application/gzip', 'application/x-gzip', 'application/octet-stream'],
			limit: MAX_MODULE_TAR_SIZE,
		}),
		async (req, res: RestApiResponse, next) => {
			try {
				if (!Buffer.isBuffer(req.body) || req.body.length === 0)
					throw RestApiError.badRequest('Send the module package as an application/gzip body')
				const result = await source().installPackage(req.body, makeIsLocalClient(req.ip))
				context.logger.info(
					`Module ${result.moduleId} v${result.versionId} ${result.installed ? 'installed' : 'already installed'}`
				)
				res.status(result.installed ? 201 : 200).json(successResponse(InstallResponseSchema.parse(result)))
			} catch (e) {
				if (e instanceof ModulePackageError)
					next(e.code === 'forbidden' ? RestApiError.forbidden(e.message) : RestApiError.unprocessable(e.message))
				else next(e)
			}
		}
	)

	const router = Express.Router()
	router.use(MODULES_API_BASE_PATH, modulesRouter)
	return router
}

export function registerModulesPaths(registry: OpenAPIRegistry): void {
	for (const endpointSpec of modulesEndpointSpecs) {
		registerRestEndpoint(registry, MODULES_API_BASE_PATH, endpointSpec.contract)
	}
	registry.registerPath({
		method: 'get',
		path: `${MODULES_API_BASE_PATH}/{moduleId}/versions/{versionId}/package`,
		tags: MODULES_API_TAGS,
		summary: 'Download a module package',
		description:
			'The installed package of a module version, as a gzipped tar Companion can import. X-Content-SHA256 holds its hash. Builtin and dev modules have none (409).',
		security: [{ bearerAuth: ['connections', 'read'] }],
		request: { params: versionParams },
		responses: {
			200: {
				description: 'The package',
				content: { 'application/gzip': { schema: z.string().meta({ format: 'binary' }) } },
			},
			409: { description: 'Builtin or dev module: no package' },
			...errorResponses,
		},
	})
	registry.registerPath({
		method: 'post',
		path: `${MODULES_API_BASE_PATH}/packages`,
		tags: MODULES_API_TAGS,
		summary: 'Install a module package',
		description:
			'Install a connection module from its package (a gzipped tar with companion/manifest.json), as "Import module package" in the UI does. Only accepted from the local machine unless Companion runs with --enable-restricted-modules. A version already installed is left as it is (200, installed false).',
		security: [{ bearerAuth: ['connections', 'write'] }],
		request: {
			body: {
				content: { 'application/gzip': { schema: z.string().meta({ format: 'binary' }) } },
				required: true,
			},
		},
		responses: {
			201: {
				description: 'Installed',
				content: { 'application/json': { schema: createSuccessSchema(InstallResponseSchema) } },
			},
			200: {
				description: 'Already installed',
				content: { 'application/json': { schema: createSuccessSchema(InstallResponseSchema) } },
			},
			422: { description: 'Not a valid module package' },
			...errorResponses,
		},
	})
}
