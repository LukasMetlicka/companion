import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi'
import express from 'express'
import type { Logger } from '../Log/Controller.js'
import type { InstanceConfigStore } from './ConfigStore.js'
import { createConnectionImportRouter, registerConnectionImportPaths } from './Connection/ConnectionImportRestApi.js'
import { ConnectionOperations } from './Connection/ConnectionOperations.js'
import {
	CONNECTIONS_API_BASE_PATH,
	createConnectionsRouter,
	registerConnectionPaths,
} from './Connection/ConnectionsRestApi.js'
import type { InstanceController } from './Controller.js'
import { createDefinitionsRestApiRouter, registerDefinitionsPaths } from './DefinitionsRestApi.js'
import { createModulesRestApiRouter, modulesSourceOf, registerModulesPaths } from './ModulesRestApi.js'

export function createInstanceRestApiRouter(
	logger: Logger,
	instanceController: InstanceController,
	configStore: InstanceConfigStore
): express.Router {
	const router = express.Router()

	router.use(
		CONNECTIONS_API_BASE_PATH,
		createConnectionImportRouter(
			logger.child({ source: 'connection/v1' }),
			new ConnectionOperations({ logger, instanceController, configStore })
		)
	)
	router.use(
		CONNECTIONS_API_BASE_PATH,
		createConnectionsRouter(logger.child({ source: 'connection/v1' }), instanceController, configStore)
	)
	router.use(createDefinitionsRestApiRouter(logger, instanceController.definitions))
	router.use(createModulesRestApiRouter(logger, () => modulesSourceOf(instanceController)))

	return router
}

export function registerInstanceRestApiPaths(registry: OpenAPIRegistry): void {
	registerConnectionPaths(registry)
	registerConnectionImportPaths(registry)
	registerDefinitionsPaths(registry)
	registerModulesPaths(registry)
}
