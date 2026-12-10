import { Agent } from "@checkfu/domain/Agent/Agent.aggregate"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import { Artifact } from "@checkfu/domain/Artifact/Artifact.aggregate"
import { ArtifactId } from "@checkfu/domain/Artifact/Artifact.id"
import { WorkflowResourceRefused } from "@checkfu/domain/Automation/WorkflowResources.external"
import { File } from "@checkfu/domain/File/File.aggregate"
import { FileId } from "@checkfu/domain/File/File.id"
import { MemoryStore } from "@checkfu/domain/Memory/MemoryStore.aggregate"
import { MemoryStoreId } from "@checkfu/domain/Memory/MemoryStore.id"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import type {
	AutomationResourceAction,
	AutomationResourceNode,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"

type WorkflowResource = AutomationResourceNode | AutomationResourceAction

export const refuseWorkflowResource = (error_type: string, message: string) =>
	WorkflowResourceRefused.make({ error_type, message, unrecoverable: false })

export const workflowResourceUnavailable = refuseWorkflowResource(
	"workflow_resource_unavailable",
	"Choose an available resource in this workspace.",
)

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
	const stores = yield* MemoryStore
	const files = yield* File
	const artifacts = yield* Artifact
	const agents = yield* Agent
	const sessions = yield* Session
	return Effect.fnUntraced(function* (workspace: WorkspaceId, node: WorkflowResource) {
		switch (node.type) {
			case "memory": {
				const store = yield* stores.get(MemoryStoreId.make(node.memory_store_id))
				return (
					store.workspace_id === workspace &&
					(store.status === "active" || (node.action === "read" && store.status === "archived"))
				)
			}
			case "file": {
				if (node.action === "write") {
					return true
				}
				const file = yield* files.get(FileId.make(node.file_id))
				return file.workspace_id === workspace && file.status === "ready" && !file.internal
			}
			case "artifact": {
				const artifact = yield* artifacts.get(ArtifactId.make(node.artifact_id))
				return artifact.workspace_id === workspace && artifact.status === "active"
			}
			case "sessions": {
				const agent = yield* agents.get(AgentId.make(node.agent_id))
				return agent.workspace_id === workspace && agent.status === "active"
			}
			case "message": {
				const session = yield* sessions.get(SessionId.make(node.session_id))
				return (
					(session._tag === "Idle" || session._tag === "Running") &&
					session.workspace_id === workspace
				)
			}
		}
	})
})
