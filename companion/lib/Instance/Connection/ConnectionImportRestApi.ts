/**
 * Connection import (potato fork): create a connection with the settings another Companion had for it, in one
 * step. Unlike create-then-PATCH, the config is stored as given, as Companion's own config import does: it came
 * from the same module, and the module doesn't need to be running (or even installed yet) to take it. The
 * connection starts once its settings are in place, so it never runs with an empty config.
 */

import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi'
import Express from 'express'
import z from 'zod'
import { InstanceVersionUpdatePolicy } from '@companion-app/shared/Model/Instance.js'
import type { Logger } from '../../Log/Controller.js'
import { REST_API_BASE_PATH } from '../../Service/RestApi/constants.js'
import { RestApiError } from '../../Service/RestApi/errors.js'
import { createSuccessSchema, errorResponses, successResponse } from '../../Service/RestApi/schemas/common.js'
import {
	createRestEndpointSpecFactory,
	mountRestEndpoint,
	registerRestEndpoint,
	type RestEndpointSpec,
} from '../../Service/RestApi/typedRoute.js'
import { ConnectionOperationError, type ConnectionOperations } from './ConnectionOperations.js'
import { CONNECTIONS_API_BASE_PATH } from './ConnectionsRestApi.js'

/** The members of ConnectionOperations this resource uses */
export type ConnectionImportOperations = Pick<ConnectionOperations, 'createConnection' | 'setConnectionConfig'>

type ConnectionImportContext = { logger: Logger; operations: ConnectionImportOperations }
const defineImportEndpointSpec = createRestEndpointSpecFactory<ConnectionImportContext>()

export const ConnectionImportBodySchema = z
	.object({
		moduleId: z.string().min(1).describe('Connection module id, such as "aja-kumo".').meta({ example: 'aja-kumo' }),
		label: z.string().min(1).describe('Display name for the new connection.').meta({ example: 'kumo38' }),
		versionId: z
			.string()
			.min(1)
			.nullable()
			.default(null)
			.describe(
				'Module version to use. Null: the newest compatible stable version. If it is not installed, Companion queues installation from the module store.'
			)
			.meta({ example: '2.1.0' }),
		updatePolicy: z
			.enum(InstanceVersionUpdatePolicy)
			.default(InstanceVersionUpdatePolicy.Stable)
			.describe('Module version update policy.'),
		disabled: z.boolean().default(false).describe('Create it disabled.'),
		config: z
			.record(z.string(), z.unknown())
			.default({})
			.describe('Connection config, stored as given (not checked against the module).')
			.meta({ example: { host: '10.0.0.38' } }),
		secrets: z
			.record(z.string(), z.unknown())
			.default({})
			.describe('Secret config values, stored as given.')
			.meta({ example: {} }),
	})
	.strict()

const ConnectionImportResponseSchema = z
	.object({ id: z.string().describe('Id of the new connection.') })
	.meta({ example: { id: 'KJA1isEECHRDBTFjx-7tf' } })

const importEndpointSpecs: RestEndpointSpec<ConnectionImportContext>[] = [
	defineImportEndpointSpec(
		{
			method: 'post',
			path: '/import',
			scopes: ['connections', 'write'],
			tags: ['Connections'],
			summary: 'Import a connection',
			description:
				"Create a connection with its settings from another Companion, in one step. The config and secrets are stored as given (as Companion's config import does), so the module needn't be running; the connection starts once they are in place unless it is created disabled.",
			request: { body: ConnectionImportBodySchema },
			response: {
				status: 201,
				description: 'Connection created',
				schema: createSuccessSchema(ConnectionImportResponseSchema),
			},
			errorResponses,
		},
		({ logger, operations }) =>
			async ({ body }) => {
				try {
					const id = await operations.createConnection({
						moduleId: body.moduleId,
						label: body.label,
						versionId: body.versionId,
						updatePolicy: body.updatePolicy,
						disabled: true,
					})
					await operations.setConnectionConfig({
						connectionId: id,
						config: body.config,
						secrets: body.secrets,
						enabled: !body.disabled,
						patchConfig: false,
						patchSecrets: false,
					})
					logger.info(`Imported connection "${body.label}" (${id})`)
					return {
						status: 201,
						location: `${REST_API_BASE_PATH}${CONNECTIONS_API_BASE_PATH}/${id}`,
						body: successResponse({ id }),
					}
				} catch (e) {
					if (!(e instanceof ConnectionOperationError)) throw e
					if (e.code === 'not_found') throw RestApiError.notFound(e.message)
					if (e.code === 'conflict') throw RestApiError.conflict(e.message)
					if (e.code === 'forbidden') throw RestApiError.forbidden(e.message)
					throw RestApiError.badRequest(e.message, e.details)
				}
			}
	),
]

/** Mounted at the connections base path, ahead of upstream's connections router */
export function createConnectionImportRouter(logger: Logger, operations: ConnectionImportOperations): Express.Router {
	const router = Express.Router()
	for (const spec of importEndpointSpecs) mountRestEndpoint(router, spec.createEndpoint({ logger, operations }))
	return router
}

export function registerConnectionImportPaths(registry: OpenAPIRegistry): void {
	for (const spec of importEndpointSpecs) registerRestEndpoint(registry, CONNECTIONS_API_BASE_PATH, spec.contract)
}
