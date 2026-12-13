import { beginModelUsageInput, ModelUsageCalls, settleModelUsageInput } from "@checkfu/pi/usage"
import { SessionId } from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import { McpPreview, McpPreviewRequest } from "./Connection/McpPreview.ts"
import { OAuthApiCalls } from "./Connection/OAuthCalls.ts"
import { OAuthFailureReason } from "./Connection/OAuthRefreshOutcome.ts"
import { OpenApiPreview } from "./OpenApi/Preview.ts"
import { SessionAutomationMcpReply } from "./Workflow/SessionAutomationConnector.ts"
import { MachineCredentialBinding } from "./Workspace/MachineCredentials.ts"
import { SessionArtifactCalls } from "./Workspace/SessionArtifacts.ts"
import { SessionArtifactToolCalls } from "./Workspace/SessionArtifactTool.ts"
import { ChannelMessageCalls } from "./Workspace/ChannelMessageTool.ts"
import { SessionMemoryCalls } from "./Workspace/SessionMemory.ts"
import { WorkspaceStorageTarget } from "./Workspace/WorkspaceStorageProxy.ts"

/** Tagged error raised when an artifact version has not yet become readable. */
export class ArtifactVersionNotReady extends Schema.TaggedError<
	ArtifactVersionNotReady,
	{ readonly brand: unique symbol }
>()("ArtifactVersionNotReady", { artifactId: Schema.String, version: Schema.Int }) {}

/** Access state of a vaulted credential checked before execution. */
export const CredentialAccess = Schema.Literals(["held", "empty", "ended"])
/** Type of a vaulted credential access check outcome. */
export type CredentialAccess = typeof CredentialAccess.Type

/** Schema definitions for RPC calls exposed by `ApiWorker`. */
export const ApiCalls = {
	beginModelUsage: {
		...ModelUsageCalls.beginModelUsage,
		args: Schema.Tuple([Schema.Struct({ ...beginModelUsageInput, session_id: SessionId })]),
	},
	settleModelUsage: {
		...ModelUsageCalls.settleModelUsage,
		args: Schema.Tuple([Schema.Struct({ ...settleModelUsageInput, session_id: SessionId })]),
	},
	...OAuthApiCalls,
	previewMcpTools: { args: Schema.Tuple([McpPreviewRequest]), result: McpPreview },
	previewOpenApi: { args: Schema.Tuple([Schema.JsonObject]), result: OpenApiPreview },
	credentialAccess: {
		args: Schema.Tuple([Schema.String, Schema.String]),
		result: CredentialAccess,
	},
	credentialReconnectRequired: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.Int, OAuthFailureReason]),
		result: Schema.Boolean,
	},
	machineCredentials: {
		args: Schema.Tuple([Schema.String]),
		result: Schema.Array(MachineCredentialBinding),
	},
	/** Where the session's workspace commits, asked once before its storage proxy is bound. */
	workspaceStorage: { args: Schema.Tuple([Schema.String]), result: WorkspaceStorageTarget },
	/** Whether the operator paused new work in the session's workspace, asked before a machine starts. */
	newWorkPaused: { args: Schema.Tuple([Schema.String]), result: Schema.Boolean },
	storeWorkBody: {
		args: Schema.Tuple([Schema.Uint8Array, Schema.optionalKey(Schema.String)]),
		result: Schema.NullOr(Schema.String),
	},
	takeWorkBody: {
		args: Schema.Tuple([Schema.String]),
		result: Schema.NullOr(Schema.Uint8Array),
	},
	dropWorkBody: { args: Schema.Tuple([Schema.String]), result: Schema.Void },
	sessionAutomationMcp: {
		args: Schema.Tuple([Schema.String, Schema.Int, Schema.String]),
		result: SessionAutomationMcpReply,
	},
	...SessionMemoryCalls,
	...SessionArtifactCalls,
	...SessionArtifactToolCalls,
	...ChannelMessageCalls,
} as const
