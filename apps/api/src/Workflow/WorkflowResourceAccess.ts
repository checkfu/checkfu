import { WorkflowResourceRefused } from "@checkfu/domain/Automation"
import type {
	AutomationResourceAction,
	AutomationResourceNode,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import { SessionClient } from "../Session/SessionClient.ts"
import { TenantClient, keepFile } from "../Tenant/TenantClient.ts"

type WorkflowResource = AutomationResourceNode | AutomationResourceAction

export const refuseWorkflowResource = (error_type: string, message: string) =>
	WorkflowResourceRefused.make({ error_type, message, unrecoverable: false })

const resourceNouns = {
	memory: "memory store",
	file: "File",
	artifact: "Artifact",
	sessions: "agent",
	message: "Session",
} as const satisfies Record<WorkflowResource["type"], string>

export const unavailableInStep = (noun: string) =>
	`The ${noun} of this step is not available in this workspace. It may be archived or deleted. Choose another one in the step.`

export const reconnectInStep = (credentialId: string) =>
	`Credential ${credentialId} needs to be reconnected: its sign-in no longer works. Replace its tokens, or sign in again and choose the credential you get in this step. Then run again.`

export const workflowResourceUnavailable = ({ type }: Pick<WorkflowResource, "type">) =>
	refuseWorkflowResource("workflow_resource_unavailable", unavailableInStep(resourceNouns[type]))

export const workflowResourceId = (node: WorkflowResource): string | null => {
	switch (node.type) {
		case "memory":
			return node.memory_store_id
		case "file":
			return node.action === "read" ? node.file_id : null
		case "artifact":
			return node.artifact_id
		case "sessions":
			return node.agent_id
		case "message":
			return node.session_id
	}
}

export const makeWorkflowResourceAccess = Effect.gen(function* () {
	const tenants = yield* TenantClient
	const sessions = yield* SessionClient
	return Effect.fnUntraced(function* (workspace: WorkspaceId, node: WorkflowResource) {
		const tenant = tenants.forTenant(workspace)
		switch (node.type) {
			case "memory": {
				const store = yield* tenant.getMemoryStoreV2(node.memory_store_id)
				return (
					store !== null &&
					store.workspace_id === workspace &&
					(store.status === "active" || (node.action === "read" && store.status === "archived"))
				)
			}
			case "file": {
				if (node.action === "write") {
					return true
				}
				const file = yield* keepFile(tenant, node.file_id)
				return (
					file !== null &&
					file.workspace_id === workspace &&
					file.status === "ready" &&
					!file.internal
				)
			}
			case "artifact": {
				const artifact = yield* tenant.getArtifactV2(node.artifact_id)
				return (
					artifact !== null && artifact.workspace_id === workspace && artifact.status === "active"
				)
			}
			case "sessions": {
				const agent = yield* tenant.getAgentV2(node.agent_id)
				return agent !== null && agent.workspace_id === workspace && agent.status === "active"
			}
			case "message": {
				const stub = sessions.forSession(node.session_id)
				const meta = yield* stub.getMeta().pipe(Effect.catchDefect(() => Effect.succeed(null)))
				if (meta === null || meta.tenantId !== workspace) {
					return false
				}
				const [state, details] = yield* Effect.all([stub.getState(), stub.getDetails()])
				return !details.deleted && !details.archived && state.status !== "terminated"
			}
		}
	})
})
