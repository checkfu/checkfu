import * as Schema from "effect/Schema"
import { McpPreview, McpPreviewRequest } from "./Connection/McpPreview.ts"
import { OAuthApiCalls } from "./Connection/OAuthCalls.ts"
import { OAuthFailureReason } from "./Connection/OAuthRefreshOutcome.ts"
import { OpenApiPreview } from "./OpenApi/Preview.ts"
import { ResultTaker } from "./Session/ProcessWakeLimit.ts"
import { SessionSubagentCalls } from "./Session/SessionSubagents.ts"
import { SessionAutomationMcpReply } from "./Workflow/SessionAutomationConnector.ts"
import { MachineCredentialBinding } from "./Workspace/MachineCredentials.ts"
import { SessionArtifactCalls } from "./Workspace/SessionArtifacts.ts"
import { SessionArtifactToolCalls } from "./Workspace/SessionArtifactTool.ts"
import { ChannelMessageCalls } from "./Workspace/ChannelMessageTool.ts"
import { ConnectionRequestCalls } from "./Workspace/ConnectionRequestTool.ts"
import { MachineUse } from "./Workspace/MachineUse.ts"
import { SessionMemoryCalls } from "./Workspace/SessionMemory.ts"
import { WorkspaceStorageTarget } from "./Workspace/WorkspaceStorageProxy.ts"

/** Access state of a vaulted credential checked before execution. */
export const CredentialAccess = Schema.Literals(["held", "empty", "ended"])
/** Type of a vaulted credential access check outcome. */
export type CredentialAccess = typeof CredentialAccess.Type

/** Schema definitions for RPC calls exposed by `ApiWorker`. */
export const ApiCalls = {
	...OAuthApiCalls,
	dashboardSession: {
		args: Schema.Tuple([
			Schema.Union([
				Schema.Struct({
					type: Schema.Literal("authorize"),
					token: Schema.String,
					code: Schema.String,
					binding: Schema.String,
					proof: Schema.String,
				}),
				Schema.Struct({
					type: Schema.Literal("exchange"),
					token: Schema.String,
					binding: Schema.String,
					proof: Schema.NullOr(Schema.String),
					access: Schema.String,
					refresh: Schema.String,
				}),
				Schema.Struct({ type: Schema.Literal("invalidate"), token: Schema.String }),
				Schema.Struct({
					type: Schema.Literal("open"),
					key: Schema.String,
					/** Where the sign-in came from. */
					address: Schema.optionalKey(Schema.String),
				}),
				Schema.Struct({ type: Schema.Literals(["inspect", "list"]), token: Schema.String }),
				Schema.Struct({ type: Schema.Literal("revoke"), token: Schema.String, id: Schema.String }),
			]),
		]),
		result: Schema.NullOr(
			Schema.Union([
				Schema.Struct({ type: Schema.Literal("granted") }),
				Schema.Struct({ type: Schema.Literal("opened"), id: Schema.String, token: Schema.String }),
				Schema.Struct({ type: Schema.Literal("limited"), retry_after_seconds: Schema.Int }),
				Schema.Struct({
					type: Schema.Literal("active"),
					id: Schema.String,
					workspace_id: Schema.NullOr(Schema.String),
				}),
				Schema.Struct({ type: Schema.Literal("revoked") }),
				Schema.Struct({
					type: Schema.Literal("sessions"),
					sessions: Schema.Array(
						Schema.Struct({
							id: Schema.String,
							created_at: Schema.Finite,
							expires_at: Schema.Finite,
						}),
					),
				}),
			]),
		),
	},
	previewMcpTools: { args: Schema.Tuple([McpPreviewRequest]), result: McpPreview },
	previewOpenApi: { args: Schema.Tuple([Schema.JsonObject]), result: OpenApiPreview },
	credentialAccess: {
		args: Schema.Tuple([Schema.String, Schema.String]),
		result: CredentialAccess,
	},
	/**
	 * The secrets the vault's workspace holds now for the OAuth client a credential was signed in with, last
	 * updated first. Services that share a client each hold a copy.
	 */
	currentOAuthClientSecrets: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String]),
		result: Schema.Array(Schema.String),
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
	/** Records the commit that saved the session's workspace during a turn, for forks of that turn. */
	recordWorkspaceCommit: {
		args: Schema.Tuple([Schema.String, Schema.Finite, Schema.String]),
		result: Schema.Void,
	},
	/** Whether the operator paused new work in the session's workspace, asked before a machine starts. */
	newWorkPaused: { args: Schema.Tuple([Schema.String]), result: Schema.Boolean },
	/** Whether a self-hosted runner can connect to the environment, now or with a new key. */
	environmentTakesRunner: { args: Schema.Tuple([Schema.String]), result: Schema.Boolean },
	/** Sends a session word that a process it waited for ended, once an id; false while it cannot be taken. */
	wakeSession: {
		args: Schema.Tuple([
			Schema.String,
			Schema.Struct({ process_id: Schema.String, turn: Schema.Finite, text: Schema.String }),
		]),
		result: Schema.Boolean,
	},
	/** Who takes the turn's result, asked before a process of it is to wake the session. */
	resultTakenBy: {
		args: Schema.Tuple([Schema.String, Schema.Finite]),
		result: Schema.NullOr(ResultTaker),
	},
	/** Records time the session's machine worked outside a tool call, once an id. */
	reportMachineTime: {
		args: Schema.Tuple([Schema.String, MachineUse]),
		result: Schema.Void,
	},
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
	...ConnectionRequestCalls,
	...SessionSubagentCalls,
} as const
