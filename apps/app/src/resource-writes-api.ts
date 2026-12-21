import {
	agentsArchive,
	agentsCreate,
	agentsPublish,
	agentsUpdate,
	automationsArchive,
	automationsRetrieve,
	automationsUpdate,
	environmentsArchive,
	environmentsCreate,
	environmentsRebuild,
	environmentsUpdate,
	memoryStoresArchive,
	memoryStoresCreate,
	sessionsCreate,
	vaultsArchive,
	vaultsCreate,
	vaultsDelete,
} from "@checkfu/sdk/fetch"
import type { FetchClient, FetchInput, JsonOperationId } from "@checkfu/sdk/fetch"
import type {
	CreateAgentBody,
	CreateEnvironmentBody,
	CreateMemoryStoreBody,
	UpdateAgentBody,
	UpdateAutomationBody,
	UpdateEnvironmentBody,
} from "@checkfu/sdk/Api"
import { apiRequest as request } from "./api.ts"
import { requireArchiveVersion } from "./resource-archive-version.ts"

type BodyOf<Op extends JsonOperationId> =
	FetchInput<Op> extends { readonly body: infer Body } ? Body : never

export const requireAutomationRevision = (revision: number): number => {
	if (!Number.isSafeInteger(revision) || revision < 1) {
		throw new Error(
			"The API did not return a usable automation revision. Your edits are still here.",
		)
	}
	return revision
}

export const agentWritesFor = (client: FetchClient) => ({
	create: (body: CreateAgentBody, idempotencyKey: string) =>
		client(agentsCreate, { body, idempotencyKey }),
	update: (agent_id: string, body: UpdateAgentBody & { readonly version: number }) =>
		client(agentsUpdate, { path: { agent_id }, body }),
	publish: (agent_id: string, version: number) =>
		client(agentsPublish, { path: { agent_id }, body: { version } }),
	archive: async (agent_id: string, version: number) =>
		client(agentsArchive, {
			path: { agent_id },
			query: { version: requireArchiveVersion(version) },
		}),
})
export const agentWrites = agentWritesFor(request)

export const environmentWrites = {
	rebuild: (environment_id: string) => request(environmentsRebuild, { path: { environment_id } }),
	create: (body: CreateEnvironmentBody, idempotencyKey: string) =>
		request(environmentsCreate, { body, idempotencyKey }),
	update: (environment_id: string, body: UpdateEnvironmentBody) =>
		request(environmentsUpdate, { path: { environment_id }, body }),
	archive: async (environment_id: string, version: number) =>
		request(environmentsArchive, {
			path: { environment_id },
			query: { version: requireArchiveVersion(version) },
		}),
}

export const automationWritesFor = (client: FetchClient, signal?: AbortSignal) => {
	const cancellation = signal === undefined ? {} : { signal }
	return {
		retrieve: (automation_id: string) =>
			client(automationsRetrieve, { path: { automation_id }, ...cancellation }),
		update: async (
			automation_id: string,
			body: typeof UpdateAutomationBody.Encoded & { readonly revision: number },
		) => {
			requireAutomationRevision(body.revision)
			return client(automationsUpdate, { path: { automation_id }, body, ...cancellation })
		},
	}
}

export const automationWrites = {
	...automationWritesFor(request),
	archive: async (automation_id: string, revision: number) =>
		request(automationsArchive, {
			path: { automation_id },
			query: { revision: requireArchiveVersion(revision) },
		}),
}

export const vaultWrites = {
	create: (body: BodyOf<"vaults.create">, idempotencyKey: string) =>
		request(vaultsCreate, { body, idempotencyKey }),
	archive: (vault_id: string) => request(vaultsArchive, { path: { vault_id } }),
	delete: (vault_id: string) => request(vaultsDelete, { path: { vault_id } }),
}

export const sessionWrites = {
	create: (body: BodyOf<"sessions.create">, idempotencyKey: string) =>
		request(sessionsCreate, { body, idempotencyKey }),
}

export const memoryStoreWrites = {
	create: (body: typeof CreateMemoryStoreBody.Type, idempotencyKey: string) =>
		request(memoryStoresCreate, { body, idempotencyKey }),
	archive: (memory_store_id: string) => request(memoryStoresArchive, { path: { memory_store_id } }),
}
