import { PublishedTurn } from "@checkfu/domain/Session/PublishedTurn"
import { EnvironmentConfig, MAX_THINKING_TEXT_LENGTH, NonEmptyString } from "@checkfu/sdk/Schemas"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import { EnvironmentNetworking } from "@checkfu/domain/Environment/EnvironmentTypes"
import { AgentToolsText, McpServerBinding } from "@checkfu/domain/Mcp/McpServers"
import { ModelStopReason, TurnInterrupted } from "@checkfu/domain/Session/Harness.external"
import {
	ModelReplyBlockLengths,
	ModelUsage,
	PositiveInt,
	ToolEvent,
	Unattended,
} from "@checkfu/domain/Session/SessionTypes"
import * as Schema from "effect/Schema"
import { OutputBytes, OutputRead, OutputsListing } from "../Workspace/SessionOutputs.ts"
import {
	HeldSecret,
	LegacyHeldSecret,
	PutMode,
	PutOutcome,
	RetainedBearerTarget,
	retainedBearer,
	retainedBearerTargetOf,
} from "../Connection/SecretCustody.ts"
import { OAuthHarnessCalls } from "../Connection/OAuthCalls.ts"
import { SkillReading } from "../Skills/SkillReader.ts"
import { RepositoryMount, TurnToken, WorkspacePreparation } from "../Workspace/WorkspaceShapes.ts"

const TURN_OPERATION_PREFIX = "turn:"

export const turnOperationId = (turn: number): string => `${TURN_OPERATION_PREFIX}${turn}`

export const PiAdmittedExecution = Schema.Struct({
	turn: PositiveInt,
	operationId: NonEmptyString,
	segment: PositiveInt,
})
export type PiAdmittedExecution = typeof PiAdmittedExecution.Type

export const McpTurn = Schema.Struct({
	servers: Schema.Array(McpServerBinding),
	networking: Schema.NullOr(EnvironmentNetworking),
})
export type McpTurn = typeof McpTurn.Type

export const MCP_TURN_KEY = "mcp-turn"

/** Use one operation ID per numbered turn and reuse it when retrying that turn. */
export const PiTurnRequest = Schema.Struct({
	harness: Schema.optionalKey(NonEmptyString),
	operationId: Schema.String,
	turn: Schema.Finite,
	provider: Schema.String.check(Schema.isMinLength(1)),
	modelId: Schema.String,
	system: Schema.NullOr(Schema.String),
	systemContext: Schema.optionalKey(Schema.String),
	unattended: Schema.optionalKey(Unattended),
	text: Schema.String,
	unpublishedOperationIds: Schema.Array(Schema.String),
	published: Schema.optionalKey(Schema.Array(PublishedTurn)),
	mcp: Schema.optionalKey(McpTurn),
	tools: Schema.optionalKey(AgentToolsText),
})
export type PiTurnRequest = typeof PiTurnRequest.Type

export const PiTurnReply = Schema.Struct({
	response_started_at: Schema.optionalKey(Schema.Int),
	thinking: Schema.NullOr(Schema.String.check(Schema.isMaxLength(MAX_THINKING_TEXT_LENGTH))),
	truncated: Schema.optionalKey(Schema.Literal(true)),
	text: Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)),
	text_block_lengths: Schema.optionalKey(ModelReplyBlockLengths),
	...ModelUsage.fields,
	stop_reason: ModelStopReason,
})

export const PiTurnFailed = Schema.TaggedStruct("TurnFailed", {
	error_type: Schema.String,
	message: Schema.String,
	terminal: Schema.Boolean,
	model_usage: Schema.optionalKey(ModelUsage),
})

export const PiParkedCall = Schema.Struct({
	tool_use_id: Schema.String,
	awaits: Schema.Literals(["confirmation", "result"]),
	name: Schema.String,
	mcp_server_name: Schema.String,
	input: Schema.JsonObject,
})
export type PiParkedCall = typeof PiParkedCall.Type

export const PiPausedTurn = Schema.Struct({
	ok: Schema.Literal("paused"),
	calls: Schema.Array(PiParkedCall),
	pause_usage: Schema.optionalKey(ModelUsage),
	tool_events: Schema.optionalKey(Schema.Array(ToolEvent)),
})

export const PiSettledTurn = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		reply: PiTurnReply,
		tool_events: Schema.optionalKey(Schema.Array(ToolEvent)),
	}),
	Schema.Struct({
		ok: Schema.Literal(false),
		error: Schema.Union([PiTurnFailed, TurnInterrupted]),
		tool_events: Schema.optionalKey(Schema.Array(ToolEvent)),
	}),
])
export const PiTurnOutcome = Schema.Union([...PiSettledTurn.members, PiPausedTurn])
export type PiTurnOutcome = typeof PiTurnOutcome.Type

export const PiActionAnswer = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("confirmation"),
		allow: Schema.Boolean,
		deny_message: Schema.String,
	}),
	Schema.Struct({ type: Schema.Literal("result"), text: Schema.String, is_error: Schema.Boolean }),
])

export const PiRecoveredTurn = Schema.NullOr(PiTurnOutcome)

const ScopedSecretCall = Schema.Tuple([Schema.String, Schema.String, HeldSecret, PutMode])
const PutSecretCall = Schema.Union([
	ScopedSecretCall,
	Schema.Tuple([Schema.String, Schema.String, LegacyHeldSecret, Schema.String, PutMode]),
])
const parseRetainedTarget = Schema.decodeUnknownSync(RetainedBearerTarget)

export const putSecretArguments = (
	vaultId: string,
	credentialId: string,
	secret: HeldSecret,
	mode: PutMode,
): typeof PutSecretCall.Type => {
	const target = retainedBearerTargetOf(secret.auth)
	return target === undefined
		? [vaultId, credentialId, secret, mode]
		: [vaultId, credentialId, { type: "static_bearer", token: secret.token }, target, mode]
}

export const scopedSecretCall = (args: typeof PutSecretCall.Type): typeof ScopedSecretCall.Type => {
	if (args.length === 4) {
		return args
	}
	const [vaultId, credentialId, bearer, target, mode] = args
	return [vaultId, credentialId, retainedBearer(bearer.token, parseRetainedTarget(target)), mode]
}

export const PiHarnessCalls = {
	...OAuthHarnessCalls,
	recoverTurn: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.optionalKey(PositiveInt)]),
		result: PiRecoveredTurn,
	},
	closeUnsubmittedTurn: {
		args: Schema.Tuple([Schema.String, Schema.String]),
		result: Schema.Boolean,
	},
	runTurn: { args: Schema.Tuple([Schema.String, PiTurnRequest]), result: PiTurnOutcome },
	abortTurn: { args: Schema.Tuple([Schema.String, Schema.String]), result: Schema.Boolean },
	listOutputs: {
		args: Schema.Tuple([Schema.String, Schema.Int]),
		result: Schema.NullOr(OutputsListing),
	},
	readOutputs: {
		args: Schema.Tuple([Schema.String, Schema.Int, Schema.Array(OutputRead)]),
		result: Schema.NullOr(Schema.Array(OutputBytes)),
	},
	pauseUsage: {
		args: Schema.Tuple([
			Schema.String,
			Schema.String,
			Schema.String,
			Schema.optionalKey(PositiveInt),
		]),
		result: ModelUsage,
	},
	answerCall: {
		args: Schema.Tuple([Schema.String, Schema.String, PiActionAnswer]),
		result: Schema.Literals(["delivered", "gone"]),
	},
	customToolFaults: {
		args: Schema.Tuple([
			Schema.Array(Schema.Struct({ name: Schema.String, input_schema: Schema.JsonObject })),
			Schema.Array(Schema.String),
		]),
		result: Schema.Array(Schema.NullOr(Schema.String)),
	},
	prepareWorkspace: {
		args: Schema.Tuple([
			Schema.String,
			TurnToken,
			Schema.Array(RepositoryMount),
			Schema.NullOr(Schema.Array(Schema.String)),
			Schema.optionalKey(Schema.NullOr(EnvironmentConfig)),
		]),
		result: WorkspacePreparation,
	},
	storeRepositoryToken: {
		args: Schema.Tuple([Schema.String, Schema.String, Schema.String, Schema.Boolean]),
		result: Schema.Void,
	},
	interruptWorkspace: { args: Schema.Tuple([Schema.String, TurnToken]), result: Schema.Void },
	discardWorkspace: { args: Schema.Tuple([Schema.String]), result: Schema.Void },
	putSecret: {
		args: PutSecretCall,
		result: PutOutcome,
	},
	eraseSecret: { args: Schema.Tuple([Schema.String, Schema.String]), result: Schema.Void },
	sealVault: { args: Schema.Tuple([Schema.String]), result: Schema.Void },
	readSkill: { args: Schema.Tuple([Schema.String]), result: SkillReading },
} as const
