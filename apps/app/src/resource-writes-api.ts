import type { FetchClient, FetchInput, JsonOperationId } from "@checkfu/sdk/fetch"
import type {
	CreateAgentBody,
	CreateEnvironmentBody,
	CreateMemoryStoreBody,
	UpdateAgentBody,
	UpdateAutomationBody,
	UpdateEnvironmentBody,
} from "@checkfu/sdk/Api"
import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import { apiRequest as request } from "./api.ts"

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

export const requireArchiveVersion = (version: number): number => {
	if (!Number.isInteger(version) || version < 1 || version > MAX_QUERY_INTEGER) {
		throw new Error("The API did not return a usable version. Reload before archiving.")
	}
	return version
}

export const agentWritesFor = (client: FetchClient) => ({
	create: (body: CreateAgentBody, idempotencyKey: string) =>
		client("agents.create", { body, idempotencyKey }),
	update: (agent_id: string, body: UpdateAgentBody & { readonly version: number }) =>
		client("agents.update", { path: { agent_id }, body }),
	archive: async (agent_id: string, version: number) =>
		client("agents.archive", {
			path: { agent_id },
			query: { version: requireArchiveVersion(version) },
		}),
})
export const agentWrites = agentWritesFor(request)

export const environmentWrites = {
	create: (body: CreateEnvironmentBody, idempotencyKey: string) =>
		request("environments.create", { body, idempotencyKey }),
	update: (environment_id: string, body: UpdateEnvironmentBody) =>
		request("environments.update", { path: { environment_id }, body }),
	archive: async (environment_id: string, version: number) =>
		request("environments.archive", {
			path: { environment_id },
			query: { version: requireArchiveVersion(version) },
		}),
}

export const automationWritesFor = (client: FetchClient, signal?: AbortSignal) => {
	const cancellation = signal === undefined ? {} : { signal }
	return {
		retrieve: (automation_id: string) =>
			client("automations.retrieve", { path: { automation_id }, ...cancellation }),
		update: async (
			automation_id: string,
			body: UpdateAutomationBody & { readonly revision: number },
		) => {
			requireAutomationRevision(body.revision)
			return client("automations.update", { path: { automation_id }, body, ...cancellation })
		},
	}
}

export const automationWrites = {
	...automationWritesFor(request),
	archive: async (automation_id: string, revision: number) =>
		request("automations.archive", {
			path: { automation_id },
			query: { revision: requireArchiveVersion(revision) },
		}),
}

export const vaultWrites = {
	create: (body: BodyOf<"vaults.create">, idempotencyKey: string) =>
		request("vaults.create", { body, idempotencyKey }),
	archive: (vault_id: string) => request("vaults.archive", { path: { vault_id } }),
	delete: (vault_id: string) => request("vaults.delete", { path: { vault_id } }),
}

export const sessionWrites = {
	create: (body: BodyOf<"sessions.create">, idempotencyKey: string) =>
		request("sessions.create", { body, idempotencyKey }),
}

export const memoryStoreWrites = {
	create: (body: typeof CreateMemoryStoreBody.Type, idempotencyKey: string) =>
		request("memoryStores.create", { body, idempotencyKey }),
	archive: (memory_store_id: string) =>
		request("memoryStores.archive", { path: { memory_store_id } }),
}
