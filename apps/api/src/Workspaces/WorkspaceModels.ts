import type { AgentVersionSnapshot } from "@checkfu/domain/Agent"
import { WORKSPACE_FAST_MODEL, isWorkspaceModelAlias } from "@checkfu/sdk/Schemas"
import type { WorkspaceModel, WorkspaceModelAlias } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import type { TenantWorkspaceRecord } from "../Tenant/TenantControlPlaneStore.ts"

const settingOf = (alias: WorkspaceModelAlias) =>
	alias === WORKSPACE_FAST_MODEL ? "default_fast_model" : "default_model"

export const unsetWorkspaceModelMessage = (alias: WorkspaceModelAlias) =>
	`The agent runs on "${alias}", and this workspace has no ${settingOf(alias)}. Set it with POST /v1/workspaces/{workspace_id}.`

/** The model a workspace names for an agent that runs on it; undefined for any other agent, or when it names none. */
export const workspaceModelIn = (
	workspace: Pick<TenantWorkspaceRecord, "default_model" | "default_fast_model"> | null,
	modelId: string,
): WorkspaceModel | undefined =>
	isWorkspaceModelAlias(modelId) ? (workspace?.[settingOf(modelId)] ?? undefined) : undefined

/** The model the workspace names now, for an agent that runs on it; undefined for any other agent, or when the workspace names none. */
export const workspaceModelFor = (
	tenants: Pick<TenantClientService, "directory">,
	workspaceId: string,
	modelId: string,
): Effect.Effect<WorkspaceModel | undefined> =>
	isWorkspaceModelAlias(modelId)
		? Effect.map(tenants.directory.getWorkspace(workspaceId), (workspace) =>
				workspaceModelIn(workspace, modelId),
			)
		: Effect.undefined

/** The workspace model a session runs on: the one it recorded, or the workspace's now when v0.0.9 rewrote the session without it. */
export const workspaceModelOfSession = (
	tenants: Pick<TenantClientService, "directory">,
	session: { readonly workspace_id: string; readonly workspace_model?: WorkspaceModel },
	modelId: string,
): Effect.Effect<WorkspaceModel | undefined> =>
	session.workspace_model === undefined
		? workspaceModelFor(tenants, session.workspace_id, modelId)
		: Effect.succeed(session.workspace_model)

/** An agent as a session runs it: on the workspace model the session recorded when it opened. */
export const agentInSession = (
	agent: AgentVersionSnapshot,
	recorded: WorkspaceModel | undefined,
): AgentVersionSnapshot =>
	recorded === undefined || !isWorkspaceModelAlias(agent.model.id)
		? agent
		: {
				...agent,
				model: {
					...agent.model,
					id: recorded.id,
					provider_credential_id: recorded.provider_credential_id ?? "",
				},
			}
