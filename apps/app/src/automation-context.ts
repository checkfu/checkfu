import type { CreateAutomationBody } from "@checkfu/sdk/Api"
import type { JsonAutomation } from "@checkfu/sdk/client"
import { canonicalProjectJson } from "@checkfu/authoring/project"
import type { MachineChoices } from "./pages/session-machine-choices.ts"
import type { ResourceDraftRow } from "./pages/resource-mount-errors.ts"
import { resourceBody } from "./session-resources.ts"
import type { ResourceDraft } from "./session-resources.ts"

type ResourceInput = NonNullable<CreateAutomationBody["resources"]>[number]

export type AutomationResourceDraft = ResourceDraftRow & {
	readonly original?: { readonly draft: ResourceDraft; readonly body: ResourceInput }
}

export interface AutomationContext {
	readonly resources: ReadonlyArray<AutomationResourceDraft>
	readonly vaultIds: JsonAutomation["vault_ids"]
	readonly bindings: ReadonlyArray<
		JsonAutomation["mcp_server_credentials"][number] & { readonly vault_id?: string }
	>
	readonly forMachine: boolean
	readonly machine: MachineChoices
	readonly customTools: JsonAutomation["custom_tools"]
}

export const emptyContext = (): AutomationContext => ({
	resources: [],
	vaultIds: [],
	bindings: [],
	forMachine: false,
	machine: {},
	customTools: "refuse",
})

const draftFor = (resource: ResourceInput): ResourceDraft => {
	switch (resource.type) {
		case "github_repository":
			return {
				type: resource.type,
				url: resource.url,
				token: "",
				access: resource.access ?? "read_write",
				mountPath: resource.mount_path ?? "",
				checkoutKind: resource.checkout?.type ?? "default",
				checkout:
					resource.checkout === undefined || resource.checkout === null
						? ""
						: resource.checkout.type === "branch"
							? resource.checkout.name
							: resource.checkout.sha,
			}
		case "memory_store":
			return {
				type: resource.type,
				memoryStoreId: resource.memory_store_id,
				access: resource.access ?? "read_write",
				instructions: resource.instructions ?? "",
			}
		case "artifact":
			return {
				type: resource.type,
				artifactId: resource.artifact_id,
				version: resource.version === undefined ? "" : String(resource.version),
				mountPath: resource.mount_path ?? "",
			}
		case "skill":
			return {
				type: resource.type,
				artifactId: resource.artifact_id,
				version: resource.version === undefined ? "" : String(resource.version),
			}
		case "file":
			return { type: resource.type, fileId: resource.file_id, mountPath: resource.mount_path ?? "" }
	}
}

export const resourceDraftsOf = (resources: ReadonlyArray<ResourceInput>) =>
	resources.map((body, index) => {
		const draft = draftFor(body)
		return { ...draft, key: `saved-resource-${index}`, original: { draft, body } }
	})

export const contextOf = (automation: JsonAutomation): AutomationContext => ({
	resources: resourceDraftsOf(automation.resources),
	vaultIds: automation.vault_ids,
	bindings: automation.mcp_server_credentials,
	forMachine: automation.machine_credentials.length > 0,
	machine: Object.fromEntries(
		automation.machine_credentials.map(({ credential_id, env }) => [credential_id, env ?? ""]),
	),
	customTools: automation.custom_tools,
})

const resourceOf = (row: AutomationResourceDraft): ResourceInput => {
	const { key: _key, original, ...draft } = row
	if (
		original !== undefined &&
		canonicalProjectJson(draft) === canonicalProjectJson(original.draft)
	) {
		return original.body
	}
	const body = resourceBody(draft.type === "github_repository" ? { ...draft, token: "" } : draft)
	if (
		draft.type === "memory_store" &&
		body.type === "memory_store" &&
		original?.draft.type === "memory_store" &&
		original.body.type === "memory_store" &&
		draft.instructions === original.draft.instructions &&
		original.body.instructions !== undefined
	) {
		return { ...body, instructions: original.body.instructions }
	}
	return body
}

export const contextBody = (context: AutomationContext) => ({
	resources: context.resources.map(resourceOf),
	vault_ids: context.vaultIds,
	mcp_server_credentials: context.bindings.map(({ mcp_server_name, credential_id }) => ({
		mcp_server_name,
		credential_id,
	})),
	machine_credentials: Object.entries(context.forMachine ? context.machine : {}).map(
		([credential_id, env]) => ({
			credential_id,
			...(env.trim() === "" ? {} : { env: env.trim() }),
		}),
	),
	custom_tools: context.customTools,
})
