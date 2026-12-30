import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import {
	agentsList,
	agentsRetrieve,
	artifactsList,
	artifactsRetrieve,
	automationsList,
	automationsRetrieve,
	CheckfuFetchError,
	createFetchClient,
	environmentsList,
	environmentsRetrieve,
	filesRetrieve,
	memoryStoresList,
	memoryStoresRetrieve,
	sessionsRetrieve,
	vaultsCredentialsList,
	vaultsCredentialsRetrieve,
	vaultsList,
	vaultsRetrieve,
} from "@checkfu/sdk/fetch"
import type { FetchResult } from "@checkfu/sdk/fetch"
import type {
	JsonAgent,
	JsonArtifact,
	JsonAutomation,
	JsonEnvironment,
	JsonMemoryStore,
	JsonSession,
} from "@checkfu/sdk/client"
import { dashboardFetch } from "./dashboard-fetch.ts"

export { CheckfuFetchError as ApiError }

export const isWriteConflict = (error: unknown): error is CheckfuFetchError =>
	error instanceof CheckfuFetchError &&
	error.status === 409 &&
	error.code !== ERROR_CODES.resourceArchived

const request = createFetchClient({ fetch: dashboardFetch })
export { request as apiRequest }

type RunPage = FetchResult<"automations.runs.list">
export type JsonAutomationRun = RunPage["data"][number]
export type EventPage = FetchResult<"sessions.events.list">
export type { JsonSessionOutputs } from "./session-details-api.ts"
export type { JsonWebhook, JsonWebhookDelivery } from "./webhooks-api.ts"

export const isArchived = (value: unknown): boolean =>
	typeof value === "object" &&
	value !== null &&
	"archived_at" in value &&
	value.archived_at !== null

export const newIdempotencyKey = (): string => crypto.randomUUID()

const newestFirst = (page: string | undefined) => ({
	limit: 100,
	order: "desc" as const,
	...(page === undefined ? {} : { page }),
})
const catalogPage = (page: string | undefined, includeArchived: boolean, name?: string) => ({
	...newestFirst(page),
	...(includeArchived ? { include_archived: true } : {}),
	...(name === undefined ? {} : { name }),
})

export const withSignal = (signal: AbortSignal | undefined) =>
	signal === undefined ? {} : { signal }

const retrieveAgent = (
	agent_id: string,
	options?: { readonly version?: number | undefined; readonly signal?: AbortSignal },
): Promise<JsonAgent> =>
	request(agentsRetrieve, {
		path: { agent_id },
		...(options?.version === undefined ? {} : { query: { version: options.version } }),
		...withSignal(options?.signal),
	})
const retrieveEnvironment = (
	environment_id: string,
	signal?: AbortSignal,
): Promise<JsonEnvironment> =>
	request(environmentsRetrieve, {
		path: { environment_id },
		...withSignal(signal),
	})
const retrieveAutomation = (automation_id: string, signal?: AbortSignal): Promise<JsonAutomation> =>
	request(automationsRetrieve, {
		path: { automation_id },
		...withSignal(signal),
	})
const retrieveSession = (session_id: string, signal?: AbortSignal): Promise<JsonSession> =>
	request(sessionsRetrieve, {
		path: { session_id },
		...withSignal(signal),
	})

export type JsonMemoryEntry = FetchResult<"memoryStores.memories.list">["data"][number]

const retrieveMemoryStore = (
	memory_store_id: string,
	signal?: AbortSignal,
): Promise<JsonMemoryStore> =>
	request(memoryStoresRetrieve, { path: { memory_store_id }, ...withSignal(signal) })
const retrieveVault = (vault_id: string, signal?: AbortSignal) =>
	request(vaultsRetrieve, { path: { vault_id }, ...withSignal(signal) })
const retrieveCredential = (vault_id: string, credential_id: string, signal?: AbortSignal) =>
	request(vaultsCredentialsRetrieve, {
		path: { vault_id, credential_id },
		...withSignal(signal),
	})
const vaults = {
	list: (token?: string, signal?: AbortSignal, includeArchived = false) =>
		request(vaultsList, {
			query: catalogPage(token, includeArchived),
			...withSignal(signal),
		}),
	retrieve: retrieveVault,
	credentials: {
		list: (vault_id: string, includeArchived: boolean, token?: string, signal?: AbortSignal) =>
			request(vaultsCredentialsList, {
				path: { vault_id },
				query: catalogPage(token, includeArchived),
				...withSignal(signal),
			}),
		retrieve: retrieveCredential,
	},
}

export const checkfu = {
	files: {
		retrieve: (file_id: string, signal?: AbortSignal) =>
			request(filesRetrieve, { path: { file_id }, ...withSignal(signal) }),
	},
	agents: {
		list: (page?: string, signal?: AbortSignal, includeArchived = false, name?: string) =>
			request(agentsList, {
				query: catalogPage(page, includeArchived, name),
				...withSignal(signal),
			}),
		retrieve: retrieveAgent,
	},
	environments: {
		list: (page?: string, signal?: AbortSignal, includeArchived = false, name?: string) =>
			request(environmentsList, {
				query: catalogPage(page, includeArchived, name),
				...withSignal(signal),
			}),
		retrieve: retrieveEnvironment,
	},
	automations: {
		list: (page?: string, signal?: AbortSignal, includeArchived = false, name?: string) =>
			request(automationsList, {
				query: catalogPage(page, includeArchived, name),
				...withSignal(signal),
			}),
		retrieve: retrieveAutomation,
	},
	vaults,
	sessions: {
		retrieve: retrieveSession,
	},
	memoryStores: {
		list: (page?: string, signal?: AbortSignal, includeArchived = false) =>
			request(memoryStoresList, {
				query: catalogPage(page, includeArchived),
				...withSignal(signal),
			}),
		retrieve: retrieveMemoryStore,
	},
	artifacts: {
		list: (page?: string, signal?: AbortSignal, name?: string) =>
			request(artifactsList, { query: catalogPage(page, false, name), ...withSignal(signal) }),
		retrieve: (artifact_id: string, signal?: AbortSignal): Promise<JsonArtifact> =>
			request(artifactsRetrieve, { path: { artifact_id }, ...withSignal(signal) }),
	},
}

export const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : "Something went wrong."

export const isSignedOut = (error: unknown): boolean =>
	error instanceof CheckfuFetchError && error.status === 401
