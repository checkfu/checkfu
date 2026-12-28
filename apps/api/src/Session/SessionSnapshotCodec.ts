import type { McpServerCredential } from "@checkfu/domain/Mcp"
import {
	MAX_MESSAGE_TEXT_LENGTH,
	RefusedAgentUpdate,
	SessionResources,
	SessionRuntime as SessionRuntimeSchema,
} from "@checkfu/domain/Session"
import type {
	MachineCredential,
	SessionResource,
	SessionRuntime,
	SessionViewSnapshot,
} from "@checkfu/domain/Session"
import {
	RunVerifyStep,
	TurnOutputContract,
	TurnReplayCall,
	Unattended,
} from "@checkfu/pi/session-protocol"
import type { PublishedTurn } from "@checkfu/pi/session-protocol"
import {
	AutomationId,
	SessionId as SdkSessionId,
	TurnContext,
	VaultId,
	WorkspaceId,
	WorkspaceModel,
	truncateText,
} from "@checkfu/sdk/Schemas"
import type { ModelUsage } from "@checkfu/sdk/Schemas"
import * as DateTime from "effect/DateTime"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { decodeStoredOrThrow } from "../Sqlite/StoredValue.ts"
import type { SessionCoreState } from "./SessionState.ts"
import type { SessionMeta, SessionSnapshot } from "./SessionStore.ts"

/** Streaming preview cursor identifiers persisted inside session extended context. */
export interface SessionPreviewStateRecord {
	readonly request_id: string | null
	readonly stopped_request_id: string | null
	readonly finished_message_id: string | null
	readonly finished_thinking_id: string | null
}

type RetainedTurn = PublishedTurn & { readonly reset?: true }

/** Decoded JSON payload stored in `session_details.system_context_json`. */
export interface SessionExtendedContext {
	readonly created_by_member?: string
	readonly mcp_server_credentials: ReadonlyArray<McpServerCredential>
	readonly machine_credentials: ReadonlyArray<MachineCredential>
	readonly vault_ids: ReadonlyArray<string>
	readonly automation_run?: {
		readonly automation_id: string
		readonly run_id: string
		readonly branch_id?: string
		readonly node: string
	}
	/** The Automation run whose budget holds this Session, a subagent's too. */
	readonly budget_run_id?: string
	/** The turn of the parent that started this Session as its subagent. */
	readonly parent_turn?: number
	/** The Automation run that ends as this Session's first turn does. */
	readonly ends_run_id?: string
	readonly key?: string
	readonly channel_conversation?: string
	/** The workspace model the session took when it opened, when its agent runs on one. */
	readonly workspace_model?: WorkspaceModel
	readonly refused_agent_update?: RefusedAgentUpdate
	/** The one vault where a link the person in the conversation is handed saves their account. */
	readonly connect_vault?: string
	/** Where such a link of a session made by API is served and returns to. A channel's session asks its channel. */
	readonly connect_link?: { readonly origin: string; readonly return_url: string | null }
	readonly unattended?: Unattended
	readonly usage: ModelUsage
	readonly turn_usage: ModelUsage
	readonly last_turn_context?: TurnContext
	readonly preview: SessionPreviewStateRecord
	readonly resources_added_at?: Readonly<Record<string, number>>
	readonly system_messages?: ReadonlyArray<string>
	readonly system_context_length?: number
	readonly model_spend_limit_micro_usd?: number
	readonly last_reply_turn?: number
	readonly last_context_turn?: number
	readonly published?: ReadonlyArray<RetainedTurn>
	/** A fork whose source could not hand over its context starts its conversation from `published`. */
	readonly seed_published?: true
	readonly import_summary?: string
	readonly turn_completed_at?: Readonly<Record<string, number>>
	/** The output schema each turn that asked for one must match, by turn number. */
	readonly output_contracts?: Readonly<Record<string, TurnOutputContract>>
	/** The verify step each turn that asked for one runs before it ends, by turn number. */
	readonly verify_steps?: Readonly<Record<string, RunVerifyStep>>
	/** The spend cap in micro-USD of each turn whose run asked for one, by turn number. */
	readonly run_spend_limits?: Readonly<Record<string, number>>
	readonly replay_calls?: Readonly<Record<string, ReadonlyArray<TurnReplayCall>>>
}

/** Zero-initialized model token usage baseline. */
export const EMPTY_MODEL_USAGE = {
	input_tokens: 0,
	output_tokens: 0,
} satisfies ModelUsage

/** Empty streaming preview state with all request and message identifiers cleared. */
export const EMPTY_PREVIEW_STATE = {
	request_id: null,
	stopped_request_id: null,
	finished_message_id: null,
	finished_thinking_id: null,
} satisfies SessionPreviewStateRecord

/** Default `SessionExtendedContext` returned when no extended context JSON is stored. */
export const DEFAULT_EXTENDED_CONTEXT: SessionExtendedContext = {
	mcp_server_credentials: [],
	machine_credentials: [],
	vault_ids: [],
	usage: EMPTY_MODEL_USAGE,
	turn_usage: EMPTY_MODEL_USAGE,
	preview: EMPTY_PREVIEW_STATE,
}

const StoredMcpServerCredentialSchema = Schema.Struct({
	mcp_server_name: Schema.String,
	credential_id: Schema.String,
	vault_id: Schema.optionalKey(Schema.String),
})

const StoredMachineCredentialSchema = Schema.Struct({
	credential_id: Schema.String,
	vault_id: Schema.String,
	env: Schema.NullOr(Schema.String),
})

const StoredModelUsageSchema = Schema.Struct({
	input_tokens: Schema.Finite,
	output_tokens: Schema.Finite,
	cache_read_input_tokens: Schema.optionalKey(Schema.Finite),
	cache_creation_input_tokens: Schema.optionalKey(Schema.Finite),
	cache_creation: Schema.optionalKey(
		Schema.Struct({
			ephemeral_5m_input_tokens: Schema.Finite,
			ephemeral_1h_input_tokens: Schema.Finite,
		}),
	),
})

const StoredPreviewStateSchema = Schema.Struct({
	request_id: Schema.NullOr(Schema.String),
	stopped_request_id: Schema.NullOr(Schema.String),
	finished_message_id: Schema.NullOr(Schema.String),
	finished_thinking_id: Schema.NullOr(Schema.String),
})

const StoredAutomationRunSchema = Schema.Struct({
	automation_id: Schema.String,
	run_id: Schema.String,
	branch_id: Schema.optionalKey(Schema.String),
	node: Schema.optionalKey(Schema.String),
	node_id: Schema.optionalKey(Schema.String),
})

const StoredPublishedTurnSchema = Schema.Struct({
	reset: Schema.optionalKey(Schema.Literal(true)),
	turn: Schema.Finite,
	user: Schema.String,
	assistant: Schema.String,
})

const StoredExtendedContextSchema = Schema.Struct({
	mcp_server_credentials: Schema.optionalKey(Schema.Array(StoredMcpServerCredentialSchema)),
	machine_credentials: Schema.optionalKey(Schema.Array(StoredMachineCredentialSchema)),
	vault_ids: Schema.optionalKey(Schema.Array(Schema.String)),
	automation_run: Schema.optionalKey(StoredAutomationRunSchema),
	budget_run_id: Schema.optionalKey(Schema.String),
	parent_turn: Schema.optionalKey(Schema.Int),
	ends_run_id: Schema.optionalKey(Schema.String),
	key: Schema.optionalKey(Schema.String),
	channel_conversation: Schema.optionalKey(Schema.String),
	workspace_model: Schema.optionalKey(WorkspaceModel),
	refused_agent_update: Schema.optionalKey(RefusedAgentUpdate),
	connect_vault: Schema.optionalKey(Schema.String),
	connect_link: Schema.optionalKey(
		Schema.Struct({ origin: Schema.String, return_url: Schema.NullOr(Schema.String) }),
	),
	unattended: Schema.optionalKey(Unattended),
	usage: Schema.optionalKey(StoredModelUsageSchema),
	turn_usage: Schema.optionalKey(StoredModelUsageSchema),
	last_turn_context: Schema.optionalKey(TurnContext),
	preview: Schema.optionalKey(StoredPreviewStateSchema),
	created_by_member: Schema.optionalKey(Schema.String),
	resources_added_at: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
	system_messages: Schema.optionalKey(Schema.Array(Schema.String)),
	system_context_length: Schema.optionalKey(Schema.Finite),
	model_spend_limit_micro_usd: Schema.optionalKey(Schema.Finite),
	last_reply_turn: Schema.optionalKey(Schema.Finite),
	last_context_turn: Schema.optionalKey(Schema.Finite),
	published: Schema.optionalKey(Schema.Array(StoredPublishedTurnSchema)),
	seed_published: Schema.optionalKey(Schema.Literal(true)),
	import_summary: Schema.optionalKey(Schema.String),
	turn_completed_at: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
	output_contracts: Schema.optionalKey(Schema.Record(Schema.String, TurnOutputContract)),
	verify_steps: Schema.optionalKey(Schema.Record(Schema.String, RunVerifyStep)),
	run_spend_limits: Schema.optionalKey(Schema.Record(Schema.String, Schema.Finite)),
	replay_calls: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(TurnReplayCall))),
})

const decodeSessionResources = decodeStoredOrThrow(
	Schema.fromJsonString(SessionResources),
	"resources_json",
)
const decodeExtendedContext = decodeStoredOrThrow(
	Schema.fromJsonString(StoredExtendedContextSchema),
	"system_context_json",
)
const decodeSessionRuntimeOpt = Schema.decodeUnknownOption(
	Schema.fromJsonString(SessionRuntimeSchema),
)

/** Decodes the serialized `resources_json` column into validated session resource entries. */
export const decodeSessionResourcesJson = (raw: string): ReadonlyArray<SessionResource> =>
	raw === "" ? [] : decodeSessionResources(raw)

/** Decodes `system_context_json` into a normalized `SessionExtendedContext`; a value it cannot read throws StoredValueUnreadable. */
export const decodeSessionExtendedContext = (raw: string): SessionExtendedContext => {
	if (raw === "") {
		return DEFAULT_EXTENDED_CONTEXT
	}
	const record = decodeExtendedContext(raw)
	const automationRun =
		record.automation_run === undefined
			? undefined
			: {
					automation_id: record.automation_run.automation_id,
					run_id: record.automation_run.run_id,
					...(record.automation_run.branch_id === undefined
						? {}
						: { branch_id: record.automation_run.branch_id }),
					node: record.automation_run.node ?? record.automation_run.node_id ?? "",
				}
	return {
		...(record.created_by_member ? { created_by_member: record.created_by_member } : {}),
		mcp_server_credentials: record.mcp_server_credentials ?? [],
		machine_credentials: record.machine_credentials ?? [],
		vault_ids: record.vault_ids ?? [],
		...(automationRun === undefined ? {} : { automation_run: automationRun }),
		...(record.budget_run_id === undefined ? {} : { budget_run_id: record.budget_run_id }),
		...(record.parent_turn === undefined ? {} : { parent_turn: record.parent_turn }),
		...(record.ends_run_id === undefined ? {} : { ends_run_id: record.ends_run_id }),
		...(record.key === undefined ? {} : { key: record.key }),
		...(record.channel_conversation === undefined
			? {}
			: { channel_conversation: record.channel_conversation }),
		...(record.workspace_model === undefined ? {} : { workspace_model: record.workspace_model }),
		...(record.refused_agent_update === undefined
			? {}
			: { refused_agent_update: record.refused_agent_update }),
		...(record.connect_vault === undefined ? {} : { connect_vault: record.connect_vault }),
		...(record.connect_link === undefined ? {} : { connect_link: record.connect_link }),
		...(record.unattended === undefined ? {} : { unattended: record.unattended }),
		usage: record.usage ?? EMPTY_MODEL_USAGE,
		turn_usage: record.turn_usage ?? EMPTY_MODEL_USAGE,
		...(record.last_turn_context === undefined
			? {}
			: { last_turn_context: record.last_turn_context }),
		preview: record.preview ?? EMPTY_PREVIEW_STATE,
		...(record.resources_added_at === undefined
			? {}
			: { resources_added_at: record.resources_added_at }),
		...(record.system_messages === undefined ? {} : { system_messages: record.system_messages }),
		...(record.system_context_length === undefined
			? {}
			: { system_context_length: record.system_context_length }),
		...(record.model_spend_limit_micro_usd === undefined
			? {}
			: { model_spend_limit_micro_usd: record.model_spend_limit_micro_usd }),
		...(record.last_reply_turn === undefined ? {} : { last_reply_turn: record.last_reply_turn }),
		...(record.last_context_turn === undefined
			? {}
			: { last_context_turn: record.last_context_turn }),
		...(record.published === undefined ? {} : { published: record.published }),
		...(record.import_summary === undefined ? {} : { import_summary: record.import_summary }),
		...(record.seed_published === undefined ? {} : { seed_published: record.seed_published }),
		...(record.turn_completed_at === undefined
			? {}
			: { turn_completed_at: record.turn_completed_at }),
		...(record.output_contracts === undefined ? {} : { output_contracts: record.output_contracts }),
		...(record.verify_steps === undefined ? {} : { verify_steps: record.verify_steps }),
		...(record.run_spend_limits === undefined ? {} : { run_spend_limits: record.run_spend_limits }),
		...(record.replay_calls === undefined ? {} : { replay_calls: record.replay_calls }),
	}
}

const textEncoder = new TextEncoder()

const MAX_RETAINED_TURNS = 16
const MAX_RETAINED_CHARACTERS = 32_768

/** Appends a completed turn exchange to retained history within turn and character budgets. */
export const retainPublishedTurn = (
	history: ReadonlyArray<RetainedTurn>,
	turn: number,
	input: ReadonlyArray<string>,
	reply: string,
): ReadonlyArray<RetainedTurn> => {
	const newest: PublishedTurn = {
		turn,
		user: truncateText(input.join("\n"), MAX_MESSAGE_TEXT_LENGTH),
		assistant: truncateText(reply, MAX_MESSAGE_TEXT_LENGTH),
	}
	return retainExchange(history, newest)
}

const retainExchange = (history: ReadonlyArray<RetainedTurn>, newest: RetainedTurn) => {
	const kept: Array<RetainedTurn> = [newest]
	let characters = newest.user.length + newest.assistant.length
	for (const exchange of history.slice(-(MAX_RETAINED_TURNS - 1)).toReversed()) {
		characters += exchange.user.length + exchange.assistant.length
		if (characters > MAX_RETAINED_CHARACTERS) {
			break
		}
		kept.push(exchange)
	}
	return kept.toReversed()
}

const withoutTurn = <A>(
	byTurn: Readonly<Record<string, A>> | undefined,
	turn: number,
): Readonly<Record<string, A>> | undefined =>
	byTurn === undefined
		? undefined
		: Object.fromEntries(Object.entries(byTurn).filter(([key]) => key !== String(turn)))

/** The context after `turn` ended with a reply: what the turn itself asked for is dropped. */
export const contextAfterReply = (
	context: SessionExtendedContext,
	turn: number,
	reply: {
		readonly stopReason: string
		readonly input: ReadonlyArray<string>
		readonly text: string
	},
): SessionExtendedContext => {
	const { output_contracts, replay_calls, verify_steps, run_spend_limits, ...rest } = context
	const kept = {
		output_contracts: withoutTurn(output_contracts, turn),
		replay_calls: withoutTurn(replay_calls, turn),
		verify_steps: withoutTurn(verify_steps, turn),
		run_spend_limits: withoutTurn(run_spend_limits, turn),
	}
	return {
		...rest,
		...(kept.output_contracts === undefined ? {} : { output_contracts: kept.output_contracts }),
		...(kept.replay_calls === undefined ? {} : { replay_calls: kept.replay_calls }),
		...(kept.verify_steps === undefined ? {} : { verify_steps: kept.verify_steps }),
		...(kept.run_spend_limits === undefined ? {} : { run_spend_limits: kept.run_spend_limits }),
		last_reply_turn: turn,
		...(reply.stopReason === "refusal"
			? {}
			: {
					last_context_turn: turn,
					published: retainPublishedTurn(context.published ?? [], turn, reply.input, reply.text),
				}),
	}
}

/**
 * What a session's first turn reads of an import: about 20,000 tokens, the tail an automatic summary keeps. Bytes, because a
 * character of Chinese or Japanese is about a token, and a summary cannot shorten a tail the model has no room for.
 */
const MAX_IMPORTED_BYTES = 80_000

/** The user side of an exchange whose imported conversation opened with the assistant. */
const IMPORTED_OPENING = "(The conversation continues from before this point.)"
/** The assistant side of an imported exchange the conversation never answered. */
const IMPORTED_NO_REPLY = "(No reply.)"
/** The user side of the exchange that carries an import's summary. */
const IMPORTED_SUMMARY_REQUEST = "Summarize the conversation before the messages that follow."

/** Records a reset at the current turn, replacing an earlier reset at the same cut. */
export const retainReset = (
	history: ReadonlyArray<RetainedTurn>,
	turn: number,
	summary: string | undefined,
) =>
	retainExchange(
		history.at(-1)?.reset && history.at(-1)?.turn === turn ? history.slice(0, -1) : history,
		{ turn, reset: true, user: IMPORTED_SUMMARY_REQUEST, assistant: summary ?? "" },
	)

/** Selects the summary and exchanges visible after the last reset in the retained history. */
export const publishedContext = (
	history: ReadonlyArray<RetainedTurn>,
): ReadonlyArray<PublishedTurn> => {
	const index = history.findLastIndex((entry) => entry.reset)
	const marker = history[index]
	if (marker === undefined) {
		return history
	}
	const tail = history.slice(index + 1)
	return marker.assistant === ""
		? tail
		: [{ turn: marker.turn, user: marker.user, assistant: marker.assistant }, ...tail]
}

/**
 * The exchanges a session's first turn seeds its conversation with after an import: the summary, then
 * the newest exchanges that fit, the kept ones from earlier calls joined with this call's messages.
 */
export const importedPublished = (input: {
	readonly summary: string | null
	readonly kept: ReadonlyArray<PublishedTurn>
	readonly openUser: boolean
	readonly messages: ReadonlyArray<{ readonly role: "user" | "assistant"; readonly text: string }>
}): ReadonlyArray<PublishedTurn> => {
	const exchanges = input.kept.slice(input.summary === null ? 0 : 1)
	const open = exchanges.at(-1)
	let user = ""
	let assistant = ""
	if (open !== undefined && input.openUser) {
		exchanges.pop()
		user = open.user
	}
	const close = () => {
		if (user || assistant) {
			exchanges.push({
				turn: 0,
				user: user || IMPORTED_OPENING,
				assistant: assistant || IMPORTED_NO_REPLY,
			})
		}
		user = ""
		assistant = ""
	}
	for (const { role, text } of input.messages) {
		if (role === "assistant") {
			if (assistant && assistant.length + 1 + text.length > MAX_MESSAGE_TEXT_LENGTH) {
				close()
			}
			assistant = assistant ? assistant + "\n" + text : text
		} else {
			if (assistant || (user && user.length + 1 + text.length > MAX_MESSAGE_TEXT_LENGTH)) {
				close()
			}
			user = user ? user + "\n" + text : text
		}
	}
	close()
	const summary =
		input.summary === null
			? []
			: [
					{
						turn: 0,
						user: IMPORTED_SUMMARY_REQUEST,
						assistant: truncateText(input.summary, MAX_MESSAGE_TEXT_LENGTH),
					},
				]
	let characters = 0
	let bytes = 0
	const count = (exchange: PublishedTurn) => {
		const stored = JSON.stringify(exchange)
		characters += stored.length
		bytes += textEncoder.encode(stored).byteLength
	}
	summary.forEach(count)
	const newest: Array<PublishedTurn> = []
	for (const exchange of exchanges.toReversed()) {
		count(exchange)
		if (characters > MAX_RETAINED_CHARACTERS && bytes > MAX_IMPORTED_BYTES) {
			break
		}
		newest.push(exchange)
	}
	return [...summary, ...newest.toReversed()]
}

/** Decodes an optional serialized `runtime_json` payload into a `SessionRuntime` object. */
export const decodeSessionRuntimeJson = (raw: string | null): SessionRuntime | undefined => {
	if (raw === null || raw === "") {
		return undefined
	}
	return Option.getOrUndefined(decodeSessionRuntimeOpt(raw))
}

const ModelSpendLimitWireSchema = Schema.Union([
	Schema.Finite,
	Schema.Struct({
		micro_usd: Schema.Finite,
	}),
])
const decodeModelSpendLimitOpt = Schema.decodeUnknownOption(
	Schema.fromJsonString(ModelSpendLimitWireSchema),
)

/** Decodes a serialized model spend limit in micro-USD, falling back to `fallback` when absent. */
const decodeModelSpendLimitMicroUsd = (
	raw: string | null,
	fallback?: number,
): number | undefined => {
	if (raw === null || raw === "") {
		return fallback
	}
	const decoded = decodeModelSpendLimitOpt(raw)
	if (Option.isSome(decoded)) {
		return typeof decoded.value === "number" ? decoded.value : decoded.value.micro_usd
	}
	return fallback
}

/** Assembles a public `SessionViewSnapshot` from `SessionDO` metadata, core state, and details. */
export const buildSessionViewSnapshot = (
	meta: SessionMeta,
	state: SessionCoreState,
	details: SessionSnapshot["details"],
): SessionViewSnapshot => {
	const ext = decodeSessionExtendedContext(details.system_context_json)
	const resources = decodeSessionResourcesJson(details.resources_json)
	const runtime = decodeSessionRuntimeJson(details.runtime_json)
	const spendLimit = decodeModelSpendLimitMicroUsd(
		details.model_spend_limit_json,
		state.spend.limitMicroUsd ?? ext.model_spend_limit_micro_usd,
	)
	const status: SessionViewSnapshot["status"] =
		details.archived || state.status === "terminated"
			? "terminated"
			: state.status === "running"
				? "running"
				: "idle"
	const requiresAction =
		status !== "terminated" && (state.status === "paused" || state.pendingActionCallIds.length > 0)
	const resourcesAddedAt =
		ext.resources_added_at === undefined
			? undefined
			: Object.fromEntries(
					Object.entries(ext.resources_added_at).map(([k, ms]) => [k, DateTime.makeUnsafe(ms)]),
				)

	const automationRun =
		ext.automation_run === undefined
			? undefined
			: {
					automation_id: AutomationId.make(ext.automation_run.automation_id),
					run_id: ext.automation_run.run_id,
					...(ext.automation_run.branch_id === undefined
						? {}
						: { branch_id: ext.automation_run.branch_id }),
					node: ext.automation_run.node,
				}
	return {
		id: SdkSessionId.make(meta.sessionId),
		...(ext.created_by_member ? { created_by_member: ext.created_by_member } : {}),
		type: "session",
		workspace_id: WorkspaceId.make(meta.tenantId),
		status,
		requires_action: requiresAction,
		agent_id: meta.agentId,
		agent_version: meta.agentVersion,
		environment_id: meta.environmentId,
		...(automationRun === undefined ? {} : { automation_run: automationRun }),
		...(ext.key === undefined ? {} : { key: ext.key }),
		...(ext.workspace_model === undefined ? {} : { workspace_model: ext.workspace_model }),
		...(ext.refused_agent_update === undefined
			? {}
			: { refused_agent_update: ext.refused_agent_update }),
		...(details.overrides_json !== "" && details.overrides_json !== "{}"
			? { overrides: details.overrides_json }
			: {}),
		title: details.title,
		...(spendLimit === undefined ? {} : { model_spend_limit_micro_usd: spendLimit }),
		...(runtime === undefined ? {} : { runtime }),
		resources,
		turn: state.turn,
		usage: ext.usage,
		turn_usage: ext.turn_usage,
		...(ext.last_turn_context === undefined ? {} : { context: ext.last_turn_context }),
		mcp_server_credentials: ext.mcp_server_credentials,
		machine_credentials: ext.machine_credentials,
		vault_ids: ext.vault_ids.map((id) => VaultId.make(id)),
		metadata: details.metadata_json,
		preview: ext.preview,
		...(resourcesAddedAt === undefined ? {} : { resources_added_at: resourcesAddedAt }),
		created_at: DateTime.makeUnsafe(meta.createdAt),
		updated_at: DateTime.makeUnsafe(meta.updatedAt),
		archived_at: details.archived_at === null ? null : DateTime.makeUnsafe(details.archived_at),
		...(details.stopping === undefined ? {} : { stopping: details.stopping }),
	}
}
