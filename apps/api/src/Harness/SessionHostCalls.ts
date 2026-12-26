import {
	AgentGitIdentity,
	CredentialAuth,
	EnvironmentBuild,
	EnvironmentConfig,
	OpenApiSelection,
	ProviderCredentialId,
	ProviderWireFormat,
	RunnerMounts,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import { ModelUsage, PositiveInt } from "@checkfu/domain/Session"
import {
	ContextChange,
	ContextChangeResult,
	ConversationCut,
	HarnessActionAnswer,
	HarnessRecoveredTurn,
	HarnessTurnOutcome,
	HarnessTurnRequest,
	RunVerification,
	RunVerifyStep,
	SessionBrowserLiveView,
	ToolEvent,
} from "@checkfu/pi/session-protocol"
import { ExporterConfig } from "@checkfu/sdk/Traces"
import * as Schema from "effect/Schema"
import { WorkspaceEdit } from "../Workspace/WorkspaceEdit.ts"
import { OutputBytes, OutputRead, OutputsListing } from "../Workspace/SessionOutputs.ts"
import { HeldSecret, PutMode, PutOutcome } from "../Connection/SecretCustody.ts"
import { SuppliedOAuthGrant, SuppliedOAuthSummary } from "../Connection/SuppliedOAuth.ts"
import { ProviderCredentialCalls } from "../Connection/ProviderCredentialRegistry.ts"
import { OAuthClientCalls } from "../Connection/OAuthClientRegistry.ts"
import { OAuthHarnessCalls } from "../Connection/OAuthCalls.ts"
import { SkillReading } from "../Skills/SkillReader.ts"
import { OpenApiImportOptions, OpenApiImportOutcome } from "@checkfu/pi/openapi"
import {
	MachineStatus,
	RepositoryMount,
	TurnToken,
	WorkspacePreparation,
	WorkspaceRestore,
	ProcessAnswer,
	ProcessCall,
} from "../Workspace/WorkspaceShapes.ts"
import { PreparedSession } from "../Workspace/WorkspaceStorageProxy.ts"
import { CloudflareDecisionCalls } from "../Judgment/CloudflareDecisionGateway.ts"
import {
	ConnectedRunner,
	Heartbeat,
	ResultReceipt,
	WorkItem,
	WorkResult,
} from "../SelfHosted/WorkQueue.ts"

const PutSecretCall = Schema.Tuple([Schema.String, Schema.String, HeldSecret, PutMode])

export const SessionHostCalls = {
	...OAuthHarnessCalls,
	...ProviderCredentialCalls,
	...OAuthClientCalls,
	...CloudflareDecisionCalls,
	dispatchWorkflowModel: {
		args: Schema.Tuple([WorkspaceId, ProviderCredentialId, Schema.String]),
		result: Schema.Struct({
			status: Schema.Int,
			text: Schema.String,
			outcome_unconfirmed: Schema.optionalKey(Schema.Literal(true)),
			listed_price: Schema.optionalKey(
				Schema.Struct({
					input: Schema.Finite,
					output: Schema.Finite,
					cache_read: Schema.optionalKey(Schema.Finite),
					cache_write: Schema.optionalKey(Schema.Finite),
				}),
			),
		}),
	},
	recoverTurn: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.optionalKey(PositiveInt)]),
		result: HarnessRecoveredTurn,
	},
	runTurn: { args: Schema.Tuple([Schema.String, HarnessTurnRequest]), result: HarnessTurnOutcome },
	modelAcceptsImages: {
		args: Schema.Tuple([
			Schema.String,
			Schema.String,
			Schema.optionalKey(Schema.Struct({ base_url: Schema.String, format: ProviderWireFormat })),
		]),
		result: Schema.Boolean,
	},
	abortTurn: { args: Schema.Tuple([Schema.String, Schema.String]), result: Schema.Boolean },
	steerTurn: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.String]),
		result: Schema.Literals(["steered", "idle"]),
	},
	eraseConversation: { args: Schema.Tuple([Schema.String]), result: Schema.Void },
	forkConversation: {
		args: Schema.Tuple([Schema.String, Schema.String, ConversationCut]),
		result: Schema.Boolean,
	},
	changeContext: {
		args: Schema.Tuple([Schema.String, ContextChange]),
		result: ContextChangeResult,
	},
	browserLiveView: { args: Schema.Tuple([Schema.String]), result: SessionBrowserLiveView },
	listOutputs: {
		args: Schema.Tuple([Schema.String, Schema.Int]),
		result: Schema.NullOr(OutputsListing),
	},
	readOutputs: {
		args: Schema.Tuple([Schema.String, Schema.Int, Schema.Array(OutputRead)]),
		result: Schema.NullOr(Schema.Array(OutputBytes)),
	},
	pauseUsage: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.String, PositiveInt]),
		result: ModelUsage,
	},
	toolEvents: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.optionalKey(PositiveInt)]),
		result: Schema.Array(ToolEvent),
	},
	answerCall: {
		args: Schema.Tuple([Schema.String, Schema.String, HarnessActionAnswer]),
		result: Schema.Literals(["delivered", "gone"]),
	},
	customToolFaults: {
		args: Schema.Tuple([
			Schema.Array(Schema.Struct({ name: Schema.String, input_schema: Schema.JsonObject })),
			Schema.Array(Schema.String),
		]),
		result: Schema.Array(Schema.NullOr(Schema.String)),
	},
	gradeJsonReply: {
		args: Schema.Tuple([Schema.String, Schema.JsonObject]),
		result: Schema.Union([
			Schema.Struct({ status: Schema.Literal("valid") }),
			Schema.Struct({ status: Schema.Literal("invalid"), errors: Schema.Array(Schema.String) }),
		]),
	},
	importOpenApi: {
		args: Schema.Tuple([
			Schema.Union([Schema.String, Schema.JsonObject]),
			Schema.UndefinedOr(OpenApiSelection),
			OpenApiImportOptions,
		]),
		result: OpenApiImportOutcome,
	},
	sealTraceHeaders: {
		args: Schema.Tuple([
			Schema.String,
			Schema.String,
			Schema.String,
			Schema.Record(Schema.String, Schema.String),
		]),
		result: Schema.NullOr(Schema.String),
	},
	sendTrace: {
		args: Schema.Tuple([
			Schema.String,
			Schema.String,
			Schema.String,
			Schema.String,
			Schema.String,
			ExporterConfig.fields.protocol,
		]),
		result: Schema.NullOr(Schema.Int),
	},
	machineStatus: {
		args: Schema.Tuple([Schema.String]),
		result: MachineStatus,
	},
	environmentBuild: {
		args: Schema.Tuple([Schema.String, EnvironmentConfig, Schema.Literals(["read", "rebuild"])]),
		result: EnvironmentBuild,
	},
	prepareWorkspace: {
		args: Schema.Tuple([
			Schema.String,
			TurnToken,
			Schema.Array(RepositoryMount),
			Schema.NullOr(EnvironmentConfig),
			Schema.String,
			Schema.optional(AgentGitIdentity),
			Schema.optional(PreparedSession),
		]),
		result: WorkspacePreparation,
	},
	storeRepositoryToken: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.Boolean]),
		result: Schema.Void,
	},
	interruptWorkspace: { args: Schema.Tuple([Schema.String, TurnToken]), result: Schema.Void },
	checkpointWorkspace: { args: Schema.Tuple([Schema.String, TurnToken]), result: Schema.Void },
	verifyWorkspace: {
		args: Schema.Tuple([Schema.String, TurnToken, RunVerifyStep]),
		result: RunVerification,
	},
	editWorkspaceFile: {
		args: Schema.Tuple([Schema.String, TurnToken, WorkspaceEdit]),
		result: Schema.UndefinedOr(Schema.String),
	},
	workspaceProcess: {
		args: Schema.Tuple([Schema.String, TurnToken, ProcessCall]),
		result: ProcessAnswer,
	},
	restoreWorkspace: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.Int]),
		result: WorkspaceRestore,
	},
	discardWorkspace: { args: Schema.Tuple([Schema.String]), result: Schema.Void },
	putSecret: {
		args: PutSecretCall,
		result: PutOutcome,
	},
	putOAuthSecret: {
		args: Schema.Tuple([Schema.String, Schema.String, CredentialAuth, SuppliedOAuthGrant, PutMode]),
		result: PutOutcome,
	},
	oauthSummary: {
		args: Schema.Tuple([Schema.String, Schema.String]),
		result: SuppliedOAuthSummary,
	},
	eraseSecret: { args: Schema.Tuple([Schema.String, Schema.String]), result: Schema.Void },
	sealVault: { args: Schema.Tuple([Schema.String]), result: Schema.Void },
	readSkill: { args: Schema.Tuple([Schema.String]), result: SkillReading },
	leaseWork: {
		args: Schema.Tuple([
			Schema.String,
			Schema.String,
			Schema.Int,
			Schema.Int,
			Schema.optionalKey(RunnerMounts),
		]),
		result: Schema.Array(WorkItem),
	},
	environmentRunner: {
		args: Schema.Tuple([Schema.String]),
		result: Schema.NullOr(ConnectedRunner),
	},
	heartbeatWork: {
		args: Schema.Tuple([
			Schema.String,
			Schema.String,
			Schema.Array(Schema.String),
			Schema.optionalKey(Schema.Boolean),
			Schema.optionalKey(Schema.Array(Schema.String)),
		]),
		result: Heartbeat,
	},
	leasedWork: {
		args: Schema.Tuple([Schema.String, Schema.String]),
		result: Schema.NullOr(WorkItem),
	},
	reportWork: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.String, WorkResult]),
		result: ResultReceipt,
	},
} as const
