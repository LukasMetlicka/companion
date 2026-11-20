import express from 'express'
import supertest from 'supertest'
import { beforeEach, describe, expect, test } from 'vitest'
import {
	createConnectionImportRouter,
	type ConnectionImportOperations,
} from '../../../lib/Instance/Connection/ConnectionImportRestApi.js'
import { ConnectionOperationError } from '../../../lib/Instance/Connection/ConnectionOperations.js'
import { CONNECTIONS_API_BASE_PATH } from '../../../lib/Instance/Connection/ConnectionsRestApi.js'
import { REST_API_BASE_PATH } from '../../../lib/Service/RestApi/constants.js'
import { createRestApiRouter } from '../../../lib/Service/RestApi/RestApiRouter.js'
import {
	createTestEnabledUserConfig,
	createTestRestApiResources,
	createTestTokenStore,
} from '../../Service/RestApi/RestApiTestHelpers.js'

const { store: tokenStore, mint } = createTestTokenStore()
const tokens = { read: mint(['connections', 'read']), write: mint(['connections', 'write']) }
const IMPORT_PATH = `${REST_API_BASE_PATH}${CONNECTIONS_API_BASE_PATH}/import`

let calls: { op: string; input: unknown }[] = []
const operations: ConnectionImportOperations = {
	createConnection: async (input) => {
		if (input.moduleId === 'unknown-module')
			throw new ConnectionOperationError('invalid_input', 'Unknown module id: "unknown-module"')
		calls.push({ op: 'create', input })
		return 'new-id'
	},
	setConnectionConfig: async (input) => {
		calls.push({ op: 'config', input })
	},
}

const app = express()
app.use(express.json())
app.use(
	REST_API_BASE_PATH,
	createRestApiRouter(
		createTestRestApiResources({
			instance: {
				createRestApiRouter: (logger) =>
					express.Router().use(CONNECTIONS_API_BASE_PATH, createConnectionImportRouter(logger, operations)),
			},
		}),
		createTestEnabledUserConfig(),
		tokenStore,
		{ appVersion: '5.0.0-test' }
	)
)

const post = (body: unknown, token = tokens.write) =>
	supertest(app)
		.post(IMPORT_PATH)
		.set('Authorization', `Bearer ${token}`)
		.send(body as object)

beforeEach(() => {
	calls = []
})

describe('POST /connections/v1/import', () => {
	test('needs connections + write', async () => {
		expect((await post({ moduleId: 'aja-kumo', label: 'kumo' }, tokens.read)).status).toBe(403)
	})

	test('creates it disabled, stores the settings as given, then enables it', async () => {
		const res = await post({
			moduleId: 'aja-kumo',
			label: 'kumo38',
			versionId: '2.1.0',
			config: { host: '10.0.0.38', legacy_field: 1 },
			secrets: { password: 'x' },
		})
		expect(res.status).toBe(201)
		expect(res.body).toEqual({ data: { id: 'new-id' } })
		expect(res.headers.location).toBe(`${REST_API_BASE_PATH}${CONNECTIONS_API_BASE_PATH}/new-id`)
		expect(calls).toEqual([
			{
				op: 'create',
				input: { moduleId: 'aja-kumo', label: 'kumo38', versionId: '2.1.0', updatePolicy: 'stable', disabled: true },
			},
			{
				op: 'config',
				input: {
					connectionId: 'new-id',
					config: { host: '10.0.0.38', legacy_field: 1 },
					secrets: { password: 'x' },
					enabled: true,
					patchConfig: false,
					patchSecrets: false,
				},
			},
		])
	})

	test('stays disabled when asked', async () => {
		await post({ moduleId: 'aja-kumo', label: 'kumo38', disabled: true })
		expect(calls[1].input).toMatchObject({ enabled: false, config: {}, secrets: {} })
	})

	test('400 for an unknown module, nothing configured', async () => {
		const res = await post({ moduleId: 'unknown-module', label: 'x' })
		expect(res.status).toBe(400)
		expect(res.body.error.message).toContain('Unknown module id')
		expect(calls).toEqual([])
	})

	test('400 for unknown fields', async () => {
		expect((await post({ moduleId: 'aja-kumo', label: 'x', host: '1.2.3.4' })).status).toBe(400)
	})
})
