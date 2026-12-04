import type { FetchClient, FetchInput, JsonOperationId } from "@checkfu/sdk/fetch"
import type {
	CreateAgentBody,
	CreateEnvironmentBody,
	CreateMemoryStoreBody,
	UpdateAgentBody,
	UpdateAutomationBody,
	UpdateEnvironmentBody,
} from "@checkfu/sdk/Api"
import type { JsonAgent, JsonEnvironment } from "@checkfu/sdk/client"
import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import { apiRequest as request, checkfu, isArchived } from "./api.ts"
import { settled } from "./mutation-receipt.ts"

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

const requireArchiveVersion = (version: number): number => {
	if (!Number.isInteger(version) || version < 1 || version > MAX_QUERY_INTEGER) {
		throw new Error("The API did not return a usable version. Reload before archiving.")
	}
	return version
}

export const agentWritesFor = (client: FetchClient) => {
	const retrieve = (agent_id: string) => client("agents.retrieve", { path: { agent_id } })
	return {
		create: async (
			body: CreateAgentBody,
			idempotencyKey: string,
			onReceiptVisible?: (resource: JsonAgent) => void,
		) =>
			settled(
				retrieve,
				await client("agents.create", { body, idempotencyKey }),
				undefined,
				undefined,
				onReceiptVisible,
			),
		update: async (agent_id: string, body: UpdateAgentBody & { readonly version: number }) => {
			const result = await client("agents.update", { path: { agent_id }, body })
			return settled(retrieve, result, (saved) => saved.version >= result.version)
		},
		archive: async (agent_id: string, version: number) =>
			settled(
				retrieve,
				await client("agents.archive", {
					path: { agent_id },
					query: { version: requireArchiveVersion(version) },
				}),
				isArchived,
			),
	}
}
export const agentWrites = agentWritesFor(request)

export const environmentWrites = {
	create: async (
		body: CreateEnvironmentBody,
		idempotencyKey: string,
		onReceiptVisible?: (resource: JsonEnvironment) => void,
	) =>
		settled(
			checkfu.environments.retrieve,
			await request("environments.create", { body, idempotencyKey }),
			undefined,
			undefined,
			onReceiptVisible,
		),
	update: async (environment_id: string, body: UpdateEnvironmentBody) =>
		settled(
			checkfu.environments.retrieve,
			await request("environments.update", { path: { environment_id }, body }),
			(saved) => saved.version > body.version,
		),
	archive: async (environment_id: string, version: number) =>
		settled(
			checkfu.environments.retrieve,
			await request("environments.archive", {
				path: { environment_id },
				query: { version: requireArchiveVersion(version) },
			}),
			isArchived,
		),
}

export const automationWritesFor = (client: FetchClient, signal?: AbortSignal) => {
	const cancellation = signal === undefined ? {} : { signal }
	const retrieve = (automation_id: string) =>
		client("automations.retrieve", { path: { automation_id }, ...cancellation })
	return {
		retrieve,
		update: async (
			automation_id: string,
			body: typeof UpdateAutomationBody.Encoded & { readonly revision: number },
		) => {
			requireAutomationRevision(body.revision)
			const { showsChanges } = await import("./automation-receipt.ts")
			const result = await client("automations.update", {
				path: { automation_id },
				body,
				...cancellation,
			})
			return settled(
				retrieve,
				result,
				(saved) => saved.revision >= result.revision && showsChanges(saved, body),
			)
		},
	}
}

export const automationWrites = {
	...automationWritesFor(request),
	archive: async (automation_id: string, revision: number) =>
		settled(
			checkfu.automations.retrieve,
			await request("automations.archive", {
				path: { automation_id },
				query: { revision: requireArchiveVersion(revision) },
			}),
			isArchived,
		),
}

export const vaultWrites = {
	create: async (body: BodyOf<"vaults.create">, idempotencyKey: string) =>
		settled(checkfu.vaults.retrieve, await request("vaults.create", { body, idempotencyKey })),
	archive: async (vault_id: string) =>
		settled(
			checkfu.vaults.retrieve,
			await request("vaults.archive", { path: { vault_id } }),
			isArchived,
		),
	delete: (vault_id: string) => request("vaults.delete", { path: { vault_id } }),
}

export const sessionWrites = {
	create: async (body: BodyOf<"sessions.create">, idempotencyKey: string) =>
		settled(checkfu.sessions.retrieve, await request("sessions.create", { body, idempotencyKey })),
}

export const memoryStoreWrites = {
	create: async (body: typeof CreateMemoryStoreBody.Type, idempotencyKey: string) =>
		settled(
			checkfu.memoryStores.retrieve,
			await request("memoryStores.create", { body, idempotencyKey }),
		),
	archive: async (memory_store_id: string) =>
		settled(
			checkfu.memoryStores.retrieve,
			await request("memoryStores.archive", { path: { memory_store_id } }),
			isArchived,
		),
}
