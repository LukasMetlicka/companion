import crypto from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import zlib from 'node:zlib'
import express from 'express'
import fs from 'fs-extra'
import supertest from 'supertest'
import * as ts from 'tar-stream'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { ModulePackageError } from '../../lib/Instance/InstalledModulesManager.js'
import {
	createModulesRestApiRouter,
	MODULES_API_BASE_PATH,
	packModuleDir,
	type ModulesSource,
	type ModuleVersionLookup,
} from '../../lib/Instance/ModulesRestApi.js'
import { REST_API_BASE_PATH } from '../../lib/Service/RestApi/constants.js'
import { createRestApiRouter } from '../../lib/Service/RestApi/RestApiRouter.js'
import {
	createTestEnabledUserConfig,
	createTestRestApiResources,
	createTestTokenStore,
} from '../Service/RestApi/RestApiTestHelpers.js'

const { store: tokenStore, mint } = createTestTokenStore()
const tokens = {
	read: mint(['read']),
	connectionsRead: mint(['connections', 'read']),
	connectionsWrite: mint(['connections', 'write']),
}

const MODULES_PATH = `${REST_API_BASE_PATH}${MODULES_API_BASE_PATH}`

let moduleDir: string
const installedPackages: Buffer[] = []
let remoteRefused = false

function createSource(): ModulesSource {
	const versions: Record<string, ModuleVersionLookup> = {
		'potato-alexa35@0.3.1': { name: 'ARRI ALEXA 35', source: 'installed', basePath: moduleDir },
		'aja-kumo@2.1.0': { name: 'AJA KUMO', source: 'installed', basePath: moduleDir },
		'generic-http@builtin': { name: 'Generic HTTP', source: 'builtin', basePath: moduleDir },
	}
	return {
		getVersion: (moduleId, versionId) => versions[`${moduleId}@${versionId}`] ?? null,
		isInStore: (moduleId) => moduleId === 'aja-kumo',
		installPackage: async (tarGz, isLocalClient) => {
			if (remoteRefused || !isLocalClient()) throw new ModulePackageError('forbidden', 'Only from the local machine')
			if (tarGz[0] !== 0x1f) throw new ModulePackageError('invalid', 'Not a gzipped module package')
			installedPackages.push(tarGz)
			return { moduleType: 'connection', moduleId: 'potato-alexa35', versionId: '0.3.1', installed: true }
		},
	}
}

function createApp(): express.Express {
	const restApiRouter = createRestApiRouter(
		createTestRestApiResources({
			instance: { createRestApiRouter: (logger) => createModulesRestApiRouter(logger, createSource) },
		}),
		createTestEnabledUserConfig(),
		tokenStore,
		{ appVersion: '5.0.0-test' }
	)
	const app = express()
	app.use(express.json())
	app.use(REST_API_BASE_PATH, restApiRouter)
	return app
}

/** Each entry of a package: its name, and its text for files */
async function listPackage(tarGz: Buffer): Promise<{ name: string; type: string; text?: string }[]> {
	const entries: { name: string; type: string; text?: string }[] = []
	const extract = ts.extract()
	extract.on('entry', (header, stream, next) => {
		const chunks: Buffer[] = []
		stream.on('data', (c) => chunks.push(c as Buffer))
		stream.on('end', () => {
			entries.push({
				name: header.name,
				type: header.type ?? 'file',
				...(header.type === 'file' ? { text: Buffer.concat(chunks).toString('utf8') } : {}),
			})
			next()
		})
	})
	await new Promise<void>((resolve, reject) => {
		extract.on('finish', resolve)
		extract.on('error', reject)
		Readable.from(zlib.gunzipSync(tarGz)).pipe(extract)
	})
	return entries
}

beforeAll(async () => {
	moduleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'modules-rest-'))
	await fs.outputFile(path.join(moduleDir, 'companion/manifest.json'), JSON.stringify({ id: 'potato-alexa35' }))
	await fs.outputFile(path.join(moduleDir, 'dist/main.js'), 'console.log("hi")')
})

afterAll(async () => {
	await fs.rm(moduleDir, { recursive: true, force: true })
})

describe('Modules REST API', () => {
	const app = createApp()
	const get = (p: string, token = tokens.connectionsRead) =>
		supertest(app).get(`${MODULES_PATH}${p}`).set('Authorization', `Bearer ${token}`)

	describe('auth', () => {
		test('needs the connections scope', async () => {
			expect((await get('/potato-alexa35/versions/0.3.1', tokens.read)).status).toBe(403)
			expect((await supertest(app).get(`${MODULES_PATH}/potato-alexa35/versions/0.3.1`)).status).toBe(401)
		})

		test('installing needs connections + write', async () => {
			const res = await supertest(app)
				.post(`${MODULES_PATH}/packages`)
				.set('Authorization', `Bearer ${tokens.connectionsRead}`)
				.set('Content-Type', 'application/gzip')
				.send(zlib.gzipSync('x'))
			expect(res.status).toBe(403)
		})
	})

	describe('GET /:moduleId/versions/:versionId', () => {
		test('a package imported by hand is not in the store', async () => {
			const res = await get('/potato-alexa35/versions/0.3.1')
			expect(res.status).toBe(200)
			expect(res.body.data).toEqual({
				moduleId: 'potato-alexa35',
				versionId: '0.3.1',
				name: 'ARRI ALEXA 35',
				source: 'installed',
				inStore: false,
				packageAvailable: true,
			})
		})

		test('a store module says so', async () => {
			expect((await get('/aja-kumo/versions/2.1.0')).body.data).toMatchObject({ inStore: true })
		})

		test('a builtin module has no package', async () => {
			expect((await get('/generic-http/versions/builtin')).body.data).toMatchObject({
				source: 'builtin',
				inStore: false,
				packageAvailable: false,
			})
		})

		test('404 for a version that is not installed', async () => {
			expect((await get('/potato-alexa35/versions/9.9.9')).status).toBe(404)
		})
	})

	describe('GET /:moduleId/versions/:versionId/package', () => {
		test('returns the module folder as a package Companion can import', async () => {
			const res = await get('/potato-alexa35/versions/0.3.1/package')
				.buffer(true)
				.parse((r, cb) => {
					const chunks: Buffer[] = []
					r.on('data', (c: Buffer) => chunks.push(c))
					r.on('end', () => cb(null, Buffer.concat(chunks)))
				})
			expect(res.status).toBe(200)
			expect(res.headers['content-type']).toBe('application/gzip')
			const body = res.body as Buffer
			expect(res.headers['x-content-sha256']).toBe(crypto.createHash('sha256').update(body).digest('hex'))

			const entries = await listPackage(body)
			// The first entry is the root folder: Companion strips it when it extracts
			expect(entries[0]).toEqual({ name: 'pkg/', type: 'directory' })
			expect(entries.find((e) => e.name === 'pkg/companion/manifest.json')?.text).toBe('{"id":"potato-alexa35"}')
			expect(entries.map((e) => e.name)).toContain('pkg/dist/main.js')
		})

		test('409 for a builtin module', async () => {
			expect((await get('/generic-http/versions/builtin/package')).status).toBe(409)
		})

		test('404 for a version that is not installed', async () => {
			expect((await get('/potato-alexa35/versions/9.9.9/package')).status).toBe(404)
		})
	})

	describe('POST /packages', () => {
		const post = (body: Buffer, type = 'application/gzip') =>
			supertest(app)
				.post(`${MODULES_PATH}/packages`)
				.set('Authorization', `Bearer ${tokens.connectionsWrite}`)
				.set('Content-Type', type)
				.send(body)

		test('installs a package', async () => {
			const tarGz = await packModuleDir(moduleDir)
			const res = await post(tarGz)
			expect(res.status).toBe(201)
			expect(res.body.data).toEqual({
				moduleType: 'connection',
				moduleId: 'potato-alexa35',
				versionId: '0.3.1',
				installed: true,
			})
			expect(installedPackages.at(-1)?.equals(tarGz)).toBe(true)
		})

		test('422 for something that is not a package', async () => {
			expect((await post(Buffer.from('nope'), 'application/octet-stream')).status).toBe(422)
		})

		test('400 without a gzip body', async () => {
			const res = await supertest(app)
				.post(`${MODULES_PATH}/packages`)
				.set('Authorization', `Bearer ${tokens.connectionsWrite}`)
				.send({ tarGz: 'abc' })
			expect(res.status).toBe(400)
		})

		test('403 where custom modules are refused', async () => {
			remoteRefused = true
			try {
				expect((await post(zlib.gzipSync('x'))).status).toBe(403)
			} finally {
				remoteRefused = false
			}
		})
	})
})
