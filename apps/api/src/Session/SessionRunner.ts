import {
	NO_SESSION_INPUTS,
	decodeGraph,
	decodeSessionInputs,
	hasAutomationSessionInputs,
	overrideAutomationSessionInputs,
} from "@checkfu/domain/Automation"
import { ARCHIVED, LISTED } from "@checkfu/domain/Listing"
import { ADMISSION_WAIT_MS, MAX_PENDING_USER_MESSAGES } from "@checkfu/sdk/Limits"
import {
	HARNESS_UNAVAILABLE,
	HARNESS_UNAVAILABLE_MESSAGE,
	Harness,
	OutputsSaver,
	modelEventId,
	segmentKey,
	sessionEventId,
	submittedSessionEventId,
	toolConfirmationId,
	usageOf,
} from "@checkfu/domain/Session"
import type { CachedTokens } from "./SessionRuntimeStore.ts"
import type {
	HarnessTurnTiming,
	HarnessReply,
	HarnessTurnInput,
	MessageImage,
	SessionId,
	SessionRuntime,
	SessionViewSnapshot,
	TextBlock,
	ToolResultContent,
} from "@checkfu/domain/Session"
import { MAX_SETTLEMENT_BUDGETS } from "@checkfu/domain/Usage"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import {
	CONTEXT_CHANGE_REQUEST_PREFIX,
	isContextChangeRequest,
	ASK_USER_TOOL,
	conversationName,
	turnOperationId,
	unpublishedTurns,
} from "@checkfu/pi/session-protocol"
import type {
	ContextChange,
	ContextSummaryFailed,
	PublishedTurn,
	RunVerification,
	RunVerifyStep,
	TurnOutput,
	TurnOutputContract,
	TurnReplayCall,
	Unattended,
} from "@checkfu/pi/session-protocol"
import { TurnExecutor } from "../Harness/TurnExecutor.ts"
import type {
	CustomToolResultSource,
	MessageRefusal,
	RunnerReturnCustomToolResultResult,
	RunnerSteerQueuedMessageInput,
	RunnerSteerQueuedMessageResult,
	SessionObjectShape,
} from "./SessionDoDef.ts"
import type { TurnExecutorService } from "../Harness/TurnExecutor.ts"
import {
	BudgetId,
	DEFAULT_WORKSPACE_ID,
	MAX_AGENT_SYSTEM_LENGTH,
	WorkspaceId,
	isWorkspaceModelAlias,
} from "@checkfu/sdk/Schemas"
import type { BudgetStop, StopReason } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Duration from "effect/Duration"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as References from "effect/References"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import {
	forkBackground,
	isInsideWorkerRequest,
	retainInWorkerContext,
} from "../CloudflareWaitUntil.ts"
import { RepoClient } from "../Repo/RepoClient.ts"
import type { RepoClientService } from "../Repo/RepoClient.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import type {
	TenantAdmissionPlace,
	TenantAgentVersionRecord,
	TenantEnvironmentRecord,
	TenantWebhookPage,
} from "../Tenant/TenantStore.ts"
import { workspaceBudgetAdmission } from "../Usage/UsageStore.ts"
import {
	PreloadedWebhookFirstPage,
	WEBHOOK_FANOUT_PAGE_SIZE,
} from "../Webhooks/WebhookEventsLive.ts"
import { publishBudgetAlerts } from "../Webhooks/BudgetAlerts.ts"
import type { PreloadedWebhookFirstPageValue } from "../Webhooks/WebhookEventsLive.ts"
import { AutomationClient, runBudgetStanding } from "../Workflow/AutomationClient.ts"
import { parseRunTrigger } from "../Workflow/AutomationRunRecords.ts"
import type { RunBudgetStanding } from "../Workflow/AutomationStore.ts"
import { lifecycleBoundary } from "../LifecycleBoundary.ts"
import { WorkspaceModelUnset, workspaceModelToOpen } from "../Workspaces/WorkspaceModels.ts"
import { announceSaved } from "../ResourceEvents.ts"
import { SessionClient } from "./SessionClient.ts"
import type { SessionClientService, SessionStub } from "./SessionClient.ts"
import { SessionEventBus } from "./SessionEventBus.ts"
import {
	SessionRecoveryTickMs,
	acceptsModelRequest,
	checkSpendAdmission,
	isStoppedBySpend,
	isAutoDrainableStopReason,
} from "./SessionState.ts"
import type { OpenSessionInput, SpendStopLimit } from "./SessionState.ts"
import {
	admitUnderLimits,
	admitWithParent,
	reportToParent,
	startedByParent,
	subagentParentOf,
} from "./SubagentSpend.ts"
import { mountsForCopy } from "./SessionMountChange.ts"
import {
	DEFAULT_EXTENDED_CONTEXT,
	EMPTY_MODEL_USAGE,
	EMPTY_PREVIEW_STATE,
	buildSessionViewSnapshot,
	decodeSessionExtendedContext,
	decodeSessionResourcesJson,
	decodeSessionRuntimeJson,
	retainPublishedTurn,
	retainReset,
	publishedContext,
	importedPublished,
} from "./SessionSnapshotCodec.ts"
import type { SessionExtendedContext } from "./SessionSnapshotCodec.ts"
import { publishSessionTo, sessionWebhookEvent } from "./SessionPublication.ts"
import {
	acceptsSteering,
	needsOwnTurn,
	MAX_EVENT_PAGE_LIMIT,
	queuedInputEventId,
} from "./SessionStore.ts"
import type {
	EndTurnSegmentInput,
	PendingInputCancellation,
	SessionEventRow,
	SessionRunBudgetReport,
	SessionSnapshot,
	SubmitUserInputResult,
} from "./SessionStore.ts"

interface QueuedTurnMessage {
	readonly text: string
	readonly images: ReadonlyArray<MessageImage>
	readonly event_id: string
	readonly turn?: number
}

const replyBlocks = (
	text: string,
	lengths: ReadonlyArray<number> | undefined,
): ReadonlyArray<TextBlock> => {
	if (lengths === undefined) {
		return [{ type: "text", text }]
	}
	const content: Array<TextBlock> = []
	let offset = 0
	for (const length of lengths) {
		if (offset >= text.length) {
			break
		}
		const end = offset + length
		content.push({ type: "text", text: text.slice(offset, end) })
		offset = end
	}
	return offset >= text.length && content.length > 1 ? content : [{ type: "text", text }]
}

// A turn the spend limit stops keeps what it left in its outputs, like one that replies.
const savesOutputs = (stopReason: StopReason): boolean =>
	stopReason.type === "budget_reached" || stopReason.type === "budget_unavailable"

interface RunningTurn {
	readonly turn: number
	readonly segment: number
	readonly openRequestId: string | null
	readonly runtime: SessionRuntime | undefined
}

const runningTurnOf = ({ state, details }: SessionSnapshot): RunningTurn => ({
	turn: state.turn,
	segment: details.model_requests_started,
	openRequestId: details.open_model_request_id,
	runtime: decodeSessionRuntimeJson(details.runtime_json),
})

/** Whether `turn` still waits for its ending under `requestId`. */
const isUnsettledTurn = (
	{ state, details }: SessionSnapshot,
	turn: number,
	requestId: string,
): boolean =>
	!details.archived &&
	!details.deleted &&
	state.status === "running" &&
	state.turn === turn &&
	details.open_model_request_id === requestId

const shouldDrainQueue = (stopReason: StopReason): boolean =>
	stopReason.type === "end_turn" ||
	stopReason.type === "tool_limit" ||
	stopReason.type === "retries_exhausted" ||
	stopReason.type === "interrupted"

const SentMessage = Schema.Struct({
	content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })),
	images: Schema.optionalKey(Schema.Array(Schema.Unknown)),
	actor: Schema.optionalKey(Schema.String),
})
const decodeJsonObject = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject))
const decodeSentMessage = Schema.decodeUnknownOption(Schema.fromJsonString(SentMessage))
/** An image's own ID differs between the two, so images only count. */
const sameMessage = (a: typeof SentMessage.Type, b: typeof SentMessage.Type) =>
	a.actor === b.actor &&
	(a.images?.length ?? 0) === (b.images?.length ?? 0) &&
	a.content.length === b.content.length &&
	a.content.every(({ text }, index) => text === b.content[index]?.text)

export type { OpenSessionInput } from "./SessionState.ts"

/** Input parameters for forking an existing session at an optional sequence point. */
interface ForkSessionInput {
	readonly source_session_id: SessionId
	readonly new_session_id: SessionId
	readonly workspace_id: WorkspaceId
	readonly at_seq?: number
	readonly title?: string | null
	readonly metadata_json?: string
	/** The agent version in force at `at_seq` with its workspace model and mounts, when the source has moved to another since. */
	readonly agent?: {
		readonly version: number
		readonly harness: string
		readonly model: string
		readonly workspace_model?: NonNullable<OpenSessionInput["workspace_model"]>
		readonly resources: OpenSessionInput["resources"]
	}
	/** What the fork runs, whole. Without it the fork runs what its source does. */
	readonly configuration?: {
		readonly overrides_json: string
		readonly mcp_server_credentials?: OpenSessionInput["mcp_server_credentials"]
		/** The model, when it differs from the source's: a runtime chosen for the source gives way. */
		readonly model?: SessionRuntime["model"]
	}
	/** Null for none. Without it the fork has its source's. */
	readonly model_spend_limit_micro_usd?: number | null
	readonly idempotency?: {
		readonly key_hash: string
		readonly fingerprint: string
	}
}

/** Outcome returned by `SessionRunnerService.forkSession`. */
export type ForkSessionResult =
	| { readonly status: "ok"; readonly session: SessionViewSnapshot }
	| { readonly status: "not_found" }
	| { readonly status: "conflict" }
	| { readonly status: "past_last_event"; readonly latest_seq: number }
	| { readonly status: "workspace_model_unset"; readonly message: string }

/** What an accepted message waits for before its turn starts. */
type MessageQueue =
	| { readonly reason: "running_turn" }
	| { readonly reason: "running_session_limit"; readonly position: number }

/** The limit that refused the summary of a context change. `unknown`: it could not be read, or holds no longer. */
export type SummaryRefusal =
	| {
			readonly limit: "workspace"
			readonly reason: BudgetStop["reason"]
			readonly budget: NonNullable<BudgetStop["budget"]>
	  }
	| { readonly limit: "automation_run" | "session"; readonly reason: BudgetStop["reason"] }
	| { readonly limit: "unknown" }

/** Service interface coordinating session turns, messaging, tool actions, and spend accounting. */
export interface SessionRunnerService {
	/** `existed` when the session was there already: it keeps its settings, and nothing of `input` is applied. */
	readonly openSession: (
		input: OpenSessionInput,
	) => Effect.Effect<SessionViewSnapshot & { readonly existed: boolean }, WorkspaceModelUnset>
	readonly getSession: (
		sessionId: string,
		workspaceId?: WorkspaceId,
	) => Effect.Effect<SessionViewSnapshot | null>
	readonly appendAndPublish: (
		sessionId: string,
		input: {
			readonly eventId: string
			readonly turn: number
			readonly type: string
			readonly payload: unknown
			readonly commitId?: string | null
		},
	) => Effect.Effect<SessionEventRow>
	readonly sendInitialMessages: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly automationId?: string
		readonly messages: ReadonlyArray<{
			readonly text: string
			readonly blocks?: ReadonlyArray<TextBlock>
			readonly images?: ReadonlyArray<MessageImage>
			readonly incoming_event?: unknown
			readonly actor?: string
			/** The same in every try; a later `sendUserMessage` with it finds this message. */
			readonly event_id?: string
			/** The ID v0.0.9 gave this message: one stored under it with the same content is this message. */
			readonly former_event_id?: string
			readonly traceparent?: string
		}>
		/** The JSON Schema the first turn's reply must match. */
		readonly output?: TurnOutputContract
	}) => Effect.Effect<{
		readonly started: boolean
		readonly turn: number
		readonly concurrency_limited?: { readonly limit: number }
		readonly refused?: MessageRefusal
	}>
	readonly sendUserMessage: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly automationId?: string
		readonly text: string
		readonly blocks?: ReadonlyArray<TextBlock>
		readonly images?: ReadonlyArray<MessageImage>
		readonly incoming_event?: unknown
		readonly actor?: string
		/** The person whose turn sent a subagent this message. Only usage reads it: they did not write the message. */
		readonly started_for?: string
		readonly traceparent?: string
		readonly event_id?: string
		/** What the message does when a turn is running; it queues unless told to steer. */
		readonly while_running?: "queue" | "steer"
		/** Queues a steering message when the running turn is not for the message's actor. */
		readonly steers_own_turn_only?: true
		/** What the message does at the workspace's running-session limit; it is refused unless told to queue. */
		readonly admission?: "reject" | "queue" | "workspace_default"
		/** The JSON Schema the reply of the turn that reads the message must match; such a message is never steered. */
		readonly output?: TurnOutputContract
		readonly verify?: RunVerifyStep
		/** The most in micro-USD the turn that reads the message may spend on models; such a message is never steered. */
		readonly run_spend_limit_micro_usd?: number
		readonly replay?: ReadonlyArray<TurnReplayCall>
	}) => Effect.Effect<
		| {
				readonly status: "ok"
				readonly event: SessionEventRow
				readonly turn: number
				readonly started: boolean
				/** What the message waits for, null when for nothing; absent for a repeat of an earlier one. */
				readonly queue?: MessageQueue | null
		  }
		| { readonly status: "not_found" }
		| { readonly status: "terminated" }
		| { readonly status: "workspace_paused" }
		| { readonly status: "concurrency_limited"; readonly limit: number }
		| {
				readonly status: "queue_full"
				readonly awaiting_action?: true
				readonly queue_length?: number
		  }
	>
	readonly cancelQueuedMessage: (
		sessionId: SessionId,
		inputId: string,
	) => Effect.Effect<PendingInputCancellation>
	/** Hands a message waiting for a later turn to the running turn, when that turn is its sender's. */
	readonly steerQueuedMessage: (
		input: RunnerSteerQueuedMessageInput,
	) => Effect.Effect<RunnerSteerQueuedMessageResult>
	readonly sendSystemMessage: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly text: string
		readonly blocks?: ReadonlyArray<TextBlock>
		readonly event_id?: string
	}) => Effect.Effect<
		| { readonly status: "ok"; readonly event: SessionEventRow }
		| { readonly status: "not_found" }
		| { readonly status: "terminated" }
		| { readonly status: "awaiting_action" }
		| { readonly status: "context_full" }
	>
	/** Summarizes the session's older context or starts it over, between turns only. */
	readonly changeContext: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly change: ContextChange
		/** Given, a repeat gets the first one's result instead of a second change. */
		readonly idempotency?: { readonly key_hash: string; readonly fingerprint: string }
	}) => Effect.Effect<
		| { readonly status: "changed" }
		| { readonly status: "unchanged" }
		| { readonly status: "not_found" }
		| { readonly status: "terminated" }
		| { readonly status: "running" }
		| { readonly status: "no_context" }
		| { readonly status: "unavailable"; readonly summary?: ContextSummaryFailed }
		| { readonly status: "conflict" }
		| { readonly status: "spend_refused"; readonly by: SummaryRefusal }
	>
	readonly sendUserInterrupt: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly event_id?: string
		/** Stops only this turn: when the session is at another one, the answer is `not_found` and nothing is stored. */
		readonly expected_turn?: number
		readonly actor?: string
	}) => Effect.Effect<
		| { readonly status: "ok"; readonly event: SessionEventRow }
		| { readonly status: "not_found" }
		| { readonly status: "terminated" }
	>
	readonly answerToolConfirmation: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly tool_use_id: string
		readonly actor?: string
		readonly allow: boolean
		readonly deny_message?: string | null
		/** With `allow`: what the call runs with. The caller has checked it against the tool's input schema. */
		readonly edited_input?: Schema.JsonObject
		readonly event_id?: string
	}) => Effect.Effect<
		| { readonly status: "ok"; readonly event: SessionEventRow; readonly resumed: boolean }
		| { readonly status: "not_found" }
		| {
				readonly status: "not_pending"
				/** The answer the call already has, where it was read. */
				readonly answered?: "approved" | "denied"
		  }
		| { readonly status: "terminated" }
	>
	readonly returnCustomToolResult: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly tool_use_id: string
		readonly actor?: string
		readonly text: string
		readonly content?: ToolResultContent
		readonly images?: ReadonlyArray<MessageImage>
		readonly is_error?: boolean
		readonly event_id?: string
		readonly source?: CustomToolResultSource
	}) => Effect.Effect<RunnerReturnCustomToolResultResult>
	readonly archiveSession: (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
	) => Effect.Effect<SessionViewSnapshot | null>
	readonly finishDeletion: (id: SessionId) => Effect.Effect<boolean>
	readonly deleteSession: (sessionId: SessionId, workspaceId: WorkspaceId) => Effect.Effect<boolean>
	readonly forkSession: (input: ForkSessionInput) => Effect.Effect<ForkSessionResult>
	readonly waitForTurnSettlement: (
		sessionId: string,
		turn: number,
		timeout?: Duration.Input,
	) => Effect.Effect<{ readonly settled: boolean; readonly snapshot: SessionViewSnapshot | null }>
	readonly getQueuedMessages: (sessionId: string) => Effect.Effect<ReadonlyArray<QueuedTurnMessage>>
	readonly ensureTurnActive: (sessionId: SessionId, workspaceId: WorkspaceId) => Effect.Effect<void>
	readonly recoverSessionFromAlarm: (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
	) => Effect.Effect<void>
	/** Starts the turn of a session waiting for a running slot once the workspace has one for it; true when it no longer waits. */
	readonly admitQueued: (sessionId: SessionId, workspaceId: WorkspaceId) => Effect.Effect<boolean>
	/** Drops the messages whose hour in the admission queue ended; the session keeps its place for the others. */
	readonly expireAdmission: (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
		nowMs: number,
	) => Effect.Effect<void>
	/** Answers every call of the waiting turn whose answer is overdue as unanswered. */
	readonly expireUnansweredActions: (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
		nowMs: number,
	) => Effect.Effect<void>
	readonly beginModelUsage: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		/** The session, when the caller has just read it. */
		readonly snapshot?: SessionSnapshot
		readonly request_id: string
		readonly turn: number
		readonly provider: string
		readonly model: string
		readonly pricing_json?: string
		readonly max_cost_micro_usd?: number
	}) => Effect.Effect<
		| { readonly allowed: true; readonly capped?: true }
		| {
				readonly allowed: false
				readonly reason: "budget_reached" | "budget_unavailable" | "turn_ended"
		  }
	>
	readonly settleModelUsage: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly agent_id: string
		readonly request_id: string
		readonly status: "settled" | "failed"
		readonly input_tokens: number
		readonly output_tokens: number
		readonly total_tokens: number
		readonly cost_micro_usd: number
		readonly priced: boolean
		readonly cost_reported?: boolean
		readonly cached?: CachedTokens
		readonly record_workspace_budgets?: boolean
		readonly budget_run_id?: string | undefined
	}) => Effect.Effect<{ readonly ok: boolean; readonly abortRunaway: boolean }>
}

/** Preloaded pinned agent version and environment records forwarded into a single turn execution. */
export interface PreloadedTurnReadsValue {
	readonly workspaceId: string
	readonly agentId: string
	readonly agentVersion: number
	readonly agentVersionRecord: TenantAgentVersionRecord | null
	readonly environmentId: string
	readonly environmentRecord: TenantEnvironmentRecord | null
}

/** How long an archive waits for the last turn's outputs save and the teardown after it before answering. */
const ARCHIVE_ANSWER_WAIT = Duration.seconds(2)

/** Internal context reference carrying preloaded `TenantDO` turn reads into `SessionHarnessLive`. */
export const PreloadedTurnReads = Context.Reference<PreloadedTurnReadsValue | undefined>(
	"@checkfu/api/PreloadedTurnReads",
	{ defaultValue: () => undefined },
)

/** A session was opened in a workspace whose deletion has begun. */
class WorkspaceErasing extends Data.TaggedError("WorkspaceErasing") {}

/** Effect service tag for the session turn coordinator. */
export class SessionRunner extends Context.Service<SessionRunner, SessionRunnerService>()(
	"@checkfu/api/Session/SessionRunner",
) {}

interface TurnFiberHolder {
	fiber: Fiber.Fiber<void, never> | undefined
}

const StoredEventRowSchema = Schema.Struct({
	seq: Schema.Finite,
	eventId: Schema.String,
	turn: Schema.Finite,
	type: Schema.String,
	payloadJson: Schema.String,
	spilloverR2Key: Schema.NullOr(Schema.String),
	bytes: Schema.Finite,
	commitId: Schema.NullOr(Schema.String),
	createdAt: Schema.Finite,
})

const decodeCachedUserMessageReceipt = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			event: StoredEventRowSchema,
			turn: Schema.Finite,
			started: Schema.Boolean,
		}),
	),
)

const decodeContextChangeReceipt = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ status: Schema.Literals(["changed", "unchanged"]) })),
)

const decodeCachedEventReceipt = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			event: StoredEventRowSchema,
		}),
	),
)

const decodeCachedActionReceipt = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			event: StoredEventRowSchema,
			resumed: Schema.Boolean,
		}),
	),
)

const decodeImportedMessage = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			imported: Schema.Literal(true),
			content: Schema.Array(Schema.Struct({ text: Schema.String })),
		}),
	),
)

const decodeStoredSystemMessage = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			content: Schema.optionalKey(Schema.Array(Schema.Unknown)),
		}),
	),
)

/** The characters a system message counts for. One too large for its row is counted by the text the session keeps. */
const systemContextLength = (event: SessionEventRow, text: string): number => {
	const content =
		event.spilloverR2Key === null
			? Option.getOrUndefined(decodeStoredSystemMessage(event.payloadJson))?.content
			: [{ type: "text", text }]
	return JSON.stringify(content ?? []).length
}

const resolveAutomationUnattended = (
	automationRun: NonNullable<SessionExtendedContext["automation_run"]>,
): Effect.Effect<Unattended> =>
	Effect.gen(function* () {
		const fallback: Unattended = { custom_tools: "refuse" }
		const automations = Option.getOrUndefined(yield* Effect.serviceOption(AutomationClient))
		if (automations === undefined) {
			return fallback
		}
		// The run keeps the settings and steps it started with, whatever was edited since.
		const run = yield* automations.forRun(automationRun.run_id).getRun()
		if (run === null) {
			return fallback
		}
		const stored = parseRunTrigger(run.triggerJson)?.session_inputs
		const baseInputs =
			stored === undefined
				? NO_SESSION_INPUTS
				: Option.getOrElse(decodeSessionInputs(stored), () => NO_SESSION_INPUTS)
		const graph = Option.getOrUndefined(decodeGraph(run.graphJson))
		const node = graph?.nodes[automationRun.node]
		const effective =
			node?.type === "agent" && hasAutomationSessionInputs(node)
				? overrideAutomationSessionInputs(baseInputs, node)
				: baseInputs
		return {
			custom_tools: effective.custom_tools === "wait" ? ("wait" as const) : ("refuse" as const),
			...(effective.approvals === "wait" ? { approvals: "wait" as const } : {}),
		}
	}).pipe(Effect.catchDefect(() => Effect.succeed<Unattended>({ custom_tools: "refuse" })))

/**
 * Recovery strikes and stale-turn resumption are owned exclusively by `SessionDO`'s
 * autonomous recovery alarm; HTTP reads on another isolate must never record strikes,
 * seal turns, or fork duplicate executions.
 */
const noopEnsureTurnActive: SessionRunnerService["ensureTurnActive"] = () => Effect.void

/** Tells the Automation run whose budget holds a Session what it has spent, and asks whether it may go on. */
export const reportToRun = (
	held: SessionRunBudgetReport | null,
): Effect.Effect<RunBudgetStanding | "unread"> =>
	held === null
		? Effect.succeed("open")
		: Effect.gen(function* () {
				const automations = Option.getOrUndefined(yield* Effect.serviceOption(AutomationClient))
				return automations === undefined
					? "unread"
					: yield* runBudgetStanding(automations, held.runId, held.report)
			}).pipe(Effect.catchDefect(() => Effect.succeed("unread" as const)))

// The workspace budget that blocks the session now. A null budget means none does; null, that the workspace
// could not answer.
const budgetStopOf = (
	tenants: Pick<TenantClientService, "forTenant">,
	workspaceId: string,
	agentId: string,
	sessionId: SessionId,
	stop: "budget_reached" | "budget_unavailable",
): Effect.Effect<BudgetStop | null> =>
	tenants
		.forTenant(WorkspaceId.make(workspaceId))
		.blockingWorkspaceBudget({
			workspace_id: workspaceId,
			agent_id: agentId,
			session_id: sessionId,
		})
		.pipe(
			Effect.map((found): BudgetStop =>
				found === null
					? {
							reason: stop === "budget_reached" ? "limit_reached" : "unpriced_request",
							budget: null,
						}
					: {
							reason: found.reason,
							budget: {
								id: BudgetId.make(found.budget.id),
								name: found.budget.name,
								scope_kind: found.budget.scope_kind,
							},
						},
			),
			Effect.catchDefect(() => Effect.succeed(null)),
			Effect.orElseSucceed(() => null),
		)
/** Which limit refused the summary of a context change, asked in the order the request itself was. */
const summaryRefusal = (
	deps: {
		readonly sessions: SessionClientService
		readonly tenants: Pick<TenantClientService, "forTenant">
	},
	sessionId: SessionId,
	{ meta, state, details }: SessionSnapshot,
	stop: "budget_reached" | "budget_unavailable",
): Effect.Effect<SummaryRefusal> =>
	Effect.gen(function* () {
		const workspace = yield* budgetStopOf(
			deps.tenants,
			meta.tenantId,
			meta.agentId,
			sessionId,
			stop,
		)
		if (workspace === null) {
			return { limit: "unknown" as const }
		}
		if (workspace.budget !== null) {
			return { limit: "workspace" as const, reason: workspace.reason, budget: workspace.budget }
		}
		const held =
			decodeSessionExtendedContext(details.system_context_json).budget_run_id === undefined
				? null
				: yield* deps.sessions
						.forSession(sessionId)
						.getRunBudgetReport(CONTEXT_CHANGE_REQUEST_PREFIX, state.turn)
		const automations = Option.getOrUndefined(yield* Effect.serviceOption(AutomationClient))
		if (held !== null && automations !== undefined) {
			const run = yield* runBudgetStanding(automations, held.runId, held.report)
			if (run === "budget_reached" || run === "budget_unavailable") {
				return {
					limit: "automation_run" as const,
					reason:
						run === "budget_reached" ? ("limit_reached" as const) : ("unpriced_request" as const),
				}
			}
		}
		const own = yield* deps.sessions.forSession(sessionId).spentLimit(state.turn)
		return own?.limit !== "session"
			? { limit: "unknown" as const }
			: {
					limit: "session" as const,
					reason:
						own.reason === "budget_reached"
							? ("limit_reached" as const)
							: ("unpriced_request" as const),
				}
	}).pipe(Effect.catchDefect(() => Effect.succeed({ limit: "unknown" as const })))

const toPreloadedWebhookPage = (
	workspaceId: string,
	page: TenantWebhookPage | null,
): PreloadedWebhookFirstPageValue | undefined =>
	page === null
		? undefined
		: {
				workspaceId: WorkspaceId.make(workspaceId),
				pageSize: WEBHOOK_FANOUT_PAGE_SIZE,
				page: {
					entries: page.data.map((wh) => ({ id: wh.id, created_at: wh.created_at })),
					cursor: page.next_cursor,
				},
			}

const sessionReads = (sessions: SessionClientService) => {
	const getSession: SessionRunnerService["getSession"] = (sessionId, workspaceId) =>
		sessions
			.forSession(sessionId)
			.getSnapshot()
			.pipe(
				Effect.map((snapshot) => {
					if (snapshot === null || snapshot.details.deleted) {
						return null
					}
					if (workspaceId !== undefined && snapshot.meta.tenantId !== workspaceId) {
						return null
					}
					return buildSessionViewSnapshot(snapshot.meta, snapshot.state, snapshot.details)
				}),
			)

	const getQueuedMessages = (sessionId: string) =>
		sessions
			.forSession(sessionId)
			.listPendingInputs()
			.pipe(Effect.map((rows) => rows.map((row) => row.payload)))
	return {
		getSession,
		getQueuedMessages,
		finishDeletion: (id: SessionId) => sessions.forSession(id).driveDeletionCleanup(),
	}
}

/** What a sender is told when the session's store does not take a message. */
const refusalOf = (
	submitted: Extract<
		SubmitUserInputResult,
		{ readonly status: "archived" | "paused" | "queue_full" }
	>,
): MessageRefusal => {
	switch (submitted.status) {
		case "archived":
			return { status: "terminated" }
		case "paused":
			return { status: "queue_full", awaiting_action: true }
		case "queue_full":
			return { status: "queue_full", queue_length: submitted.queue_length }
	}
}

/** Coordinates Session and Tenant state with the execution harnesses. */
export const makeSessionRunner = Effect.gen(function* () {
	const sessions = yield* SessionClient
	const tenants = yield* TenantClient

	const bus = yield* SessionEventBus
	const repoClientOpt = yield* Effect.serviceOption(RepoClient)
	const harnessOpt = yield* Effect.serviceOption(Harness)
	// Where the runner reaches the harness's turns directly, a message sent while a turn runs steers that turn.
	const turnExecutor = Option.getOrUndefined(yield* Effect.serviceOption(TurnExecutor))
	const outputsSaverOpt = yield* Effect.serviceOption(OutputsSaver)
	const webhookEventsOpt = yield* Effect.serviceOption(WebhookEvents)
	const randomOpt = yield* Effect.serviceOption(SecureRandom.SecureRandom)
	const scope = yield* Effect.scope

	const nextUuid = (): Effect.Effect<string> =>
		Option.isSome(randomOpt)
			? randomOpt.value.uuidV4()
			: Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4()).pipe(
					Effect.provide(SecureRandom.layerWebCrypto),
				)

	const activeTurnEntries = new Map<
		string,
		{ readonly fiber: Fiber.Fiber<void, never>; readonly startedAt: number }
	>()
	const activeOutputSaves = new Map<SessionId, Set<Fiber.Fiber<void>>>()
	const activeInterruptRetries = new Map<string, Fiber.Fiber<void, never>>()
	const activeTurnInputs = new Map<string, ReadonlyArray<QueuedTurnMessage>>()
	const eventArchiveAfterTurns = new Map<string, number | null>()
	const sessionLocks = new Map<string, Semaphore.Semaphore>()

	const lockFor = (sessionId: string): Semaphore.Semaphore => {
		let lock = sessionLocks.get(sessionId)
		if (lock === undefined) {
			lock = Semaphore.makeUnsafe(1)
			sessionLocks.set(sessionId, lock)
		}
		return lock
	}

	const withSessionLock = <A, E, R>(
		sessionId: string,
		effect: Effect.Effect<A, E, R>,
	): Effect.Effect<A, E, R> =>
		Effect.flatMap(isInsideWorkerRequest, (inWorker) => {
			const lock = lockFor(sessionId)
			if (!inWorker) {
				return lock.withPermit(effect)
			}
			const acquire: Effect.Effect<A, E, R> = Effect.flatMap(
				lock.withPermitsIfAvailable(1)(effect),
				(result) =>
					Option.isSome(result)
						? Effect.succeed(result.value)
						: Effect.andThen(Effect.sleep("5 millis"), acquire),
			)
			return acquire
		})

	const getMetaOrNull = (stub: ReturnType<typeof sessions.forSession>) =>
		stub.getMeta().pipe(Effect.catchDefect(() => Effect.succeed(null)))

	const publishSessionWebhook = (
		workspaceId: string,
		sessionId: string,
		row: SessionEventRow,
		eventType: WebhookPublicationEventType,
		preloadedPage?: PreloadedWebhookFirstPageValue,
	) => {
		const webhookEvents = Option.getOrUndefined(webhookEventsOpt)
		if (webhookEvents === undefined) {
			return Effect.void
		}
		const pub = announceSaved(webhookEvents.publish)(
			sessionWebhookEvent(
				workspaceId,
				sessionId,
				{ seq: row.seq, occurred_at: row.createdAt, turn: row.turn },
				eventType,
			),
		)
		return preloadedPage === undefined
			? pub
			: pub.pipe(Effect.provideService(PreloadedWebhookFirstPage, preloadedPage))
	}

	/** The workspace's running-session limit; null lets the workspace's own object read it. */
	const readTurnStartContext = (
		workspaceId: string,
		agentId: string,
		agentVersion: number,
		environmentId: string,
		claimSessionId: string,
		// A queued follow-up is counted but never refused, so its inputs are not stranded.
		refusable = true,
		admission: "reject" | "queue" | "workspace_default" = "reject",
	): Effect.Effect<
		| { readonly paused: true }
		| {
				readonly paused: false
				readonly limited: number
				readonly admission: TenantAdmissionPlace | null
		  }
		| {
				readonly paused: false
				readonly limited: null
				readonly preloadedReads: PreloadedTurnReadsValue
				readonly preloadedWebhooks: PreloadedWebhookFirstPageValue | undefined
				readonly runningClaimSeq: number | null
		  }
	> =>
		Effect.gen(function* () {
			const isDefaultWorkspace = workspaceId === DEFAULT_WORKSPACE_ID
			let limit: number | null = null
			let archiveAfterTurns: number | null = null
			let queues = admission === "queue"
			if (!isDefaultWorkspace) {
				const workspace = yield* tenants.workspaceAdmission(workspaceId)
				if (workspace.paused) {
					return { paused: true as const }
				}
				limit = workspace.max_running_sessions
				archiveAfterTurns = workspace.event_archive_after_turns
				queues ||= admission === "workspace_default" && workspace.queue_when_full
			}
			const webhookLimit = Option.isSome(webhookEventsOpt) ? WEBHOOK_FANOUT_PAGE_SIZE : null
			const nowMs = yield* Clock.currentTimeMillis
			const ctx = yield* tenants.forTenant(workspaceId).readTurnContext({
				workspace_id: workspaceId,
				agent_id: agentId,
				agent_version: agentVersion,
				environment_id: environmentId,
				include_workspace_paused: isDefaultWorkspace,
				webhook_limit: webhookLimit,
				claim_running: {
					session_id: claimSessionId,
					seq: nowMs,
					limit: refusable ? limit : Number.MAX_SAFE_INTEGER,
					...(queues
						? { queue_until: nowMs + ADMISSION_WAIT_MS }
						: admission === "workspace_default"
							? { queue_until_by_default: nowMs + ADMISSION_WAIT_MS }
							: {}),
				},
			})
			if (ctx.workspace_paused) {
				return { paused: true as const }
			}
			if (ctx.concurrency_limited !== null) {
				return {
					paused: false as const,
					limited: ctx.concurrency_limited,
					admission: ctx.admission ?? null,
				}
			}
			// The turn takes the last slot, so its end reaches the workspace's count within one alarm tick.
			if (ctx.running_at_limit) {
				yield* sessions.forSession(claimSessionId).expediteTurnEndSync()
			}
			eventArchiveAfterTurns.set(
				claimSessionId,
				isDefaultWorkspace ? ctx.event_archive_after_turns : archiveAfterTurns,
			)
			return {
				paused: false as const,
				limited: null,
				preloadedReads: {
					workspaceId,
					agentId,
					agentVersion,
					agentVersionRecord: ctx.agent_version,
					environmentId,
					environmentRecord: ctx.environment,
				},
				preloadedWebhooks: toPreloadedWebhookPage(workspaceId, ctx.webhooks),
				runningClaimSeq: ctx.running_claim_seq,
			}
		})

	const releaseRunningClaim = (workspaceId: string, sessionId: string, seq: number | null) =>
		seq === null
			? Effect.void
			: tenants
					.forTenant(workspaceId)
					.releaseRunningClaim({ session_id: sessionId, seq })
					.pipe(Effect.ignore)

	const syncTenantIndex = (
		workspaceId: string,
		sessionId: string,
		status: string,
		requiresAction: boolean,
		listingStatus: number,
	) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis
			const tenant = tenants.forTenant(workspaceId)
			yield* tenant
				.recordListingRows(
					[
						{
							kind: "session",
							id: sessionId,
							workspace_id: workspaceId,
							created_at: nowMs,
							agent_id: null,
							status: listingStatus,
							resource_created_at: null,
							resource_name_search: null,
							resource_name_version: null,
							session_agent_version: null,
							session_title_search: null,
							file_name_search: null,
							file_session_id: null,
							deployment_id: null,
							run_trigger: null,
							run_has_error: null,
							run_status: null,
							session_status: status,
							session_status_seq: nowMs,
							session_requires_action: requiresAction ? 1 : 0,
						},
					],
					[],
				)
				.pipe(Effect.ignore)
		})

	const appendAndPublish = (
		sessionId: string,
		input: {
			readonly eventId: string
			readonly automationId?: string
			readonly turn: number
			readonly type: string
			readonly payload: unknown
			readonly commitId?: string | null
			readonly runOutput?: TurnOutput
			readonly runVerification?: RunVerification
			readonly runTiming?: HarnessTurnTiming
			readonly systemMessage?: { readonly text: string; readonly length: number }
		},
	): Effect.Effect<SessionEventRow> =>
		Effect.gen(function* () {
			const row = yield* sessions.forSession(sessionId).appendEvent(input)
			yield* bus.publish(sessionId, row)
			return row
		})

	const { getSession: readSnapshot, getQueuedMessages, finishDeletion } = sessionReads(sessions)

	/** Never yields: a turn that closes on another fiber writes the context too, and must not land between the read and the write. */
	const updateExtendedContext = (
		sessionId: string,
		update: (current: SessionExtendedContext) => SessionExtendedContext,
	) =>
		Effect.gen(function* () {
			const stub = sessions.forSession(sessionId)
			const details = yield* stub.getDetails()
			const next = update(decodeSessionExtendedContext(details.system_context_json))
			yield* stub.patchDetails({ system_context_json: JSON.stringify(next) })
			return next
		}).pipe(Effect.provideService(References.PreventSchedulerYield, true))

	const retryHarnessInterrupt = (
		sessionId: SessionId,
		turn: number,
		runtime: SessionRuntime | undefined,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const harness = Option.getOrUndefined(harnessOpt)
			if (harness === undefined) {
				return
			}
			const previous = activeInterruptRetries.get(sessionId)
			if (previous !== undefined) {
				yield* Fiber.interrupt(previous).pipe(Effect.ignore)
			}
			yield* Effect.logWarning("Turn ended without its agent runtime, which could not be reached", {
				session_id: sessionId,
				turn,
			})
			const holder: TurnFiberHolder = { fiber: undefined }
			const attempt = Effect.gen(function* () {
				const stub = sessions.forSession(sessionId)
				const snapshot = yield* stub.getSnapshot()
				if (snapshot === null || snapshot.details.deleted) {
					return
				}
				yield* harness.interrupt({
					session_id: sessionId,
					turn,
					...(runtime === undefined ? {} : { runtime }),
				})
			})
			const work = attempt.pipe(
				Effect.retry({
					schedule: Schedule.min([
						Schedule.exponential("15 millis"),
						Schedule.spaced("150 millis"),
					]),
				}),
				Effect.ignore,
				Effect.ensuring(
					Effect.sync(() => {
						if (activeInterruptRetries.get(sessionId) === holder.fiber) {
							activeInterruptRetries.delete(sessionId)
						}
					}),
				),
			)
			const fiber = yield* forkBackground(work, scope)
			holder.fiber = fiber
			activeInterruptRetries.set(sessionId, fiber)
		})

	const abandonRunningTurn = (
		sessionId: SessionId,
		workspaceId: string,
		{ turn, segment, openRequestId, runtime }: RunningTurn,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const abandoned = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const stub = sessions.forSession(sessionId)
					if (!(yield* stub.failInterruptedTurn({ turn, segment, openRequestId }))) {
						return null
					}
					const entry = activeTurnEntries.get(sessionId)
					if (entry !== undefined) {
						yield* Fiber.interrupt(entry.fiber).pipe(Effect.ignore)
						activeTurnEntries.delete(sessionId)
					}
					activeTurnInputs.delete(`${sessionId}:${turn}`)
					const stopped = (yield* stub.getState()).lastStopReason === "budget_reached"
					return { type: stopped ? ("budget_reached" as const) : ("interrupted" as const) }
				}),
			)
			if (abandoned === null) {
				return
			}
			yield* retryHarnessInterrupt(sessionId, turn, runtime)
			yield* maybeDrainPendingQueue(sessionId, workspaceId, abandoned)
		})

	/** Aborts a turn that is to end, and ends it here when the harness does not answer the abort. */
	const stopHarnessTurn = (
		sessionId: SessionId,
		workspaceId: string,
		running: RunningTurn,
	): Effect.Effect<void> => {
		const harness = Option.getOrUndefined(harnessOpt)
		return harness === undefined
			? Effect.void
			: forkBackground(
					harness
						.interrupt({
							session_id: sessionId,
							turn: running.turn,
							...(running.runtime === undefined ? {} : { runtime: running.runtime }),
						})
						.pipe(
							Effect.catchTag("HarnessUnavailable", () =>
								abandonRunningTurn(sessionId, workspaceId, running),
							),
							Effect.ignore,
						),
					scope,
				).pipe(Effect.asVoid)
	}

	const StoredUserMessagePayload = Schema.fromJsonString(
		Schema.Struct({
			content: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({
						type: Schema.String,
						text: Schema.optionalKey(Schema.String),
					}),
				),
			),
			images: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({
						file_id: Schema.String,
						media_type: Schema.Literals(["image/gif", "image/jpeg", "image/png", "image/webp"]),
					}),
				),
			),
		}),
	)
	const decodeStoredUserMessagePayload = Schema.decodeUnknownOption(StoredUserMessagePayload)
	const decodeStoredActor = Schema.decodeUnknownOption(
		Schema.fromJsonString(Schema.Struct({ actor: Schema.optionalKey(Schema.String) })),
	)

	const readTurnMessages = (
		stub: ReturnType<typeof sessions.forSession>,
		turn: number,
	): Effect.Effect<ReadonlyArray<QueuedTurnMessage>> =>
		Effect.gen(function* () {
			const page = yield* stub
				.readTurnEvents(turn, ["user.message"])
				.pipe(Effect.catchDefect(() => Effect.succeed([])))
			const messages: Array<QueuedTurnMessage> = []
			for (const row of page) {
				if (row.type !== "user.message") {
					continue
				}
				const decoded = decodeStoredUserMessagePayload(row.payloadJson)
				if (Option.isNone(decoded)) {
					continue
				}
				const text = (decoded.value.content ?? [])
					.filter((block) => block.type === "text" && block.text !== undefined)
					.map((block) => block.text ?? "")
					.join("\n")
				messages.push({
					event_id: row.eventId,
					text,
					images: decoded.value.images ?? [],
				})
			}
			return messages
		})

	/** The turn's messages. Only the object that started the turn has them in memory; a later one reads its log. */
	const turnInputs = (
		sessionId: SessionId,
		turn: number,
	): Effect.Effect<ReadonlyArray<QueuedTurnMessage>> =>
		Effect.gen(function* () {
			const key = `${sessionId}:${turn}`
			const known = activeTurnInputs.get(key)
			if (known !== undefined && known.length > 0) {
				return known
			}
			const stored = yield* readTurnMessages(sessions.forSession(sessionId), turn)
			activeTurnInputs.set(key, stored)
			return stored
		})

	/** Turns stored without what the user asked read it from the log, within what a session retains. */
	const withUserText = (
		sessionId: SessionId,
		published: ReadonlyArray<PublishedTurn>,
	): Effect.Effect<ReadonlyArray<PublishedTurn>> =>
		published.every(({ user }) => user !== "")
			? Effect.succeed(published)
			: Effect.reduce(
					published,
					(): ReadonlyArray<PublishedTurn> => [],
					(kept, { turn, user, assistant }) =>
						Effect.gen(function* () {
							const asked =
								user === ""
									? (yield* readTurnMessages(sessions.forSession(sessionId), turn)).map(
											({ text }) => text,
										)
									: [user]
							return retainPublishedTurn(kept, turn, asked, assistant)
						}),
				)

	const executeTurn = (
		sessionId: SessionId,
		turn: number,
		segment: number,
		started: ReadonlyArray<QueuedTurnMessage> | null,
		existingRequestId?: string | null,
		preloadedReads?: PreloadedTurnReadsValue,
		freshDispatch = false,
		openedBy?: string | null,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const batch = started ?? (yield* turnInputs(sessionId, turn))
			const setup = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const stub = sessions.forSession(sessionId)
					const snapshot = yield* stub.getSnapshot()
					if (snapshot === null) {
						return null
					}
					const { meta, state, details } = snapshot
					if (
						details.archived ||
						details.deleted ||
						state.status !== "running" ||
						state.turn !== turn
					) {
						return null
					}
					const ext = decodeSessionExtendedContext(details.system_context_json)
					const runtime = decodeSessionRuntimeJson(details.runtime_json)
					const resources = decodeSessionResourcesJson(details.resources_json)
					const spendAdmission = checkSpendAdmission(state.spend)
					if (!spendAdmission.ok && details.open_model_request_id === null) {
						yield* endSegment(sessionId, meta.tenantId, {
							turn,
							segment,
							openRequestId: null,
							usage: EMPTY_MODEL_USAGE,
							ending: { type: "refused" },
						})
						return null
					}
					if (
						existingRequestId !== undefined &&
						existingRequestId !== null &&
						details.open_model_request_id === existingRequestId
					) {
						return {
							meta,
							ext,
							runtime,
							resources,
							requestId: existingRequestId,
							runId: state.activeRunId,
							isFreshDispatch: false,
						}
					}
					const isFreshDispatch =
						freshDispatch &&
						segment === 1 &&
						(existingRequestId === undefined || existingRequestId === null) &&
						details.open_model_request_id === null &&
						!details.interrupted
					const requestId = `${segmentKey(sessionId, turn, segment)}:req:${segment}`

					yield* stub.patchDetails({
						system_context_json: JSON.stringify({
							...ext,
							turn_usage: segment === 1 ? EMPTY_MODEL_USAGE : ext.turn_usage,
							preview: { ...EMPTY_PREVIEW_STATE, request_id: requestId },
						}),
						open_model_request_id: requestId,
						model_requests_started: Math.max(details.model_requests_started + 1, segment),
					})
					yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `req-start:${turn}:${segment}`),
						turn,
						type: "span.model_request_start",
						payload: {
							type: "span.model_request_start",
							turn,
							request_seq: segment,
							model_request_start_id: requestId,
						},
					})
					return {
						meta,
						ext,
						runtime,
						resources,
						requestId,
						runId: state.activeRunId,
						isFreshDispatch,
					}
					// The details are written from the read above, so no other fiber may run between the two.
				}).pipe(Effect.provideService(References.PreventSchedulerYield, true)),
			)
			if (setup === null) {
				return
			}
			const { meta, ext, runtime, resources, requestId, runId, isFreshDispatch } = setup
			const settleUnavailable = Effect.gen(function* () {
				const end = yield* settleSegment(sessionId, meta.tenantId, {
					turn,
					segment,
					openRequestId: requestId,
					usage: EMPTY_MODEL_USAGE,
					ending: {
						type: "failed",
						error: { type: HARNESS_UNAVAILABLE, message: HARNESS_UNAVAILABLE_MESSAGE },
						terminal: false,
					},
				})
				if (end !== null) {
					yield* retryHarnessInterrupt(sessionId, turn, runtime)
				}
			})
			const harness = Option.getOrUndefined(harnessOpt)
			if (harness === undefined) {
				yield* settleUnavailable
				return
			}

			const recoveryTickMs = yield* SessionRecoveryTickMs
			const heartbeatIntervalMs = Math.max(1000, Math.floor(recoveryTickMs / 3))
			const heartbeatFiber =
				runId === null
					? undefined
					: yield* Effect.forkChild(
							Effect.gen(function* () {
								while (true) {
									yield* Effect.sleep(`${heartbeatIntervalMs} millis`)
									const alive = yield* sessions
										.forSession(sessionId)
										.heartbeatRun(runId)
										.pipe(Effect.catchDefect(() => Effect.succeed(false)))
									if (!alive) {
										return
									}
								}
							}).pipe(Effect.ignore),
						)

			const inputImages = batch.flatMap((m) => m.images)
			const actor =
				openedBy === undefined ? yield* sessions.forSession(sessionId).getTurnActor(turn) : openedBy
			const firstAfterSkippedTurns =
				turn > 1 &&
				(ext.last_reply_turn ?? 0) === 0 &&
				(yield* sessions.forSession(sessionId).getFirstTurn()) === turn
			const systemContext =
				ext.system_messages !== undefined && ext.system_messages.length > 0
					? ext.system_messages.join("\n\n")
					: undefined
			const turnInput: HarnessTurnInput = {
				session_id: sessionId,
				agent_id: meta.agentId,
				agent_version: meta.agentVersion,
				environment_id: meta.environmentId,
				resources,
				turn,
				...(firstAfterSkippedTurns ? { first_turn: true as const } : {}),
				input: batch.map((m) => m.text),
				...(actor === null ? {} : { actor }),
				...(inputImages.length > 0 ? { images: inputImages } : {}),
				...(systemContext === undefined ? {} : { system_context: systemContext }),
				...(ext.unattended === undefined ? {} : { unattended: ext.unattended }),
				last_reply_turn: ext.last_reply_turn ?? 0,
				last_context_turn: ext.last_context_turn ?? 0,
				segment,
				...(runtime === undefined ? {} : { runtime }),
				...(runtime === undefined && ext.seed_published !== true
					? {}
					: { published: yield* withUserText(sessionId, publishedContext(ext.published ?? [])) }),
				...(isFreshDispatch ? { fresh_dispatch: true as const } : {}),
				...(ext.output_contracts?.[String(turn)] === undefined
					? {}
					: { output: ext.output_contracts[String(turn)] }),
				...(ext.verify_steps?.[String(turn)] === undefined
					? {}
					: { verify: ext.verify_steps[String(turn)] }),
				...(ext.replay_calls?.[String(turn)] === undefined
					? {}
					: { replay: ext.replay_calls[String(turn)] }),
			}

			let effectivePreloaded = preloadedReads
			if (effectivePreloaded === undefined) {
				const folded = yield* tenants
					.forTenant(meta.tenantId)
					.readTurnContext({
						workspace_id: meta.tenantId,
						agent_id: meta.agentId,
						agent_version: meta.agentVersion,
						environment_id: meta.environmentId,
						include_workspace_paused: false,
						webhook_limit: null,
					})
					.pipe(Effect.catchDefect(() => Effect.succeed(null)))
				if (folded !== null) {
					effectivePreloaded = {
						workspaceId: meta.tenantId,
						agentId: meta.agentId,
						agentVersion: meta.agentVersion,
						agentVersionRecord: folded.agent_version,
						environmentId: meta.environmentId,
						environmentRecord: folded.environment,
					}
				}
			}

			const runTurnEffect =
				effectivePreloaded === undefined
					? harness.runTurn(turnInput)
					: harness
							.runTurn(turnInput)
							.pipe(Effect.provideService(PreloadedTurnReads, effectivePreloaded))

			const outcome = yield* Effect.result(runTurnEffect).pipe(
				Effect.ensuring(
					heartbeatFiber === undefined
						? Effect.void
						: Fiber.interrupt(heartbeatFiber).pipe(Effect.ignore),
				),
			)
			if (outcome._tag === "Success") {
				yield* settleTurnSuccess(
					sessionId,
					meta.tenantId,
					turn,
					segment,
					requestId,
					outcome.success,
				)
				return
			}
			const err = outcome.failure
			if (err._tag === "TurnPaused") {
				const end = yield* settleSegment(sessionId, meta.tenantId, {
					turn,
					segment,
					openRequestId: requestId,
					usage: err.model_usage,
					ending: { type: "parked" },
				})
				if (end?.type === "continues") {
					yield* forkTurnExecution(sessionId, turn, segment + 1, batch)
				}
				return
			}
			if (err._tag === "TurnInterrupted") {
				yield* settleSegment(sessionId, meta.tenantId, {
					turn,
					segment,
					openRequestId: requestId,
					usage: err.model_usage ?? EMPTY_MODEL_USAGE,
					ending: { type: "aborted" },
				})
				return
			}
			if (err._tag === "TurnFailed") {
				yield* settleSegment(sessionId, meta.tenantId, {
					turn,
					segment,
					openRequestId: requestId,
					usage: err.model_usage ?? EMPTY_MODEL_USAGE,
					ending: {
						type: "failed",
						error: { type: err.error_type, message: err.message },
						terminal: err.terminal,
					},
				})
				return
			}
			yield* settleUnavailable
		}).pipe(
			Effect.catchDefect((defect) =>
				Effect.logError("SessionRunner turn execution defect", sessionId, defect),
			),
		)

	const startOutputSave = (sessionId: SessionId, turn: number, repliesOnly?: true) =>
		Effect.gen(function* () {
			const saver = Option.getOrUndefined(outputsSaverOpt)
			if (saver === undefined) {
				return undefined
			}
			const fiber = yield* forkBackground(
				saver
					.save({
						session_id: sessionId,
						turn,
						...(repliesOnly === true ? { replies_only: true as const } : {}),
					})
					.pipe(Effect.ignore),
				scope,
			)
			const group = activeOutputSaves.get(sessionId) ?? new Set<Fiber.Fiber<void>>()
			group.add(fiber)
			activeOutputSaves.set(sessionId, group)
			fiber.addObserver(() => {
				group.delete(fiber)
				if (group.size === 0 && activeOutputSaves.get(sessionId) === group) {
					activeOutputSaves.delete(sessionId)
				}
			})
			return fiber
		}).pipe(Effect.uninterruptible)

	/** Ends or pauses the running turn. A turn that spend stopped names its budget, which only the workspace knows. */
	const endSegment = (sessionId: SessionId, workspaceId: string, input: EndTurnSegmentInput) =>
		Effect.gen(function* () {
			const stub = sessions.forSession(sessionId)
			const first = yield* stub.endTurnSegment(input)
			const end =
				first?.type === "needs_budget_stop"
					? yield* stub.endTurnSegment({
							...input,
							budgetStop: yield* Effect.map(
								budgetStopOf(tenants, workspaceId, first.agentId, sessionId, first.reason),
								(stop) =>
									stop === null || (stop.budget === null && first.limit === undefined)
										? null
										: { ...stop, limit: "workspace" as const },
							),
						})
					: first
			if (end === null || end.type === "needs_budget_stop") {
				return null
			}
			for (const row of end.events) {
				yield* bus.publish(sessionId, row)
			}
			if (end.type === "ended") {
				activeTurnInputs.delete(`${sessionId}:${input.turn}`)
			}
			return end
		})

	/** Ends or pauses a turn that gave no reply, and starts what waited for its end. */
	const settleSegment = (sessionId: SessionId, workspaceId: string, input: EndTurnSegmentInput) =>
		Effect.gen(function* () {
			const { turn, ending } = input
			const terminal = ending.type === "failed" && ending.terminal
			const { end, outputSave } = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const written = yield* endSegment(sessionId, workspaceId, input)
					if (written?.type === "paused") {
						yield* syncTenantIndex(workspaceId, sessionId, "idle", true, LISTED)
					}
					const last = written?.events.at(-1)
					if (terminal && last !== undefined) {
						yield* publishSessionWebhook(workspaceId, sessionId, last, "session.status_terminated")
					}
					return {
						end: written,
						outputSave:
							written?.type === "ended" && !terminal && savesOutputs(written.stopReason)
								? yield* startOutputSave(sessionId, turn)
								: undefined,
					}
				}),
			)
			if (outputSave !== undefined) {
				yield* Fiber.await(outputSave)
			}
			if (end?.type === "ended" && !terminal) {
				yield* maybeDrainPendingQueue(sessionId, workspaceId, end.stopReason)
			}
			return end
		})

	const settleTurnSuccess = (
		sessionId: SessionId,
		workspaceId: string,
		turn: number,
		segment: number,
		requestId: string,
		reply: HarnessReply & { readonly text_block_lengths?: ReadonlyArray<number> },
	) =>
		Effect.gen(function* () {
			const settled = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const stub = sessions.forSession(sessionId)
					const snapshot = yield* stub.getSnapshot()
					if (snapshot === null) {
						return null
					}
					if (!isUnsettledTurn(snapshot, turn, requestId)) {
						return null
					}
					if (reply.thinking !== null && reply.thinking !== "") {
						const thinkingEventId =
							reply.response_started_at !== undefined
								? modelEventId(sessionId, turn, reply.response_started_at, "agent.thinking")
								: submittedSessionEventId(sessionId, `thinking:${turn}:${segment}`)
						yield* appendAndPublish(sessionId, {
							eventId: thinkingEventId,
							turn,
							type: "agent.thinking",
							payload: { type: "agent.thinking", turn, thinking: reply.thinking },
						})
					}
					const messageEventId =
						reply.response_started_at !== undefined
							? modelEventId(sessionId, turn, reply.response_started_at, "agent.message")
							: submittedSessionEventId(sessionId, `msg:${turn}:${segment}`)
					yield* appendAndPublish(sessionId, {
						eventId: messageEventId,
						turn,
						type: "agent.message",
						payload: {
							type: "agent.message",
							turn,
							content: replyBlocks(reply.text, reply.text_block_lengths),
							truncated: reply.truncated,
						},
					})
					const steerPrefix = `${turnOperationId(turn)}:steer:`
					const lateInputs = reply.late_steers?.map((steer) =>
						steer.startsWith(steerPrefix) ? steer.slice(steerPrefix.length) : steer,
					)
					const end = yield* endSegment(sessionId, workspaceId, {
						turn,
						segment,
						openRequestId: requestId,
						usage: usageOf(reply),
						ending: {
							type: "replied",
							stopReason:
								reply.stop_reason.type === "refusal" || reply.stop_reason.type === "tool_limit"
									? reply.stop_reason.type
									: "end_turn",
							input: (yield* turnInputs(sessionId, turn))
								.filter(({ event_id }) => lateInputs?.includes(event_id) !== true)
								.map((m) => m.text),
							text: reply.text,
							...(lateInputs === undefined ? {} : { lateInputs }),
							...(reply.output === undefined ? {} : { output: reply.output }),
							...(reply.verification === undefined ? {} : { verification: reply.verification }),
							...(reply.timing === undefined ? {} : { timing: reply.timing }),
						},
					})
					return end?.type === "ended"
						? { end, outputSave: yield* startOutputSave(sessionId, turn, reply.replies_only) }
						: null
				}),
			)
			if (settled === null) {
				return
			}
			if (settled.outputSave !== undefined) {
				yield* Fiber.await(settled.outputSave)
			}
			yield* maybeDrainPendingQueue(sessionId, workspaceId, settled.end.stopReason)
		})

	const forkTurnExecution = (
		sessionId: SessionId,
		turn: number,
		segment: number,
		started: ReadonlyArray<QueuedTurnMessage> | null,
		existingRequestId?: string | null,
		preloadedReads?: PreloadedTurnReadsValue,
		freshDispatch = false,
		openedBy?: string | null,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			if (started !== null) {
				activeTurnInputs.set(`${sessionId}:${turn}`, started)
			}
			const startedAt = yield* Clock.currentTimeMillis
			const holder: TurnFiberHolder = { fiber: undefined }
			const work = executeTurn(
				sessionId,
				turn,
				segment,
				started,
				existingRequestId,
				preloadedReads,
				freshDispatch,
				openedBy,
			).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						if (activeTurnEntries.get(sessionId)?.fiber === holder.fiber) {
							activeTurnEntries.delete(sessionId)
						}
					}),
				),
			)
			const fiber = yield* forkBackground(work, scope)
			holder.fiber = fiber
			activeTurnEntries.set(sessionId, { fiber, startedAt })
		})

	const recoverSessionFromAlarm: SessionRunnerService["recoverSessionFromAlarm"] = (
		sessionId,
		workspaceId,
	) =>
		Effect.gen(function* () {
			if (Option.isNone(harnessOpt)) {
				return
			}
			const action = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const stub = sessions.forSession(sessionId)
					const snapshot = yield* stub.getSnapshot()
					if (snapshot === null || snapshot.meta.tenantId !== workspaceId) {
						return null
					}
					const { state, details } = snapshot
					const stopped = isStoppedBySpend(state) ? runningTurnOf(snapshot) : null
					if (activeTurnEntries.has(sessionId)) {
						return stopped === null ? null : { kind: "abandon" as const, stopped }
					}
					if (
						details.archived ||
						details.deleted ||
						state.status === "terminated" ||
						state.status === "paused"
					) {
						return null
					}
					if (state.status === "running" && state.turn > 0) {
						let segment = Math.max(1, details.model_requests_started)
						if (details.open_model_request_id === null) {
							const last = (yield* stub.listEvents({
								types: ["session.status_running"],
								order: "desc",
								limit: 1,
							})).data[0]
							const next = details.model_requests_started + 1
							if (
								last?.eventId ===
								submittedSessionEventId(sessionId, `running:${state.turn}:${next}`)
							) {
								segment = next
							}
						}
						return {
							kind: "resume" as const,
							turn: state.turn,
							segment,
							existingRequestId: details.open_model_request_id,
							stopped: details.interrupted ? runningTurnOf(snapshot) : stopped,
						}
					}
					if (state.status === "idle" && isAutoDrainableStopReason(state.lastStopReason)) {
						return { kind: "drain" as const }
					}
					return null
				}),
			)
			if (action === null) {
				return
			}
			if (action.kind === "abandon") {
				yield* abandonRunningTurn(sessionId, workspaceId, action.stopped)
				return
			}
			if (action.kind === "resume") {
				yield* forkTurnExecution(
					sessionId,
					action.turn,
					action.segment,
					null,
					action.existingRequestId,
				)
				// The reply it left behind, if any, still ends the turn; nothing new is admitted into it.
				if (action.stopped !== null) {
					yield* stopHarnessTurn(sessionId, workspaceId, action.stopped)
				}
			} else if (!(yield* drainPendingIntoTurn(sessionId, workspaceId, true))) {
				return
			}
			yield* retainInWorkerContext(
				Effect.gen(function* () {
					while (true) {
						const current = activeTurnEntries.get(sessionId)
						if (current === undefined) {
							return
						}
						yield* Fiber.await(current.fiber).pipe(Effect.ignore)
					}
				}),
			)
		})

	// After a turn ends, older settled turns move to the archive when the workspace keeps only some.
	const archiveOldTurns = (sessionId: SessionId) => {
		const keepTurns = eventArchiveAfterTurns.get(sessionId)
		return keepTurns === undefined || keepTurns === null
			? Effect.void
			: sessions
					.forSession(sessionId)
					.archiveTurns(keepTurns)
					.pipe(
						Effect.catchCause((cause) =>
							Effect.logWarning("Old turns were not archived", { session_id: sessionId, cause }),
						),
						Effect.asVoid,
					)
	}

	const maybeDrainPendingQueue = (
		sessionId: SessionId,
		workspaceId: string,
		stopReason: StopReason,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			yield* archiveOldTurns(sessionId)
			// Keep queued messages intact in SQLite so the next user message merges with them.
			if (shouldDrainQueue(stopReason)) {
				yield* drainPendingIntoTurn(sessionId, workspaceId, false)
			}
		})

	const admitQueued: SessionRunnerService["admitQueued"] = (sessionId, workspaceId) =>
		Effect.gen(function* () {
			// Every waiting message was taken back, so there is nothing to start.
			if ((yield* sessions.forSession(sessionId).countPendingInputs()) === 0) {
				yield* tenants.forTenant(workspaceId).leaveAdmissionQueue(sessionId)
				return true
			}
			return yield* drainPendingIntoTurn(sessionId, workspaceId, true)
		})

	const expireAdmission: SessionRunnerService["expireAdmission"] = (
		sessionId,
		workspaceId,
		nowMs,
	) =>
		withSessionLock(
			sessionId,
			Effect.gen(function* () {
				if (!(yield* sessions.forSession(sessionId).dropLateInputs(nowMs))) {
					yield* tenants.forTenant(workspaceId).leaveAdmissionQueue(sessionId)
				}
			}),
		)

	/** Starts a turn from the messages waiting for this session's next one; true when it started. */
	const drainPendingIntoTurn = (
		sessionId: SessionId,
		workspaceId: string,
		refusable: boolean,
	): Effect.Effect<boolean> =>
		Effect.gen(function* () {
			const started = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const stub = sessions.forSession(sessionId)
					if ((yield* stub.countPendingInputs()) === 0) {
						return null
					}
					const snapshot = yield* stub.getSnapshot()
					// A running session holds a slot already, and claiming another would give that one back.
					if (snapshot === null || snapshot.state.status !== "idle") {
						return null
					}
					const turnCtx = yield* readTurnStartContext(
						workspaceId,
						snapshot.meta.agentId,
						snapshot.meta.agentVersion,
						snapshot.meta.environmentId,
						sessionId,
						refusable,
					)
					if (turnCtx.paused || turnCtx.limited !== null) {
						return null
					}
					const drained = yield* stub.drainPendingInputs({ runId: yield* nextUuid() })
					if (!drained.claimed) {
						yield* releaseRunningClaim(workspaceId, sessionId, turnCtx.runningClaimSeq)
						return null
					}
					const nextTurn = drained.turn
					const runtime = decodeSessionRuntimeJson(drained.details.runtime_json)
					const runRow = yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `running:${nextTurn}`),
						turn: nextTurn,
						type: "session.status_running",
						payload: {
							type: "session.status_running",
							turn: nextTurn,
							...(runtime === undefined ? {} : { runtime }),
						},
					})
					yield* publishSessionWebhook(
						workspaceId,
						sessionId,
						runRow,
						"session.status_run_started",
						turnCtx.preloadedWebhooks,
					)
					return { nextTurn, batch: drained.inputs, preloadedReads: turnCtx.preloadedReads }
				}),
			)
			if (started === null) {
				return false
			}
			yield* forkTurnExecution(
				sessionId,
				started.nextTurn,
				1,
				started.batch,
				undefined,
				started.preloadedReads,
				true,
			)
			return true
		})

	const openSession: SessionRunnerService["openSession"] = Effect.fnUntraced(function* (given) {
		/** Names this call to the object, which undoes only the session this call opened. */
		const opener = yield* nextUuid()
		return yield* Effect.gen(function* () {
			const inherited =
				given.model_spend_limit_micro_usd ?? given.agent_default_model_spend_limit_micro_usd
			const input: OpenSessionInput =
				inherited === null || inherited === undefined
					? given
					: { ...given, model_spend_limit_micro_usd: inherited }
			const stub = sessions.forSession(input.session_id)
			const workspaceModel =
				input.workspace_model ??
				(yield* workspaceModelToOpen(tenants, input.workspace_id, input.model))
			const unattended =
				input.unattended !== undefined
					? input.unattended
					: input.automation_run !== undefined
						? yield* resolveAutomationUnattended(input.automation_run)
						: undefined
			const fork = input.inherited === undefined ? undefined : input.idempotency
			const ext: SessionExtendedContext = {
				...DEFAULT_EXTENDED_CONTEXT,
				...(input.model_spend_limit_micro_usd !== undefined &&
				input.resources.some(
					(resource) =>
						resource.type === "github_repository" &&
						resource.coding_task?.branch === "checkfu/" + input.session_id,
				)
					? { run_spend_limits: { "1": input.model_spend_limit_micro_usd } }
					: {}),
				...(input.created_by_member ? { created_by_member: input.created_by_member } : {}),
				mcp_server_credentials: input.mcp_server_credentials,
				machine_credentials: input.machine_credentials,
				vault_ids: input.vault_ids,
				...(input.automation_run === undefined ? {} : { automation_run: input.automation_run }),
				...(input.budget_run_id === undefined ? {} : { budget_run_id: input.budget_run_id }),
				...(input.parent_turn === undefined ? {} : { parent_turn: input.parent_turn }),
				...(input.ends_run_id === undefined ? {} : { ends_run_id: input.ends_run_id }),
				...(input.key === undefined ? {} : { key: input.key }),
				...(input.channel_conversation === undefined
					? {}
					: { channel_conversation: input.channel_conversation }),
				...(workspaceModel === undefined ? {} : { workspace_model: workspaceModel }),
				...(input.connect_vault === undefined ? {} : { connect_vault: input.connect_vault }),
				...(input.connect_link === undefined ? {} : { connect_link: input.connect_link }),
				...(unattended === undefined ? {} : { unattended }),
				...(input.model_spend_limit_micro_usd === undefined
					? {}
					: { model_spend_limit_micro_usd: input.model_spend_limit_micro_usd }),
				...(input.inherited === undefined
					? {}
					: {
							last_context_turn: input.inherited.turn,
							published: input.inherited.published,
							...(input.inherited.import_summary === undefined
								? {}
								: { import_summary: input.inherited.import_summary }),
							...(input.inherited.seed_published ? { seed_published: true as const } : {}),
							...(input.inherited.system_messages.length === 0
								? {}
								: {
										system_messages: input.inherited.system_messages,
										system_context_length: input.inherited.system_context_length,
									}),
						}),
			}
			const { opened } = yield* stub.init({
				sessionId: input.session_id,
				tenantId: input.workspace_id,
				agentId: input.agent_id,
				agentVersion: input.agent_version,
				environmentId: input.environment_id,
				harness: input.harness,
				model: isWorkspaceModelAlias(input.model)
					? (workspaceModel?.id ?? input.model)
					: input.model,
				...(input.lineage_id === undefined ? {} : { lineageId: input.lineage_id }),
				...(input.ref_name === undefined ? {} : { refName: input.ref_name }),
				...(input.parent_session_id === undefined
					? {}
					: { parentSessionId: input.parent_session_id }),
				...(input.model_spend_limit_micro_usd === undefined
					? {}
					: { limitMicroUsd: input.model_spend_limit_micro_usd }),
				...(input.head_commit_id === undefined ? {} : { headCommitId: input.head_commit_id }),
				opening: opener,
				...(input.ends === undefined ? {} : { ends: input.ends }),
				...(input.idempotency === undefined || fork !== undefined
					? {}
					: { idempotency: input.idempotency }),
				details: {
					title: input.title,
					metadata_json: input.metadata_json,
					overrides_json: input.overrides_json ?? "{}",
					resources_json: JSON.stringify(input.resources),
					system_context_json: JSON.stringify(ext),
					runtime_json: input.runtime === undefined ? null : JSON.stringify(input.runtime),
					model_spend_limit_json:
						input.model_spend_limit_micro_usd === undefined
							? null
							: JSON.stringify({ micro_usd: input.model_spend_limit_micro_usd }),
				},
			})
			if (input.inherited === undefined) {
				yield* lifecycleBoundary("create.publish", input.session_id)
			}
			// The object's own job lists the session if this request dies before it does.
			if (yield* stub.beginPublish(fork)) {
				const published = yield* stub.getSnapshot()
				if (published !== null && !(yield* publishSessionTo(tenants, published))) {
					yield* stub.beginDeletion({ workspaceId: input.workspace_id })
					yield* stub.driveDeletionCleanup().pipe(Effect.catchDefect(() => Effect.void))
					return yield* Effect.die(new WorkspaceErasing())
				}
				yield* stub.finishPublish()
			}
			const snapshot = yield* readSnapshot(input.session_id, input.workspace_id)
			if (snapshot === null) {
				return yield* Effect.die(new Error(`Failed to read opened session ${input.session_id}`))
			}
			return { ...snapshot, existed: !opened }
		}).pipe(
			Effect.onError(() =>
				Effect.ignoreCause(sessions.forSession(given.session_id).abandonOpen(opener)),
			),
		)
	})

	/** The turn v0.0.9 started with these messages, when it did: its IDs were the same for every request. */
	const turnSentBefore = Effect.fnUntraced(function* (
		stub: Pick<SessionObjectShape, "getRunForEvent" | "readTurnEvents">,
		messages: ReadonlyArray<{
			readonly former_event_id?: string
			readonly payload: typeof SentMessage.Type
		}>,
	) {
		const id = messages.at(-1)?.former_event_id
		const run = id === undefined ? null : yield* stub.getRunForEvent(id)
		if (run === null) {
			return undefined
		}
		const events = yield* stub.readTurnEvents(run.turn, ["user.message"])
		return messages.every(({ former_event_id, payload }) => {
			const sent = events.find(({ eventId }) => eventId === former_event_id)
			return (
				sent !== undefined &&
				Option.exists(decodeSentMessage(sent.payloadJson), (stored) => sameMessage(stored, payload))
			)
		})
			? run.turn
			: undefined
	})

	const sendInitialMessages: SessionRunnerService["sendInitialMessages"] = (input) =>
		Effect.gen(function* () {
			const messages = input.messages.map((message, index) => ({
				...message,
				id: message.event_id ?? submittedSessionEventId(input.session_id, `evt_initial_${index}`),
				payload: {
					type: "user.message",
					content: message.blocks ?? [{ type: "text", text: message.text }],
					...(message.images !== undefined && message.images.length > 0
						? { images: message.images }
						: {}),
					...(message.incoming_event === undefined
						? {}
						: { incoming_event: message.incoming_event }),
					...(message.actor === undefined ? {} : { actor: message.actor }),
					...(message.traceparent === undefined ? {} : { traceparent: message.traceparent }),
				},
			}))
			const last = messages.at(-1)
			if (last === undefined) {
				return { started: false, turn: 0 }
			}
			const started = yield* withSessionLock(
				input.session_id,
				Effect.gen(function* () {
					const stub = sessions.forSession(input.session_id)
					const snapshot = yield* stub.getSnapshot()
					if (snapshot === null || snapshot.meta.tenantId !== input.workspace_id) {
						return null
					}
					const { meta, state, details } = snapshot
					if (details.deleted) {
						return null
					}
					if (state.turn > 0 || state.status !== "idle" || (yield* stub.countPendingInputs()) > 0) {
						const turn =
							(yield* stub.getRunForEvent(last.id))?.turn ?? (yield* turnSentBefore(stub, messages))
						return turn === undefined ? "overtaken" : { alreadyStarted: true as const, turn }
					}
					const turnCtx = yield* readTurnStartContext(
						input.workspace_id,
						meta.agentId,
						meta.agentVersion,
						meta.environmentId,
						input.session_id,
					)
					if (turnCtx.paused) {
						return { refused: { status: "workspace_paused" as const } }
					}
					if (turnCtx.limited !== null) {
						return { limited: turnCtx.limited }
					}
					const submitted = yield* stub.submitUserInput({
						runId: yield* nextUuid(),
						expectedTenantId: input.workspace_id,
						inputId: last.id,
						...(input.automationId === undefined ? {} : { automationId: input.automationId }),
						text: last.text,
						images: last.images ?? [],
						maxPending: MAX_PENDING_USER_MESSAGES,
						eventPayload: last.payload,
						earlier: messages
							.slice(0, -1)
							.map(({ id, payload }) => ({ inputId: id, eventPayload: payload })),
						...(input.output === undefined ? {} : { output: input.output }),
					})
					if (submitted.status !== "started") {
						yield* releaseRunningClaim(
							input.workspace_id,
							input.session_id,
							turnCtx.runningClaimSeq,
						)
						if ("turn" in submitted) {
							return { alreadyStarted: true as const, turn: submitted.turn }
						}
						return submitted.status === "not_found" ? null : { refused: refusalOf(submitted) }
					}
					const { turn } = submitted
					const events = [
						...submitted.earlierEvents,
						...(submitted.event === null ? [] : [submitted.event]),
					]
					for (const event of events) {
						yield* bus.publish(input.session_id, event)
						if (messages.some(({ event_id }) => event_id === event.eventId)) {
							yield* stub.claimIdempotency({
								key_hash: `runner:evt:${event.eventId}`,
								fingerprint: event.eventId,
								result_json: JSON.stringify({ event, turn, started: true }),
							})
						}
					}
					const batch = messages.map(({ id, text, images }): QueuedTurnMessage => ({
						text,
						images: images ?? [],
						event_id: id,
						turn,
					}))
					const runtime = decodeSessionRuntimeJson(submitted.details.runtime_json)
					const runRow = yield* appendAndPublish(input.session_id, {
						eventId: submittedSessionEventId(input.session_id, `running:${turn}`),
						turn,
						type: "session.status_running",
						payload: {
							type: "session.status_running",
							turn,
							...(runtime === undefined ? {} : { runtime }),
						},
					})
					yield* publishSessionWebhook(
						input.workspace_id,
						input.session_id,
						runRow,
						"session.status_run_started",
						turnCtx.preloadedWebhooks,
					)
					return {
						alreadyStarted: false as const,
						turn,
						batch,
						preloadedReads: turnCtx.preloadedReads,
					}
				}),
			)
			if (started === null) {
				return { started: false, turn: 0 }
			}
			if (started === "overtaken") {
				// Another message took the first turn, so these are sent as any later message is.
				let turn = 0
				for (const { id, payload: _payload, ...message } of messages) {
					const sent = yield* sendUserMessage({
						...message,
						event_id: id,
						session_id: input.session_id,
						workspace_id: input.workspace_id,
						...(input.automationId === undefined ? {} : { automationId: input.automationId }),
						...(id !== last.id || input.output === undefined ? {} : { output: input.output }),
					})
					if (sent.status === "concurrency_limited") {
						return { started: false, turn: 0, concurrency_limited: { limit: sent.limit } }
					}
					if (sent.status !== "ok") {
						return { started: false, turn: 0, refused: sent }
					}
					turn = sent.turn
				}
				return { started: false, turn }
			}
			if ("refused" in started) {
				return { started: false, turn: 0, refused: started.refused }
			}
			if ("limited" in started) {
				return { started: false, turn: 0, concurrency_limited: { limit: started.limited } }
			}
			if (started.alreadyStarted) {
				return { started: false, turn: started.turn }
			}
			yield* forkTurnExecution(
				input.session_id,
				started.turn,
				1,
				started.batch,
				undefined,
				started.preloadedReads,
				true,
				input.messages[0]?.actor ?? null,
			)
			return { started: true, turn: started.turn }
		})

	/** The running turn, once its harness has the message; undefined when no turn can still read it. */
	const steerRunningTurn = (
		sessionId: SessionId,
		{ state, details }: Pick<SessionSnapshot, "state" | "details">,
		eventId: string,
		text: string,
	): Effect.Effect<number | undefined> => {
		if (turnExecutor === undefined || !acceptsSteering({ state, details })) {
			return Effect.undefined
		}
		const { turn } = state
		const runtime = decodeSessionRuntimeJson(details.runtime_json)
		return turnExecutor
			.steerTurn(
				conversationName(sessionId, runtime?.generation),
				turnOperationId(turn),
				`${turnOperationId(turn)}:steer:${eventId}`,
				text,
			)
			.pipe(
				Effect.retry({ times: 1 }),
				Effect.catch((error) =>
					Effect.as(Effect.logWarning("Message not steered; queued", error), "idle" as const),
				),
				Effect.map((steered) => (steered === "steered" ? turn : undefined)),
			)
	}

	const steerQueuedMessage: SessionRunnerService["steerQueuedMessage"] = (input) =>
		withSessionLock(
			input.session_id,
			Effect.gen(function* () {
				const stub = sessions.forSession(input.session_id)
				const snapshot = yield* stub.getSnapshot()
				if (
					snapshot === null ||
					snapshot.meta.tenantId !== input.workspace_id ||
					snapshot.details.deleted
				) {
					return { status: "not_waiting" as const }
				}
				const waiting = (yield* stub.listPendingInputs()).find(
					({ inputId }) => inputId === input.input_id,
				)
				if (waiting === undefined) {
					return { status: "not_waiting" as const }
				}
				if (yield* tenants.workspacePaused(input.workspace_id)) {
					return { status: "workspace_paused" as const }
				}
				const { turn: ownTurn, text } = waiting.payload
				const asked = decodeSessionExtendedContext(snapshot.details.system_context_json)
				if (needsOwnTurn(waiting.payload, asked)) {
					return { status: "needs_own_turn" as const }
				}
				if (snapshot.state.status !== "running") {
					return { status: "no_turn" as const }
				}
				// Its own sender: v0.0.9 gave one waiting turn the messages of several.
				const sent = (yield* stub.readTurnEvents(ownTurn, ["user.message"])).find(
					({ eventId }) => eventId === input.input_id,
				)
				const actor = Option.getOrUndefined(decodeStoredActor(sent?.payloadJson))?.actor ?? null
				if ((yield* stub.getTurnActor(snapshot.state.turn)) !== actor) {
					return { status: "other_sender" as const }
				}
				const turn = yield* steerRunningTurn(input.session_id, snapshot, input.input_id, text)
				const mark = turn === undefined ? null : yield* stub.steerPendingInput(input.input_id, turn)
				if (turn === undefined || mark === null) {
					return { status: "no_turn" as const }
				}
				yield* bus.publish(input.session_id, mark)
				return { status: "ok" as const, turn }
			}),
		)

	const submitUserMessage: SessionRunnerService["sendUserMessage"] = (input) =>
		Effect.gen(function* () {
			const outcome = yield* withSessionLock(
				input.session_id,
				Effect.gen(function* () {
					const stub = sessions.forSession(input.session_id)
					const snapshot = yield* stub.getSnapshot()
					if (
						snapshot === null ||
						snapshot.meta.tenantId !== input.workspace_id ||
						snapshot.details.deleted
					) {
						return { result: { status: "not_found" as const }, fork: null }
					}
					const runnerKey =
						input.event_id === undefined ? undefined : `runner:evt:${input.event_id}`
					if (runnerKey !== undefined && input.event_id !== undefined) {
						const claim = yield* stub.claimIdempotency({
							key_hash: runnerKey,
							fingerprint: input.event_id,
							result_json: "{}",
						})
						if (claim.status === "reused" && claim.result_json !== "{}") {
							const cached = Option.getOrUndefined(
								decodeCachedUserMessageReceipt(claim.result_json),
							)
							if (cached !== undefined) {
								return {
									result: {
										status: "ok" as const,
										event: cached.event,
										turn: cached.turn,
										started: cached.started,
									},
									fork: null,
								}
							}
						}
					}
					const nowMs = yield* Clock.currentTimeMillis
					const eventId =
						input.event_id ?? sessionEventId(input.session_id, `${nowMs}_${yield* nextUuid()}`)
					// Asked ahead of every refusal, and of what a steer or a turn would do with the message again.
					const taken = input.event_id === undefined ? null : yield* stub.findInput(eventId)
					const alreadyTaken = (event: SessionEventRow, started: boolean) =>
						Effect.gen(function* () {
							if (runnerKey !== undefined && input.event_id !== undefined) {
								yield* stub.claimIdempotency({
									key_hash: runnerKey,
									fingerprint: input.event_id,
									result_json: JSON.stringify({ event, turn: event.turn, started }),
								})
							}
							return {
								result: { status: "ok" as const, event, turn: event.turn, started },
								fork: null,
							}
						})
					if (taken?.status === "dropped") {
						return { result: { status: "terminated" as const }, fork: null }
					}
					if (taken?.status === "taken") {
						return yield* alreadyTaken(taken.event, taken.event.turn <= snapshot.state.turn)
					}
					const eventPayload = {
						type: "user.message",
						content: input.blocks ?? [{ type: "text", text: input.text }],
						...(input.images !== undefined && input.images.length > 0
							? { images: input.images }
							: {}),
						...(input.incoming_event === undefined ? {} : { incoming_event: input.incoming_event }),
						...(input.actor === undefined ? {} : { actor: input.actor }),
						...(input.started_for === undefined ? {} : { started_for: input.started_for }),
						...(input.traceparent === undefined ? {} : { traceparent: input.traceparent }),
					}
					const willStartTurn = snapshot.state.status === "idle" && !snapshot.details.archived
					let preloadedReads: PreloadedTurnReadsValue | undefined
					let preloadedWebhooks: PreloadedWebhookFirstPageValue | undefined
					let runningClaimSeq: number | null = null
					let admission: TenantAdmissionPlace | null = null
					if (willStartTurn) {
						const turnCtx = yield* readTurnStartContext(
							input.workspace_id,
							snapshot.meta.agentId,
							snapshot.meta.agentVersion,
							snapshot.meta.environmentId,
							input.session_id,
							true,
							input.admission,
						)
						if (
							taken !== null &&
							(turnCtx.paused || (turnCtx.limited !== null && turnCtx.admission === null))
						) {
							return yield* alreadyTaken(taken.event, false)
						}
						if (turnCtx.paused) {
							return { result: { status: "workspace_paused" as const }, fork: null }
						}
						if (turnCtx.limited !== null) {
							if (turnCtx.admission === null) {
								return {
									result: { status: "concurrency_limited" as const, limit: turnCtx.limited },
									fork: null,
								}
							}
							admission = turnCtx.admission
						} else {
							preloadedReads = turnCtx.preloadedReads
							preloadedWebhooks = turnCtx.preloadedWebhooks
							runningClaimSeq = turnCtx.runningClaimSeq
						}
					} else if (yield* tenants.workspacePaused(input.workspace_id)) {
						return taken === null
							? { result: { status: "workspace_paused" as const }, fork: null }
							: yield* alreadyTaken(taken.event, false)
					}
					// A text message told to steer reaches the model before the running turn's next call, instead of
					// waiting for the turn to end. Steered only once the harness admits it, so a refusal or failure queues it.
					let steeredTurn: number | undefined
					if (
						taken === null &&
						input.while_running === "steer" &&
						input.output === undefined &&
						input.verify === undefined &&
						input.run_spend_limit_micro_usd === undefined &&
						input.replay === undefined &&
						(input.images ?? []).length === 0 &&
						(input.steers_own_turn_only !== true ||
							(yield* stub.getTurnActor(snapshot.state.turn)) === (input.actor ?? null))
					) {
						steeredTurn = yield* steerRunningTurn(input.session_id, snapshot, eventId, input.text)
					}
					const submitted = yield* stub.submitUserInput({
						runId: yield* nextUuid(),
						expectedTenantId: input.workspace_id,
						inputId: eventId,
						...(input.automationId === undefined ? {} : { automationId: input.automationId }),
						text: input.text,
						images: input.images ?? [],
						maxPending: MAX_PENDING_USER_MESSAGES,
						eventPayload,
						...(steeredTurn === undefined ? {} : { steeredTurn }),
						...(admission === null ? {} : { awaitingAdmission: true }),
						...(input.output === undefined ? {} : { output: input.output }),
						...(input.verify === undefined ? {} : { verify: input.verify }),
						...(input.replay === undefined ? {} : { replay: input.replay }),
						...(input.run_spend_limit_micro_usd === undefined
							? {}
							: { run_spend_limit_micro_usd: input.run_spend_limit_micro_usd }),
					})
					if (submitted.status !== "started") {
						yield* releaseRunningClaim(input.workspace_id, input.session_id, runningClaimSeq)
					}
					if (admission !== null) {
						yield* submitted.status === "queued"
							? stub.awaitAdmission(admission.expires_at)
							: tenants.forTenant(input.workspace_id).leaveAdmissionQueue(input.session_id)
					}
					if (submitted.status === "not_found") {
						return { result: { status: "not_found" as const }, fork: null }
					}
					if (
						submitted.status === "archived" ||
						submitted.status === "paused" ||
						submitted.status === "queue_full"
					) {
						return { result: refusalOf(submitted), fork: null }
					}
					if (submitted.status === "duplicate") {
						return yield* alreadyTaken(submitted.event, submitted.started)
					}
					const event = submitted.event
					if (event === null) {
						return yield* Effect.die(new Error("submitUserInput returned null event"))
					}
					yield* bus.publish(input.session_id, event)
					if (submitted.status === "queued" || submitted.status === "steered") {
						if (runnerKey !== undefined && input.event_id !== undefined) {
							yield* stub.claimIdempotency({
								key_hash: runnerKey,
								fingerprint: input.event_id,
								result_json: JSON.stringify({ event, turn: submitted.turn, started: false }),
							})
						}
						const queue: MessageQueue | null =
							submitted.status === "steered"
								? null
								: admission === null
									? { reason: "running_turn" }
									: { reason: "running_session_limit", position: admission.position }
						if (queue?.reason === "running_session_limit") {
							yield* appendAndPublish(input.session_id, {
								eventId: queuedInputEventId(input.session_id, eventId),
								// The turn it waits for has no events yet; a dropped message must not leave it one.
								turn: snapshot.state.turn,
								type: "session.status_queued",
								payload: { type: "session.status_queued", turn: submitted.turn, ...queue },
							})
						}
						return {
							result: { status: "ok" as const, event, turn: submitted.turn, started: false, queue },
							fork: null,
							startsWaiting: submitted.status === "queued" && submitted.startsWaiting === true,
						}
					}
					const turn = submitted.turn
					const msg: QueuedTurnMessage = {
						text: input.text,
						images: input.images ?? [],
						event_id: eventId,
						turn,
					}
					const batch = [...submitted.priorInputs, msg]
					const runtime = decodeSessionRuntimeJson(submitted.details.runtime_json)
					const runRow = yield* appendAndPublish(input.session_id, {
						eventId: submittedSessionEventId(input.session_id, `running:${turn}`),
						turn,
						type: "session.status_running",
						payload: {
							type: "session.status_running",
							turn,
							...(runtime === undefined ? {} : { runtime }),
						},
					})
					yield* publishSessionWebhook(
						input.workspace_id,
						input.session_id,
						runRow,
						"session.status_run_started",
						preloadedWebhooks,
					)
					if (runnerKey !== undefined && input.event_id !== undefined) {
						yield* stub.claimIdempotency({
							key_hash: runnerKey,
							fingerprint: input.event_id,
							result_json: JSON.stringify({ event, turn, started: true }),
						})
					}
					return {
						result: { status: "ok" as const, event, turn, started: true, queue: null },
						fork: {
							turn,
							batch,
							preloadedReads,
							// A message that joins waiting ones runs as the first of them.
							openedBy: submitted.priorInputs.length === 0 ? (input.actor ?? null) : undefined,
						},
					}
				}),
			)
			if ("startsWaiting" in outcome && outcome.startsWaiting) {
				yield* drainPendingIntoTurn(input.session_id, input.workspace_id, false)
			}
			if (outcome.fork !== null) {
				yield* forkTurnExecution(
					input.session_id,
					outcome.fork.turn,
					1,
					outcome.fork.batch,
					undefined,
					outcome.fork.preloadedReads,
					true,
					outcome.fork.openedBy,
				)
			}
			return outcome.result
		})

	const sendSystemMessage: SessionRunnerService["sendSystemMessage"] = (input) =>
		withSessionLock(
			input.session_id,
			Effect.gen(function* () {
				const stub = sessions.forSession(input.session_id)
				const snapshot = yield* stub.getSnapshot()
				if (snapshot === null || snapshot.meta.tenantId !== input.workspace_id) {
					return { status: "not_found" as const }
				}
				const { state, details } = snapshot
				const runnerKey = input.event_id === undefined ? undefined : `runner:evt:${input.event_id}`
				if (runnerKey !== undefined && input.event_id !== undefined) {
					const claim = yield* stub.claimIdempotency({
						key_hash: runnerKey,
						fingerprint: input.event_id,
						result_json: "{}",
					})
					if (claim.status === "reused" && claim.result_json !== "{}") {
						const cached = Option.getOrUndefined(decodeCachedEventReceipt(claim.result_json))
						if (cached !== undefined) {
							return { status: "ok" as const, event: cached.event }
						}
					}
				}
				if (details.deleted) {
					return { status: "not_found" as const }
				}
				if (details.archived || state.status === "terminated") {
					return { status: "terminated" as const }
				}
				if (state.status === "paused") {
					return { status: "awaiting_action" as const }
				}
				const blocks = input.blocks ?? [{ type: "text", text: input.text }]
				const contentJsonLen = JSON.stringify(blocks).length
				const ext = decodeSessionExtendedContext(details.system_context_json)
				const currentLen = ext.system_context_length ?? 0
				if (currentLen + contentJsonLen > MAX_AGENT_SYSTEM_LENGTH) {
					return { status: "context_full" as const }
				}
				const nowMs = yield* Clock.currentTimeMillis
				const event = yield* appendAndPublish(input.session_id, {
					eventId: input.event_id ?? sessionEventId(input.session_id, `sys:${nowMs}`),
					turn: state.turn,
					type: "system.message",
					payload: {
						type: "system.message",
						content: blocks,
					},
					systemMessage: { text: input.text, length: contentJsonLen },
				})
				if (runnerKey !== undefined && input.event_id !== undefined) {
					yield* stub.claimIdempotency({
						key_hash: runnerKey,
						fingerprint: input.event_id,
						result_json: JSON.stringify({ event }),
					})
				}
				return { status: "ok" as const, event }
			}),
		)

	// A message sent while the turn waits for answers ends that turn as an interrupt does, so its
	// waiting calls never run, and then starts the next turn.
	const sendUserMessage: SessionRunnerService["sendUserMessage"] = (input) =>
		Effect.gen(function* () {
			const first = yield* submitUserMessage(input)
			if (first.status !== "queue_full" || first.awaiting_action !== true) {
				return first
			}
			const stopped = yield* sendUserInterrupt({
				session_id: input.session_id,
				workspace_id: input.workspace_id,
				...(input.event_id === undefined ? {} : { event_id: `${input.event_id}_interrupt` }),
			})
			return stopped.status === "ok" ? yield* submitUserMessage(input) : first
		})

	const changeContext: SessionRunnerService["changeContext"] = (input) => {
		const { idempotency } = input
		const change = executeChangeContext({ sessions, tenants, turns: turnExecutor }, input).pipe(
			Effect.tap((result) =>
				Effect.gen(function* () {
					if (result.status !== "changed" || input.change._tag !== "Reset") {
						return
					}
					const { summary } = input.change
					const { turn } = yield* sessions.forSession(input.session_id).getState()
					yield* updateExtendedContext(input.session_id, (current) => ({
						...current,
						published: retainReset(current.published ?? [], turn, summary),
					}))
				}),
			),
		)
		if (idempotency === undefined) {
			return withSessionLock(input.session_id, change)
		}
		// A lock of its own: a repeat waits for the first, and messages do not wait for a summary.
		return withSessionLock(
			`context:${input.session_id}`,
			Effect.gen(function* () {
				const stub = sessions.forSession(input.session_id)
				const snapshot = yield* stub.getSnapshot()
				if (
					snapshot === null ||
					snapshot.meta.tenantId !== input.workspace_id ||
					snapshot.details.deleted
				) {
					return { status: "not_found" as const }
				}
				const claim = yield* stub.claimIdempotency({ ...idempotency, result_json: "{}" })
				if (claim.status === "conflict") {
					return { status: "conflict" as const }
				}
				const kept =
					claim.status === "reused"
						? Option.getOrUndefined(decodeContextChangeReceipt(claim.result_json))
						: undefined
				if (kept !== undefined) {
					return kept
				}
				const result = yield* change
				if (result.status === "changed" || result.status === "unchanged") {
					yield* stub.claimIdempotency({ ...idempotency, result_json: JSON.stringify(result) })
				}
				return result
			}),
		)
	}

	const sendUserInterrupt: SessionRunnerService["sendUserInterrupt"] = (input) =>
		Effect.gen(function* () {
			const outcome = yield* withSessionLock(
				input.session_id,
				Effect.gen(function* () {
					const stub = sessions.forSession(input.session_id)
					const snapshot = yield* stub.getSnapshot()
					if (snapshot === null || snapshot.meta.tenantId !== input.workspace_id) {
						return { result: { status: "not_found" as const }, after: null }
					}
					const { state, details } = snapshot
					if (input.expected_turn !== undefined && state.turn !== input.expected_turn) {
						return { result: { status: "not_found" as const }, after: null }
					}
					const runnerKey =
						input.event_id === undefined ? undefined : `runner:evt:${input.event_id}`
					if (runnerKey !== undefined && input.event_id !== undefined) {
						const claim = yield* stub.claimIdempotency({
							key_hash: runnerKey,
							fingerprint: input.event_id,
							result_json: "{}",
						})
						if (claim.status === "reused" && claim.result_json !== "{}") {
							const cached = Option.getOrUndefined(decodeCachedEventReceipt(claim.result_json))
							if (cached !== undefined) {
								return { result: { status: "ok" as const, event: cached.event }, after: null }
							}
						}
					}
					if (details.deleted) {
						return { result: { status: "not_found" as const }, after: null }
					}
					if (details.archived || state.status === "terminated") {
						return { result: { status: "terminated" as const }, after: null }
					}
					const nowMs = yield* Clock.currentTimeMillis
					const runtime = decodeSessionRuntimeJson(details.runtime_json)
					const wasPaused = state.status === "paused"
					const event = yield* appendAndPublish(input.session_id, {
						eventId: input.event_id ?? sessionEventId(input.session_id, `int:${nowMs}`),
						turn: state.turn,
						type: "user.interrupt",
						payload: {
							type: "user.interrupt",
							turn: state.turn,
							...(input.actor === undefined ? {} : { actor: input.actor }),
						},
					})
					// Stored once the stop is: until then a retry has to stop the turn itself.
					const storeReceipt =
						runnerKey === undefined || input.event_id === undefined
							? Effect.void
							: stub.claimIdempotency({
									key_hash: runnerKey,
									fingerprint: input.event_id,
									result_json: JSON.stringify({ event }),
								})
					// No turn to stop: the stored event alone keeps the ends of processes from starting one. A retry
					// gets the event as first stored, whose turn may be over while a later one runs.
					if (event.turn !== state.turn || (state.status !== "running" && !wasPaused)) {
						yield* storeReceipt
						return { result: { status: "ok" as const, event }, after: null }
					}
					if (wasPaused) {
						yield* endSegment(input.session_id, input.workspace_id, {
							turn: state.turn,
							segment: details.model_requests_started,
							// An object that an older release left between storing the pause and closing the request has one.
							openRequestId: details.open_model_request_id,
							usage: EMPTY_MODEL_USAGE,
							ending: { type: "dismissed" },
						})
						yield* syncTenantIndex(input.workspace_id, input.session_id, "idle", false, LISTED)
						yield* storeReceipt
						return {
							result: { status: "ok" as const, event },
							after: {
								kind: "paused" as const,
								turn: state.turn,
								runtime,
							},
						}
					}
					const segment = details.model_requests_started
					const openRequestId = details.open_model_request_id
					yield* stub.patchDetails({ interrupted: true })
					yield* updateExtendedContext(input.session_id, (cur) => ({
						...cur,
						preview: {
							...EMPTY_PREVIEW_STATE,
							stopped_request_id:
								openRequestId ??
								`${segmentKey(input.session_id, state.turn, Math.max(1, segment))}:req:${Math.max(1, segment)}`,
						},
					}))
					yield* storeReceipt
					return {
						result: { status: "ok" as const, event },
						after: {
							kind: "running" as const,
							turn: state.turn,
							segment,
							openRequestId,
							runtime,
						},
					}
				}),
			)
			if (outcome.after !== null) {
				const harness = Option.getOrUndefined(harnessOpt)
				if (outcome.after.kind === "paused") {
					const { turn, runtime } = outcome.after
					if (harness !== undefined) {
						yield* forkBackground(
							harness
								.interrupt({
									session_id: input.session_id,
									turn,
									...(runtime === undefined ? {} : { runtime }),
								})
								.pipe(Effect.ignore),
							scope,
						)
					}
					yield* maybeDrainPendingQueue(input.session_id, input.workspace_id, {
						type: "interrupted",
					})
				} else {
					yield* stopHarnessTurn(input.session_id, input.workspace_id, outcome.after)
				}
			}
			return outcome.result
		})

	const commitAnswer = (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
		input: Parameters<SessionStub["commitToolAnswer"]>[0],
	) =>
		Effect.gen(function* () {
			const answer = yield* sessions.forSession(sessionId).commitToolAnswer(input)
			if (answer === null) {
				return null
			}
			for (const row of [answer.event, answer.status]) {
				if (row !== undefined) {
					yield* bus.publish(sessionId, row)
				}
			}
			if (answer.fork !== null && answer.status !== undefined) {
				yield* publishSessionWebhook(
					workspaceId,
					sessionId,
					answer.status,
					"session.status_run_started",
				)
				yield* syncTenantIndex(workspaceId, sessionId, "running", false, LISTED)
			}
			return answer
		})

	const expireUnansweredActions: SessionRunnerService["expireUnansweredActions"] = (
		sessionId,
		workspaceId,
		nowMs,
	) =>
		Effect.gen(function* () {
			const fork = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const stub = sessions.forSession(sessionId)
					const snapshot = yield* stub.getSnapshot()
					if (snapshot === null || snapshot.meta.tenantId !== workspaceId) {
						return null
					}
					const { state, details } = snapshot
					if (
						details.deleted ||
						details.archived ||
						details.interrupted ||
						(state.status !== "running" && state.status !== "paused")
					) {
						return null
					}
					const due = (yield* stub.listPendingToolConfirmations(state.turn)).filter(
						(call) => call.expires_at !== null && call.expires_at <= nowMs,
					)
					for (const call of due) {
						const answer = yield* commitAnswer(sessionId, workspaceId, {
							turn: state.turn,
							decision: { id: call.id, status: "expired" },
						})
						if (answer !== null && answer.fork !== null) {
							return answer.fork
						}
					}
					return null
				}),
			)
			if (fork !== null) {
				yield* forkTurnExecution(sessionId, fork.turn, fork.segment, null)
			}
		})

	/** Answers one pending call of the running turn, once per event ID. */
	const answerPending = <Refusal extends "question">(
		input: {
			readonly session_id: SessionId
			readonly workspace_id: WorkspaceId
			readonly tool_use_id: string
			readonly event_id?: string
		},
		kind: "confirmation" | "custom_tool",
		answerTo: (
			pending: {
				readonly id: string
				readonly turn: number
				readonly tool_name: string
				readonly input_json: string
			},
			nowMs: number,
		) => Pick<Parameters<typeof commitAnswer>[2], "decision" | "event"> | Refusal,
	) =>
		Effect.gen(function* () {
			const outcome = yield* withSessionLock(
				input.session_id,
				Effect.gen(function* () {
					const stub = sessions.forSession(input.session_id)
					const snapshot = yield* stub.getSnapshot()
					if (snapshot === null || snapshot.meta.tenantId !== input.workspace_id) {
						return { result: { status: "not_found" as const }, fork: null }
					}
					const { state, details } = snapshot
					const runnerKey =
						input.event_id === undefined ? undefined : `runner:evt:${input.event_id}`
					if (runnerKey !== undefined && input.event_id !== undefined) {
						const claim = yield* stub.claimIdempotency({
							key_hash: runnerKey,
							fingerprint: input.event_id,
							result_json: "{}",
						})
						if (claim.status === "reused" && claim.result_json !== "{}") {
							const cached = Option.getOrUndefined(decodeCachedActionReceipt(claim.result_json))
							if (cached !== undefined) {
								return {
									result: { status: "ok" as const, event: cached.event, resumed: cached.resumed },
									fork: null,
								}
							}
						}
					}
					if (details.deleted) {
						return { result: { status: "not_found" as const }, fork: null }
					}
					if (details.archived || state.status === "terminated") {
						return { result: { status: "terminated" as const }, fork: null }
					}
					if (details.interrupted || (state.status !== "running" && state.status !== "paused")) {
						return { result: { status: "not_pending" as const }, fork: null }
					}
					const confirmationId = toolConfirmationId(input.session_id, input.tool_use_id)
					const existing = yield* stub.getToolConfirmation(confirmationId)
					if (
						existing === null ||
						existing.status !== "pending" ||
						existing.kind !== kind ||
						existing.turn !== state.turn
					) {
						const answered =
							existing?.status === "approved" || existing?.status === "denied"
								? { answered: existing.status }
								: {}
						return { result: { status: "not_pending" as const, ...answered }, fork: null }
					}
					const nowMs = yield* Clock.currentTimeMillis
					const given = answerTo({ ...existing, id: confirmationId }, nowMs)
					if (typeof given === "string") {
						return { result: { status: given }, fork: null }
					}
					const answer = yield* commitAnswer(input.session_id, input.workspace_id, {
						turn: existing.turn,
						...(runnerKey === undefined ? {} : { receiptKey: runnerKey }),
						...given,
					})
					if (answer?.event === undefined) {
						return { result: { status: "not_pending" as const }, fork: null }
					}
					return {
						result: { status: "ok" as const, event: answer.event, resumed: answer.fork !== null },
						fork: answer.fork,
					}
				}),
			)
			if (outcome.fork !== null) {
				yield* forkTurnExecution(input.session_id, outcome.fork.turn, outcome.fork.segment, null)
			}
			return outcome.result
		})

	const answerToolConfirmation: SessionRunnerService["answerToolConfirmation"] = (input) =>
		answerPending<never>(input, "confirmation", (existing, nowMs) => ({
			decision: {
				id: existing.id,
				status: input.allow ? "approved" : "denied",
				approved: input.allow,
				result_json:
					input.edited_input !== undefined
						? JSON.stringify({ edited_input: input.edited_input })
						: input.deny_message === undefined || input.deny_message === null
							? null
							: JSON.stringify({ deny_message: input.deny_message }),
			},
			event: {
				eventId:
					input.event_id ??
					sessionEventId(input.session_id, `confirm:${input.tool_use_id}:${nowMs}`),
				turn: existing.turn,
				type: "user.tool_confirmation",
				payload: {
					type: "user.tool_confirmation",
					...(input.actor === undefined ? {} : { actor: input.actor }),
					tool_use_id: input.tool_use_id,
					result: input.allow ? "allow" : "deny",
					...(input.deny_message === undefined ||
					input.deny_message === null ||
					input.deny_message === ""
						? {}
						: { deny_message: input.deny_message }),
					...(input.edited_input === undefined
						? {}
						: {
								edited_input: input.edited_input,
								original_input: decodeJsonObject(existing.input_json),
							}),
				},
			},
		}))

	const returnCustomToolResult: SessionRunnerService["returnCustomToolResult"] = (input) =>
		answerPending<"question">(input, "custom_tool", (existing, nowMs) =>
			existing.tool_name === ASK_USER_TOOL && input.source !== "user.answer"
				? "question"
				: {
						decision: {
							id: existing.id,
							status: "returned",
							result_json: JSON.stringify({
								text: input.text,
								images: input.images ?? [],
								is_error: input.is_error ?? false,
							}),
						},
						event: {
							eventId:
								input.event_id ??
								sessionEventId(input.session_id, `toolres:${input.tool_use_id}:${nowMs}`),
							turn: existing.turn,
							type: "user.custom_tool_result",
							payload: {
								type: "user.custom_tool_result",
								...(input.actor === undefined ? {} : { actor: input.actor }),
								custom_tool_use_id: input.tool_use_id,
								content: input.content ?? [{ type: "text" as const, text: input.text }],
								...(input.is_error ? { is_error: true as const } : {}),
							},
						},
					},
		)

	const archiveSession = (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
		teardown = true,
	): Effect.Effect<SessionViewSnapshot | null> =>
		Effect.gen(function* () {
			const archived = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const stub = sessions.forSession(sessionId)
					const snapshot = yield* stub.getSnapshot()
					if (snapshot === null || snapshot.meta.tenantId !== workspaceId) {
						return { found: false as const }
					}
					const { state, details } = snapshot
					if (details.deleted) {
						return { found: false as const }
					}
					if (details.archived && state.status === "terminated") {
						return { found: true as const, justArchived: false as const }
					}
					const runningEntry = activeTurnEntries.get(sessionId)
					if (runningEntry !== undefined) {
						yield* Fiber.interrupt(runningEntry.fiber).pipe(Effect.ignore)
						activeTurnEntries.delete(sessionId)
					}
					const archiving = yield* stub.archive()
					if (archiving === null) {
						return { found: true as const, justArchived: false as const }
					}
					for (const row of archiving.events) {
						yield* bus.publish(sessionId, row)
					}
					const termRow = archiving.terminated
					activeTurnInputs.delete(`${sessionId}:${state.turn}`)
					// The archive's job publishes this webhook until it is delivered, unless it is settled here.
					yield* lifecycleBoundary("archive.webhook", sessionId)
					const webhookEvents = Option.getOrUndefined(webhookEventsOpt)
					if (webhookEvents !== undefined) {
						yield* webhookEvents
							.publish(
								sessionWebhookEvent(
									workspaceId,
									sessionId,
									{ seq: termRow.seq, occurred_at: termRow.createdAt },
									"session.status_terminated",
								),
							)
							.pipe(
								Effect.andThen(stub.settleArchiveWebhook()),
								Effect.catchDefect(() => Effect.void),
							)
					}
					yield* lifecycleBoundary("archive.tenant_index", sessionId)
					yield* syncTenantIndex(workspaceId, sessionId, "terminated", false, ARCHIVED)
					return { found: true as const, justArchived: true as const }
				}),
			)
			if (!archived.found) {
				return null
			}
			if (archived.justArchived && teardown) {
				const outputSaves = activeOutputSaves.get(sessionId)
				// A failure stays queued as the session's archive teardown alarm, which retries it.
				const teardownNow = sessions
					.forSession(sessionId)
					.driveArchiveTeardown()
					.pipe(Effect.catchDefect(() => Effect.succeed(false)))
				if (outputSaves === undefined) {
					yield* teardownNow
				} else {
					const afterSave = yield* forkBackground(
						Fiber.awaitAll(outputSaves).pipe(Effect.andThen(teardownNow), Effect.asVoid),
						scope,
					)
					yield* Fiber.await(afterSave).pipe(Effect.timeoutOption(ARCHIVE_ANSWER_WAIT))
				}
			}
			return yield* readSnapshot(sessionId, workspaceId)
		})

	const deleteSession = (sessionId: SessionId, workspaceId: WorkspaceId): Effect.Effect<boolean> =>
		Effect.gen(function* () {
			const stub = sessions.forSession(sessionId)
			const meta = yield* getMetaOrNull(stub)
			if (meta === null || meta.tenantId !== workspaceId) {
				return false
			}
			const retryFiber = activeInterruptRetries.get(sessionId)
			if (retryFiber !== undefined) {
				yield* Fiber.interrupt(retryFiber).pipe(Effect.ignore)
				activeInterruptRetries.delete(sessionId)
			}
			if (!(yield* stub.requestDeletion({ workspaceId }))) {
				return false
			}
			yield* lifecycleBoundary("delete.archive", sessionId)
			yield* archiveSession(sessionId, workspaceId, false)
			const begun = yield* stub.beginDeletion({ workspaceId })
			sessionLocks.delete(sessionId)
			if (begun.status === "not_found") {
				return false
			}
			// A failed step stays queued as the deletion alarm, which retries it until cleanup finishes.
			yield* stub.driveDeletionCleanup().pipe(
				Effect.catchDefect(() => Effect.void),
				Effect.asVoid,
			)
			return true
		})

	const forkSession: SessionRunnerService["forkSession"] = (input) =>
		withSessionLock(
			input.new_session_id,
			executeForkSession(
				{
					sessions,
					tenants,
					repos: Option.getOrUndefined(repoClientOpt),
					turns: turnExecutor,
					openSession,
				},
				input,
			),
		)

	const waitForTurnSettlement: SessionRunnerService["waitForTurnSettlement"] = (
		sessionId,
		turn,
		timeout = "120 seconds",
	) => {
		const isSettled = (snap: SessionViewSnapshot | null) =>
			snap !== null && snap.turn >= turn && (snap.status === "idle" || snap.status === "terminated")
		// A terminated session never reaches a later turn, so the wait ends there without it settling.
		const isOver = (snap: SessionViewSnapshot | null) =>
			isSettled(snap) || snap?.status === "terminated"
		return Effect.gen(function* () {
			const opened = yield* Effect.result(bus.open(sessionId))
			if (Result.isFailure(opened)) {
				const current = yield* readSnapshot(sessionId)
				if (isOver(current)) {
					return { settled: isSettled(current), snapshot: current }
				}
				const polled = yield* Effect.gen(function* () {
					for (;;) {
						yield* Effect.sleep("50 millis")
						const next = yield* readSnapshot(sessionId)
						if (isOver(next)) {
							return next
						}
					}
				}).pipe(Effect.timeoutOption(timeout))
				if (Option.isSome(polled)) {
					return { settled: isSettled(polled.value), snapshot: polled.value }
				}
				return { settled: false, snapshot: yield* readSnapshot(sessionId) }
			}
			const sub = opened.success
			return yield* Effect.gen(function* () {
				const current = yield* readSnapshot(sessionId)
				if (isOver(current)) {
					return { settled: isSettled(current), snapshot: current }
				}
				const arrived = yield* sub.stream.pipe(
					Stream.filter(
						(event) =>
							event.type === "session.status_terminated" ||
							(event.turn >= turn && event.type === "session.status_idle"),
					),
					Stream.take(1),
					Stream.runCollect,
					Effect.timeoutOption(timeout),
				)
				const after = yield* readSnapshot(sessionId)
				return {
					settled:
						isSettled(after) ||
						(Option.isSome(arrived) && arrived.value.some((event) => event.turn >= turn)),
					snapshot: after,
				}
			}).pipe(Effect.ensuring(sub.close))
		})
	}

	const beginModelUsage: SessionRunnerService["beginModelUsage"] = (input) =>
		Effect.gen(function* () {
			const stub = sessions.forSession(input.session_id)
			const nowMs = yield* Clock.currentTimeMillis
			const snapshot = input.snapshot ?? (yield* stub.getSnapshot())
			if (snapshot === null) {
				return yield* Effect.die(new Error("SessionDO has not been initialized"))
			}
			if (!acceptsModelRequest(snapshot.state, input)) {
				return { allowed: false as const, reason: "turn_ended" as const }
			}
			const { agentId } = snapshot.meta
			const budget = yield* workspaceBudgetAdmission({
				workspaceId: input.workspace_id,
				agentId,
				sessionId: input.session_id,
				nowMs,
			})
			// Refusing a turn's call ends the turn through its failure; calls already sent finish.
			const refuse = (reason: "budget_reached" | "budget_unavailable", limit: SpendStopLimit) =>
				Effect.as(
					isContextChangeRequest(input.request_id)
						? Effect.void
						: stub.applyAction({ type: "spend_refused", reason, limit }),
					{ allowed: false as const, reason },
				)
			if (budget === "blocked" || budget === "unavailable" || budget === "unpriced") {
				return yield* refuse(
					budget === "blocked" ? "budget_reached" : "budget_unavailable",
					budget === "unavailable" ? "unread" : "workspace",
				)
			}
			const run = yield* reportToRun(
				decodeSessionExtendedContext(snapshot.details.system_context_json).budget_run_id ===
					undefined
					? null
					: yield* stub.getRunBudgetReport(input.request_id, input.turn),
			)
			if (run === "unread") {
				return yield* refuse("budget_unavailable", run)
			}
			if (run === "budget_reached" || run === "budget_unavailable") {
				return yield* refuse(run, "automation_run")
			}
			const parent = subagentParentOf(snapshot)
			const held =
				parent === undefined
					? undefined
					: yield* admitWithParent(sessions, parent, {
							session_id: input.session_id,
							request_id: input.request_id,
							from_parent: yield* startedByParent(stub, input),
							...(input.max_cost_micro_usd === undefined
								? {}
								: { max_cost_micro_usd: input.max_cost_micro_usd }),
						})
			if (held?.allowed === false) {
				return held.reason === "turn_ended" ? held : yield* refuse(held.reason, "parent_session")
			}
			// Admission is checked again with the request recorded in one step, after the await above.
			const request = {
				request_id: input.request_id,
				turn: input.turn,
				provider: input.provider,
				model: input.model,
				...(input.pricing_json === undefined ? {} : { pricing_json: input.pricing_json }),
				...(input.max_cost_micro_usd === undefined
					? {}
					: { max_cost_micro_usd: input.max_cost_micro_usd }),
				workspace_budget: budget,
				unpriced_acks: snapshot.unpricedAcks ?? 0,
			}
			const own = yield* admitUnderLimits(sessions, stub, (checked) =>
				stub.admitModelRequest({ ...request, checked }),
			)
			if (parent !== undefined && !own.allowed) {
				yield* reportToParent(sessions, parent, {
					type: "released",
					session_id: input.session_id,
					request_id: input.request_id,
				})
			}
			// The session kept its own refusal, and which limit it was, with the answer.
			if (!own.allowed) {
				return own
			}
			return held?.capped === true || run === "within" ? { ...own, capped: true as const } : own
		})

	const settleModelUsage: SessionRunnerService["settleModelUsage"] = (input) =>
		Effect.gen(function* () {
			const stub = sessions.forSession(input.session_id)
			const settledRequest = yield* stub.settleModelRequest({
				request_id: input.request_id,
				status: input.status,
				input_tokens: input.input_tokens,
				output_tokens: input.output_tokens,
				total_tokens: input.total_tokens,
				cost_micro_usd: input.cost_micro_usd,
				priced: input.priced,
				...(input.cost_reported === true ? { cost_reported: true } : {}),
				...(input.cached === undefined ? {} : { cached: input.cached }),
				...(input.budget_run_id === undefined ? {} : { run_budget: true }),
			})
			if (settledRequest === null) {
				// An unknown request may only be closed as failed; one settled already changes nothing.
				const existing = yield* stub.getModelRequest(input.request_id)
				const snapshot = existing === null ? yield* stub.getSnapshot() : null
				const parent = snapshot === null ? undefined : subagentParentOf(snapshot)
				if (parent !== undefined) {
					yield* reportToParent(sessions, parent, {
						type: "released",
						session_id: input.session_id,
						request_id: input.request_id,
					})
				}
				return {
					ok: existing !== null || input.status === "failed",
					abortRunaway: isStoppedBySpend(yield* stub.getState()),
				}
			}
			const { settledAt, transition } = settledRequest
			const stateAfter = transition.state
			// A report that is lost is sent again with the request's debit.
			if (settledRequest.runBudget) {
				yield* reportToRun(settledRequest.runBudget)
			}
			if (settledRequest.subagentOf !== null) {
				yield* reportToParent(sessions, settledRequest.subagentOf, {
					type: "settled",
					session_id: input.session_id,
					request_id: input.request_id,
					cost_micro_usd: input.priced ? input.cost_micro_usd : null,
				})
			}
			const recordSpend = input.record_workspace_budgets === true
			const checkRunaway = stateAfter.status === "running" && !isStoppedBySpend(stateAfter)
			const budgetSettlement =
				recordSpend || checkRunaway || !input.priced
					? yield* tenants
							.forTenant(input.workspace_id)
							.settleWorkspaceBudgets({
								workspace_id: input.workspace_id,
								agent_id: input.agent_id,
								session_id: input.session_id,
								request_id: input.request_id,
								total_tokens: input.total_tokens,
								cost_micro_usd: input.cost_micro_usd,
								record_spend: recordSpend,
								check_runaway: checkRunaway,
								priced: input.priced,
								max_count: MAX_SETTLEMENT_BUDGETS,
								now_ms: settledAt,
							})
							.pipe(
								// The outbox delivers this debit again with the usage row, so a lost call is not lost spend.
								Effect.catchDefect(() =>
									Effect.succeed({
										recorded_budget_ids: [] as ReadonlyArray<string>,
										runaway: false,
										alerts: [],
									}),
								),
							)
					: { recorded_budget_ids: [] as ReadonlyArray<string>, runaway: false, alerts: [] }
			yield* publishBudgetAlerts(
				Option.getOrUndefined(webhookEventsOpt),
				input.workspace_id,
				budgetSettlement.alerts,
			).pipe(
				// The outbox publishes these alerts again with the usage row.
				Effect.catchDefect((defect) => Effect.logWarning("Budget alert not published", defect)),
			)
			const stopped = budgetSettlement.runaway ? yield* stub.receiveTenantBudgetStop() : transition
			if (stopped.abortedForRunawaySpend) {
				const snapshot = yield* stub.getSnapshot()
				if (snapshot !== null) {
					// The turn ends once this settlement answers, so the answer cannot wait for the abort.
					yield* stopHarnessTurn(input.session_id, input.workspace_id, runningTurnOf(snapshot))
				}
			}
			return { ok: true, abortRunaway: isStoppedBySpend(stopped.state) }
		})

	return {
		openSession,
		getSession: readSnapshot,
		appendAndPublish,
		sendInitialMessages,
		sendUserMessage,
		cancelQueuedMessage: (sessionId: SessionId, inputId: string) =>
			withSessionLock(sessionId, sessions.forSession(sessionId).cancelPendingInput(inputId)),
		steerQueuedMessage,
		sendSystemMessage,
		sendUserInterrupt,
		changeContext,
		answerToolConfirmation,
		returnCustomToolResult,
		archiveSession,
		finishDeletion,
		deleteSession,
		forkSession,
		waitForTurnSettlement,
		getQueuedMessages,
		ensureTurnActive: noopEnsureTurnActive,
		recoverSessionFromAlarm,
		expireUnansweredActions,
		admitQueued,
		expireAdmission,
		beginModelUsage,
		settleModelUsage,
	} satisfies SessionRunnerService
})

/** Live `SessionRunner` layer constructed from `makeSessionRunner`. */
export const SessionRunnerLive = Layer.effect(SessionRunner, makeSessionRunner)

// A turn can start after the check: the session object then refuses a compact, and places a reset at the turn's next boundary.
const executeChangeContext = (
	deps: {
		readonly sessions: SessionClientService
		readonly tenants: Pick<TenantClientService, "forTenant">
		readonly turns: Pick<TurnExecutorService, "changeContext"> | undefined
	},
	input: Parameters<SessionRunnerService["changeContext"]>[0],
): ReturnType<SessionRunnerService["changeContext"]> =>
	Effect.gen(function* () {
		const snapshot = yield* deps.sessions.forSession(input.session_id).getSnapshot()
		if (
			snapshot === null ||
			snapshot.meta.tenantId !== input.workspace_id ||
			snapshot.details.deleted
		) {
			return { status: "not_found" as const }
		}
		const { state, details } = snapshot
		if (details.archived || state.status === "terminated") {
			return { status: "terminated" as const }
		}
		if (state.status === "running" || state.status === "paused") {
			return { status: "running" as const }
		}
		if (deps.turns === undefined) {
			return { status: "unavailable" as const }
		}
		const runtime = decodeSessionRuntimeJson(details.runtime_json)
		const changed = yield* deps.turns
			.changeContext(
				conversationName(input.session_id, runtime?.generation),
				input.change._tag === "Compact" ? { ...input.change, explains: true } : input.change,
			)
			.pipe(Effect.option)
		if (Option.isNone(changed)) {
			return { status: "unavailable" as const }
		}
		if (changed.value === "budget_reached" || changed.value === "budget_unavailable") {
			return {
				status: "spend_refused" as const,
				by: yield* summaryRefusal(deps, input.session_id, snapshot, changed.value),
			}
		}
		return typeof changed.value === "string"
			? { status: changed.value }
			: { status: "unavailable" as const, summary: changed.value }
	})

const executeForkSession = (
	deps: {
		readonly sessions: SessionClientService
		readonly tenants: Pick<TenantClientService, "forTenant">
		readonly repos: RepoClientService | undefined
		readonly turns: Pick<TurnExecutorService, "forkConversation"> | undefined
		readonly openSession: SessionRunnerService["openSession"]
	},
	input: ForkSessionInput,
): Effect.Effect<ForkSessionResult> =>
	Effect.gen(function* () {
		const targetStub = deps.sessions.forSession(input.new_session_id)
		let targetAlreadyInitialized = false
		if (input.idempotency !== undefined) {
			const existing = yield* targetStub.getSnapshot()
			if (existing !== null) {
				if (
					existing.details.deleted ||
					existing.meta.tenantId !== input.workspace_id ||
					existing.meta.parentSessionId !== input.source_session_id
				) {
					return { status: "conflict" as const }
				}
				const attempt = yield* targetStub.forkAttempt(input.idempotency)
				if (attempt === "conflict") {
					return { status: "conflict" as const }
				}
				if (attempt === "completed") {
					return {
						status: "ok" as const,
						session: buildSessionViewSnapshot(existing.meta, existing.state, existing.details),
					}
				}
				targetAlreadyInitialized = true
			}
		}

		const sourceStub = deps.sessions.forSession(input.source_session_id)
		const sourceSnapshot = yield* sourceStub.getSnapshot()
		if (
			sourceSnapshot === null ||
			sourceSnapshot.meta.tenantId !== input.workspace_id ||
			sourceSnapshot.details.deleted
		) {
			return { status: "not_found" as const }
		}

		const sourceMeta = sourceSnapshot.meta
		const firstPage = yield* sourceStub.exportForkSnapshot(input.at_seq, {
			afterSeq: 0,
			limit: MAX_EVENT_PAGE_LIMIT,
		})
		if (
			input.at_seq !== undefined &&
			firstPage.latestSeq !== undefined &&
			input.at_seq > firstPage.latestSeq
		) {
			return { status: "past_last_event" as const, latest_seq: firstPage.latestSeq }
		}
		// Before the check below that the source is not deleted: its deletion then finds no image to take.
		yield* deps.tenants.forTenant(input.workspace_id).keepSessionImages(input.source_session_id)
		// Details are written before the events they go with, so read after the events they must cover.
		const sourceDetails = (yield* sourceStub.getSnapshot())?.details
		if (sourceDetails === undefined || sourceDetails.deleted) {
			return { status: "not_found" as const }
		}
		const forkRefName = `refs/heads/fork/${input.new_session_id}`
		const sourceExt = decodeSessionExtendedContext(sourceDetails.system_context_json)
		const agent: NonNullable<ForkSessionInput["agent"]> = input.agent ?? {
			version: sourceMeta.agentVersion,
			harness: sourceMeta.harness,
			model: sourceMeta.model,
			...(sourceExt.workspace_model === undefined
				? {}
				: { workspace_model: sourceExt.workspace_model }),
			resources: decodeSessionResourcesJson(sourceDetails.resources_json),
		}
		const sourceRuntime = decodeSessionRuntimeJson(sourceDetails.runtime_json)
		const runtime =
			sourceRuntime === undefined || input.configuration?.model === undefined
				? sourceRuntime
				: { ...sourceRuntime, model: input.configuration.model }
		const spendLimit =
			input.model_spend_limit_micro_usd === undefined
				? sourceExt.model_spend_limit_micro_usd
				: (input.model_spend_limit_micro_usd ?? undefined)
		const keptTurn = firstPage.endedTurnAtSeq
		const importSummary = firstPage.importSummary ?? sourceExt.import_summary
		let published: ReadonlyArray<PublishedTurn> =
			keptTurn === 0
				? []
				: (sourceExt.published ?? []).filter((exchange) => exchange.turn <= keptTurn)
		let openUser = false
		let initializedByThisCall = false
		// A fork that fails before it is published is undone by its own object, which retries what fails.
		const rollbackUnpublishedFork = () =>
			initializedByThisCall
				? targetStub.abandonFork().pipe(
						Effect.asVoid,
						Effect.catchDefect(() => Effect.void),
					)
				: Effect.void

		return yield* Effect.gen(function* () {
			if (!targetAlreadyInitialized) {
				yield* lifecycleBoundary("fork.init", input.new_session_id)
				yield* targetStub.init({
					sessionId: input.new_session_id,
					tenantId: input.workspace_id,
					agentId: sourceMeta.agentId,
					agentVersion: agent.version,
					environmentId: sourceMeta.environmentId,
					harness: agent.harness,
					model: agent.model,
					lineageId: firstPage.lineageId,
					refName: forkRefName,
					parentSessionId: input.source_session_id,
					...(spendLimit === undefined ? {} : { limitMicroUsd: spendLimit }),
					pendingFork: true,
					...(input.idempotency === undefined ? {} : { forkIdentity: input.idempotency }),
				})
				initializedByThisCall = input.idempotency === undefined
				if (
					input.idempotency !== undefined &&
					(yield* targetStub.forkAttempt(input.idempotency)) !== "pending"
				) {
					return { status: "conflict" as const }
				}
			}

			if (deps.repos !== undefined && firstPage.commitIdAtSeq !== null) {
				yield* lifecycleBoundary("fork.ref", input.new_session_id)
				yield* deps.repos
					.forLineage(firstPage.lineageId)
					.forkRef({ sourceCommitId: firstPage.commitIdAtSeq, newRefName: forkRefName })
			}

			yield* lifecycleBoundary("fork.import", input.new_session_id)
			let page = firstPage
			let isFirstChunk = true
			let systemMessages = 0
			let systemLength = 0
			for (;;) {
				if (keptTurn === 0) {
					const messages = page.events.flatMap(
						(event): Array<{ role: "user" | "assistant"; text: string }> => {
							if (
								event.turn !== 0 ||
								(event.type !== "user.message" && event.type !== "agent.message")
							) {
								return []
							}
							const message = Option.getOrUndefined(decodeImportedMessage(event.payloadJson))
							return message === undefined
								? []
								: [
										{
											role: event.type === "user.message" ? "user" : "assistant",
											text: message.content.map((block) => block.text).join("\n"),
										},
									]
						},
					)
					if (messages.length > 0) {
						published = importedPublished({
							summary: importSummary ?? null,
							kept: published,
							openUser,
							messages,
						})
						openUser = messages.at(-1)?.role === "user"
					}
				}
				for (const event of page.events) {
					if (event.type === "system.message") {
						systemLength += systemContextLength(
							event,
							sourceExt.system_messages?.[systemMessages] ?? "",
						)
						systemMessages += 1
					}
				}
				const nextAfterSeq = page.nextAfterSeq
				const isFinal = !page.hasMore || nextAfterSeq === null
				yield* targetStub.importForkEvents(page.events, isFinal ? firstPage.commitIdAtSeq : null, {
					appendChunk: !isFirstChunk,
					finalize: isFinal,
					...(isFinal ? { turnAtSeq: firstPage.turnAtSeq } : {}),
				})
				if (isFinal) {
					break
				}
				isFirstChunk = false
				page = yield* sourceStub.exportForkSnapshot(firstPage.cutoffSeq, {
					afterSeq: nextAfterSeq,
					limit: MAX_EVENT_PAGE_LIMIT,
				})
			}

			if (runtime !== undefined) {
				// An abandoned fork erases the conversation of the runtime it was given.
				yield* targetStub.patchDetails({ runtime_json: JSON.stringify(runtime) })
			}
			const inherited =
				deps.turns !== undefined &&
				keptTurn > 0 &&
				(yield* Effect.orDie(
					deps.turns.forkConversation(
						conversationName(input.source_session_id, runtime?.generation),
						conversationName(input.new_session_id, runtime?.generation),
						{
							turn: keptTurn,
							unpublishedOperationIds: unpublishedTurns(
								sourceExt.last_context_turn ?? 0,
								keptTurn + 1,
							),
						},
					),
				))

			yield* lifecycleBoundary("fork.publish", input.new_session_id)
			const opened = yield* deps.openSession({
				session_id: input.new_session_id,
				workspace_id: input.workspace_id,
				agent_id: sourceMeta.agentId,
				agent_version: agent.version,
				environment_id: sourceMeta.environmentId,
				harness: agent.harness,
				model: agent.model,
				// A fork has its source's limit or the one it was given, below, and takes no default.
				agent_default_model_spend_limit_micro_usd: null,
				title: input.title === undefined ? sourceDetails.title : input.title,
				metadata_json: input.metadata_json ?? sourceDetails.metadata_json,
				overrides_json:
					input.configuration === undefined
						? sourceDetails.overrides_json
						: input.configuration.overrides_json,
				resources: mountsForCopy(agent.resources, keptTurn),
				mcp_server_credentials:
					input.configuration?.mcp_server_credentials ?? sourceExt.mcp_server_credentials,
				machine_credentials: sourceExt.machine_credentials,
				vault_ids: sourceExt.vault_ids,
				...(agent.workspace_model === undefined ? {} : { workspace_model: agent.workspace_model }),
				...(spendLimit === undefined ? {} : { model_spend_limit_micro_usd: spendLimit }),
				lineage_id: firstPage.lineageId,
				ref_name: forkRefName,
				parent_session_id: input.source_session_id,
				...(runtime === undefined ? {} : { runtime }),
				inherited: {
					turn: keptTurn,
					published,
					seed_published: !inherited && published.length > 0,
					...(importSummary === undefined || firstPage.cutoffSeq === 0
						? {}
						: { import_summary: importSummary }),
					system_messages: (sourceExt.system_messages ?? []).slice(0, systemMessages),
					system_context_length: systemLength,
				},
				...(input.idempotency === undefined ? {} : { idempotency: input.idempotency }),
			})
			return { status: "ok" as const, session: opened }
		}).pipe(
			Effect.onError(() => rollbackUnpublishedFork()),
			Effect.catchTag("WorkspaceModelUnset", ({ message }) =>
				Effect.succeed({ status: "workspace_model_unset" as const, message }),
			),
		)
	})

const toRemoteViewSnapshot = (snapshot: SessionSnapshot | null) =>
	snapshot === null || snapshot.details.deleted
		? null
		: buildSessionViewSnapshot(snapshot.meta, snapshot.state, snapshot.details)

/**
 * Creates a thin `ApiWorker` `SessionRunnerService` facade that delegates per-session turns,
 * actions, settlement waits, and usage accounting to single-hop `SessionDO.runner*` RPCs.
 */
export const makeSessionRunnerRemote = (
	sessions: SessionClientService,
	tenants: Pick<TenantClientService, "forTenant">,
	repos?: RepoClientService,
	turns?: Pick<TurnExecutorService, "forkConversation" | "changeContext">,
): SessionRunnerService => {
	const openSession: SessionRunnerService["openSession"] = (input) =>
		Effect.flatMap(sessions.forSession(input.session_id).runnerOpenSession(input), (opened) =>
			"refused" in opened
				? Effect.fail(new WorkspaceModelUnset({ message: opened.refused }))
				: Effect.succeed({
						...buildSessionViewSnapshot(opened.meta, opened.state, opened.details),
						existed: opened.existed === true,
					}),
		)

	return {
		openSession,
		appendAndPublish: (sessionId, input) => sessions.forSession(sessionId).appendEvent(input),
		sendInitialMessages: (input) =>
			sessions.forSession(input.session_id).runnerSendInitialMessages(input),
		sendUserMessage: (input) => sessions.forSession(input.session_id).runnerSendUserMessage(input),
		cancelQueuedMessage: (sessionId, inputId) =>
			sessions.forSession(sessionId).cancelPendingInput(inputId),
		steerQueuedMessage: (input) =>
			sessions.forSession(input.session_id).runnerSteerQueuedMessage(input),
		sendSystemMessage: (input) =>
			sessions.forSession(input.session_id).runnerSendSystemMessage(input),
		sendUserInterrupt: (input) =>
			sessions.forSession(input.session_id).runnerSendUserInterrupt(input),
		answerToolConfirmation: (input) =>
			sessions.forSession(input.session_id).runnerAnswerToolConfirmation(input),
		returnCustomToolResult: (input) =>
			sessions.forSession(input.session_id).runnerReturnCustomToolResult(input),
		archiveSession: (sessionId, workspaceId) =>
			Effect.map(
				sessions.forSession(sessionId).runnerArchiveSession(sessionId, workspaceId),
				toRemoteViewSnapshot,
			),
		deleteSession: (sessionId, workspaceId) =>
			sessions.forSession(sessionId).runnerDeleteSession(sessionId, workspaceId),
		forkSession: (input) =>
			executeForkSession({ sessions, tenants, repos, turns, openSession }, input),
		// Resets also update the retained history under the Session lock.
		changeContext: (input) =>
			input.idempotency === undefined && input.change._tag !== "Reset"
				? executeChangeContext({ sessions, tenants, turns }, input)
				: sessions.forSession(input.session_id).runnerChangeContext(input),
		waitForTurnSettlement: (sessionId, turn, timeout = "120 seconds") => {
			const timeoutMs = Math.max(0, Duration.toMillis(Duration.fromInputUnsafe(timeout)))
			return Effect.map(
				sessions.forSession(sessionId).runnerWaitForTurnSettlement(sessionId, turn, timeoutMs),
				(outcome) => ({
					settled: outcome.settled,
					snapshot: toRemoteViewSnapshot(outcome.snapshot),
				}),
			)
		},
		...sessionReads(sessions),
		ensureTurnActive: () => Effect.void,
		recoverSessionFromAlarm: () => Effect.void,
		expireUnansweredActions: () => Effect.void,
		admitQueued: () => Effect.succeed(false),
		expireAdmission: () => Effect.void,
		beginModelUsage: (input) =>
			Effect.gen(function* () {
				const res = yield* sessions.forSession(input.session_id).runnerBeginModelUsage(input)
				if (res.allowed) {
					return res
				}
				if (res.reason === "not_found") {
					return yield* Effect.die(new Error("SessionDO has not been initialized"))
				}
				return { allowed: false as const, reason: res.reason }
			}),
		settleModelUsage: (input) =>
			Effect.map(sessions.forSession(input.session_id).runnerSettleModelUsage(input), (res) => ({
				ok: res.ok,
				abortRunaway: res.abortRunaway,
			})),
	} satisfies SessionRunnerService
}

/** Live `SessionRunner` layer routing commands to per-session runners hosted inside `SessionDO`. */
export const SessionRunnerRemoteLive = Layer.effect(
	SessionRunner,
	Effect.gen(function* () {
		const sessions = yield* SessionClient
		const repos = Option.getOrUndefined(yield* Effect.serviceOption(RepoClient))
		const turns = Option.getOrUndefined(yield* Effect.serviceOption(TurnExecutor))
		return makeSessionRunnerRemote(sessions, yield* TenantClient, repos, turns)
	}),
)
