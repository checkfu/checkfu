import type { CreateAutomationBody } from "@checkfu/sdk/Api"
import type { Automation } from "./effect-ui/AutomationData.ts"
import type { MachineChoices } from "./pages/session-machine-choices.ts"
import type { ResourceDraftRow } from "./pages/resource-mount-errors.ts"
import { checkoutText } from "./session-resource-input.ts"
import type { ResourceDraft } from "./session-resources.ts"

export type ResourceInput = NonNullable<CreateAutomationBody["resources"]>[number]

export type AutomationResourceDraft = ResourceDraftRow & {
	readonly original?: { readonly draft: ResourceDraft; readonly body: ResourceInput }
}

export interface AutomationContext {
	readonly resources: ReadonlyArray<AutomationResourceDraft>
	readonly vaultIds: Automation["vault_ids"]
	readonly bindings: ReadonlyArray<
		Automation["mcp_server_credentials"][number] & { readonly vault_id?: string }
	>
	readonly forMachine: boolean
	readonly machine: MachineChoices
	readonly customTools: Automation["custom_tools"]
	readonly approvals: Automation["approvals"]
}

export const emptyContext = (): AutomationContext => ({
	resources: [],
	vaultIds: [],
	bindings: [],
	forMachine: false,
	machine: {},
	customTools: "refuse",
	approvals: "refuse",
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
						: checkoutText(resource.checkout),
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
				...(resource.access === "read_write" ? { access: resource.access } : {}),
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

export const contextOf = (automation: Automation): AutomationContext => ({
	resources: resourceDraftsOf(automation.resources),
	vaultIds: automation.vault_ids,
	bindings: automation.mcp_server_credentials,
	forMachine: automation.machine_credentials.length > 0,
	machine: Object.fromEntries(
		automation.machine_credentials.map(({ credential_id, env }) => [credential_id, env ?? ""]),
	),
	customTools: automation.custom_tools,
	approvals: automation.approvals,
})
