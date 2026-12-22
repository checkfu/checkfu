import {
	NO_SESSION_INPUTS,
	decodeGraph,
	decodeSessionInputs,
	hasAutomationSessionInputs,
	overrideAutomationSessionInputs,
} from "@checkfu/domain/Automation"
import { ARCHIVED, LISTED, listingSearchKey } from "@checkfu/domain/Listing"
import { ADMISSION_WAIT_MS, MAX_PENDING_USER_MESSAGES } from "@checkfu/sdk/Limits"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import {
	HARNESS_UNAVAILABLE,
	HARNESS_UNAVAILABLE_MESSAGE,
	Harness,
	OutputsSaver,
	addModelUsage,
	modelEventId,
	segmentKey,
	sessionEventId,
	submittedSessionEventId,
	toolConfirmationId,
	usageOf,
} from "@checkfu/domain/Session"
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
	ASK_USER_TOOL,
	conversationName,
	turnOperationId,
	unpublishedTurns,
} from "@checkfu/pi/session-protocol"
import type {
	ContextChange,
	RunVerification,
	RunVerifyStep,
	TurnOutput,
	TurnOutputContract,
	TurnReplayCall,
	Unattended,
} from "@checkfu/pi/session-protocol"
import { TurnExecutor } from "../Harness/TurnExecutor.ts"
import type { CustomToolResultSource, RunnerReturnCustomToolResultResult } from "./SessionDoDef.ts"
import type { TurnExecutorService } from "../Harness/TurnExecutor.ts"
import {
	BudgetId,
	DEFAULT_WORKSPACE_ID,
	MAX_AGENT_SYSTEM_LENGTH,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import type { BudgetStop, ModelUsage, StopReason } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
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
import type {
	TenantAdmissionPlace,
	TenantAgentVersionRecord,
	TenantEnvironmentRecord,
	TenantListingUpsertRow,
	TenantWebhookPage,
} from "../Tenant/TenantStore.ts"
import { shouldAbortRunawaySpend, workspaceBudgetAdmission } from "../Usage/UsageStore.ts"
import {
	PreloadedWebhookFirstPage,
	WEBHOOK_FANOUT_PAGE_SIZE,
} from "../Webhooks/WebhookEventsLive.ts"
import { publishBudgetAlerts } from "../Webhooks/BudgetAlerts.ts"
import type { PreloadedWebhookFirstPageValue } from "../Webhooks/WebhookEventsLive.ts"
import { AutomationClient } from "../Workflow/AutomationClient.ts"
import { lifecycleBoundary } from "../LifecycleBoundary.ts"
import { SessionClient } from "./SessionClient.ts"
import type { SessionClientService } from "./SessionClient.ts"
import { SessionEventBus } from "./SessionEventBus.ts"
import {
	SessionRecoveryTickMs,
	checkSpendAdmission,
	isAutoDrainableStopReason,
} from "./SessionState.ts"
import type { OpenSessionInput } from "./SessionState.ts"
import {
	DEFAULT_EXTENDED_CONTEXT,
	EMPTY_MODEL_USAGE,
	EMPTY_PREVIEW_STATE,
	buildSessionViewSnapshot,
	decodeSessionExtendedContext,
	decodeSessionResourcesJson,
	decodeSessionRuntimeJson,
	retainPublishedTurn,
} from "./SessionSnapshotCodec.ts"
import type { SessionExtendedContext } from "./SessionSnapshotCodec.ts"
import { publishSessionTo, sessionWebhookEvent } from "./SessionPublication.ts"
import { MAX_EVENT_PAGE_LIMIT } from "./SessionStore.ts"
import type { SessionEventRow, SessionSnapshot } from "./SessionStore.ts"
import type { SessionDetailsRecord } from "./SessionRuntimeStore.ts"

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

const makeSessionListingRow = (input: {
	readonly id: string
	readonly workspace_id: string
	readonly created_at: number
	readonly status: number
	readonly agent_id?: string | null
	readonly session_agent_version?: number | null
	readonly session_title_search?: string | null
	readonly deployment_id?: string | null
	readonly session_status?: string | null
	readonly session_status_seq?: number | null
	readonly session_requires_action?: number | null
}): TenantListingUpsertRow => ({
	kind: "session",
	id: input.id,
	workspace_id: input.workspace_id,
	created_at: input.created_at,
	agent_id: input.agent_id ?? null,
	status: input.status,
	resource_created_at: null,
	resource_name_search: null,
	resource_name_version: null,
	session_agent_version: input.session_agent_version ?? null,
	session_title_search: input.session_title_search ?? null,
	file_name_search: null,
	file_session_id: null,
	deployment_id: input.deployment_id ?? null,
	run_trigger: null,
	run_has_error: null,
	run_status: null,
	session_status: input.session_status ?? null,
	session_status_seq: input.session_status_seq ?? null,
	session_requires_action: input.session_requires_action ?? null,
})

// A turn the spend limit stops keeps what it left in its outputs, like one that replies.
const savesOutputs = (stopReason: StopReason): boolean =>
	stopReason.type === "budget_reached" || stopReason.type === "budget_unavailable"

const shouldDrainQueue = (stopReason: StopReason): boolean =>
	stopReason.type === "end_turn" ||
	stopReason.type === "retries_exhausted" ||
	stopReason.type === "interrupted"

export type { OpenSessionInput } from "./SessionState.ts"

/** Input parameters for forking an existing session at an optional sequence point. */
export interface ForkSessionInput {
	readonly source_session_id: SessionId
	readonly new_session_id: SessionId
	readonly workspace_id: WorkspaceId
	readonly at_seq?: number
	readonly title?: string | null
	readonly metadata_json?: string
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

/** Service interface coordinating session turns, messaging, tool actions, and spend accounting. */
export interface SessionRunnerService {
	readonly openSession: (input: OpenSessionInput) => Effect.Effect<SessionViewSnapshot>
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
		readonly messages: ReadonlyArray<{
			readonly text: string
			readonly blocks?: ReadonlyArray<TextBlock>
			readonly images?: ReadonlyArray<MessageImage>
			readonly incoming_event?: unknown
			readonly actor?: string
			readonly traceparent?: string
		}>
	}) => Effect.Effect<{
		readonly started: boolean
		readonly turn: number
		readonly concurrency_limited?: { readonly limit: number }
	}>
	readonly sendUserMessage: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly text: string
		readonly blocks?: ReadonlyArray<TextBlock>
		readonly images?: ReadonlyArray<MessageImage>
		readonly incoming_event?: unknown
		readonly actor?: string
		readonly traceparent?: string
		readonly event_id?: string
		/** What the message does when a turn is running; it queues unless told to steer. */
		readonly while_running?: "queue" | "steer"
		/** What the message does at the workspace's running-session limit; it is refused unless told to queue. */
		readonly admission?: "reject" | "queue"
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
	}) => Effect.Effect<
		| { readonly status: "changed" }
		| { readonly status: "unchanged" }
		| { readonly status: "not_found" }
		| { readonly status: "terminated" }
		| { readonly status: "running" }
		| { readonly status: "no_context" }
		| { readonly status: "unavailable" }
	>
	readonly sendUserInterrupt: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly event_id?: string
	}) => Effect.Effect<
		| { readonly status: "ok"; readonly event: SessionEventRow }
		| { readonly status: "not_found" }
		| { readonly status: "not_running" }
		| { readonly status: "terminated" }
	>
	readonly answerToolConfirmation: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly tool_use_id: string
		readonly actor?: string
		readonly allow: boolean
		readonly deny_message?: string | null
		readonly event_id?: string
	}) => Effect.Effect<
		| { readonly status: "ok"; readonly event: SessionEventRow; readonly resumed: boolean }
		| { readonly status: "not_found" }
		| { readonly status: "not_pending" }
		| { readonly status: "terminated" }
	>
	readonly returnCustomToolResult: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly tool_use_id: string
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
	/** Drops the messages of a session whose wait in the admission queue ran out. */
	readonly expireAdmission: (sessionId: SessionId, workspaceId: WorkspaceId) => Effect.Effect<void>
	/** Answers every call of the waiting turn whose answer is overdue as unanswered. */
	readonly expireUnansweredActions: (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
		nowMs: number,
	) => Effect.Effect<void>
	readonly beginModelUsage: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		/** The session's agent, when the caller has already read it. */
		readonly agent_id?: string
		readonly request_id: string
		readonly turn: number
		readonly provider: string
		readonly model: string
		readonly pricing_json?: string
		readonly max_cost_micro_usd?: number
		/** Machine time of the turn's tool calls that the session has not recorded yet. */
		readonly turn_machine_ms?: number
	}) => Effect.Effect<
		| { readonly allowed: true }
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
		readonly model: string
		readonly status: "settled" | "failed"
		readonly input_tokens: number
		readonly output_tokens: number
		readonly total_tokens: number
		readonly cost_micro_usd: number
		readonly priced: boolean
		readonly cost_reported?: boolean
		readonly record_workspace_budgets?: boolean
		readonly now_ms?: number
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

const decodeStoredSystemMessage = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({
			content: Schema.optionalKey(Schema.Array(Schema.Unknown)),
			original_bytes: Schema.optionalKey(Schema.Finite),
		}),
	),
)

const systemContextLength = (event: SessionEventRow): number => {
	const stored = Option.getOrUndefined(decodeStoredSystemMessage(event.payloadJson))
	return event.spilloverR2Key === null
		? JSON.stringify(stored?.content ?? []).length
		: (stored?.original_bytes ?? MAX_AGENT_SYSTEM_LENGTH)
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
		const autoStub = automations.forAutomation(automationRun.automation_id)
		const [details, config] = yield* Effect.all([
			autoStub.getDetails().pipe(Effect.catchDefect(() => Effect.succeed(null))),
			autoStub.getConfig().pipe(Effect.catchDefect(() => Effect.succeed(null))),
		])
		const baseInputs =
			details !== null && details.session_inputs_json !== "" && details.session_inputs_json !== "{}"
				? Option.getOrElse(
						decodeSessionInputs(details.session_inputs_json),
						() => NO_SESSION_INPUTS,
					)
				: NO_SESSION_INPUTS
		let effective = baseInputs
		if (config !== null && config.graphJson !== "" && automationRun.node !== "") {
			const graph = Option.getOrUndefined(decodeGraph(config.graphJson))
			const node = graph?.nodes[automationRun.node]
			if (node !== undefined && node.type === "agent" && hasAutomationSessionInputs(node)) {
				effective = overrideAutomationSessionInputs(baseInputs, node)
			}
		}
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

/** Constructs the `SessionRunnerService` coordinating `SessionDO`, `TenantDO`, and execution harnesses. */
export const makeSessionRunner = Effect.gen(function* () {
	const sessions = yield* SessionClient
	const tenants = yield* TenantClient

	// Names the budget a budget stop came from, read when the stop is written. None blocking means the
	// session's own spend limit stopped the turn; a workspace that cannot answer names none.
	const budgetStopOf = (
		workspaceId: string,
		agentId: string,
		sessionId: SessionId,
		stop: "budget_reached" | "budget_unavailable",
		pendingMachineMs?: number,
	): Effect.Effect<BudgetStop | null> =>
		tenants
			.forTenant(WorkspaceId.make(workspaceId))
			.blockingWorkspaceBudget({
				workspace_id: workspaceId,
				agent_id: agentId,
				session_id: sessionId,
				...(pendingMachineMs === undefined ? {} : { pending_machine_ms: pendingMachineMs }),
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

	const getSnapshotOrNull = (stub: ReturnType<typeof sessions.forSession>) =>
		stub.getSnapshot().pipe(Effect.catchDefect(() => Effect.succeed(null)))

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
		const pub = webhookEvents.publish(
			sessionWebhookEvent(
				workspaceId,
				sessionId,
				{ seq: row.seq, occurred_at: row.createdAt },
				eventType,
			),
		)
		return (
			preloadedPage === undefined
				? pub
				: pub.pipe(Effect.provideService(PreloadedWebhookFirstPage, preloadedPage))
		).pipe(Effect.ignore)
	}

	/** The workspace's running-session limit; null lets the workspace's own object read it. */
	const readTurnStartContext = (
		workspaceId: string,
		agentId: string,
		agentVersion: number,
		environmentId: string,
		includeWebhooks: boolean,
		claimSessionId: string,
		// A queued follow-up is counted but never refused, so its inputs are not stranded.
		refusable = true,
		// A refused claim waits in the workspace's admission queue until then instead.
		queueUntil?: number,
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
			if (!isDefaultWorkspace) {
				const admission = yield* tenants.workspaceAdmission(workspaceId)
				if (admission.paused) {
					return { paused: true as const }
				}
				limit = admission.max_running_sessions
				archiveAfterTurns = admission.event_archive_after_turns
			}
			const webhookLimit =
				includeWebhooks && Option.isSome(webhookEventsOpt) ? WEBHOOK_FANOUT_PAGE_SIZE : null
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
					...(queueUntil === undefined ? {} : { queue_until: queueUntil }),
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
		turn: number,
		requiresAction: boolean,
		listingStatus: number,
		title?: string | null,
		agentId?: string,
		agentVersion?: number,
	) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis
			const tenant = tenants.forTenant(workspaceId)
			yield* tenant
				.recordListingRows(
					[
						makeSessionListingRow({
							id: sessionId,
							workspace_id: workspaceId,
							created_at: nowMs,
							agent_id: agentId ?? null,
							status: listingStatus,
							session_agent_version: agentVersion ?? null,
							session_title_search: title === undefined ? null : listingSearchKey(title ?? ""),
							session_status: status,
							session_status_seq: nowMs,
							session_requires_action: requiresAction ? 1 : 0,
						}),
					],
					[],
				)
				.pipe(Effect.ignore)
		})

	const appendAndPublish = (
		sessionId: string,
		input: {
			readonly eventId: string
			readonly turn: number
			readonly type: string
			readonly payload: unknown
			readonly commitId?: string | null
			readonly runOutput?: TurnOutput
			readonly runVerification?: RunVerification
			readonly runTiming?: HarnessTurnTiming
		},
	): Effect.Effect<SessionEventRow> =>
		Effect.gen(function* () {
			const row = yield* sessions.forSession(sessionId).appendEvent(input)
			yield* bus.publish(sessionId, row)
			return row
		})

	const readSnapshot = (
		sessionId: string,
		workspaceId?: WorkspaceId,
	): Effect.Effect<SessionViewSnapshot | null> =>
		Effect.gen(function* () {
			const stub = sessions.forSession(sessionId)
			const snapshot = yield* getSnapshotOrNull(stub)
			if (snapshot === null) {
				return null
			}
			const { meta, state, details } = snapshot
			if (workspaceId !== undefined && meta.tenantId !== workspaceId) {
				return null
			}
			if (details.deleted) {
				return null
			}
			return buildSessionViewSnapshot(meta, state, details)
		}).pipe(Effect.catchDefect(() => Effect.succeed(null)))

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
		})

	const cancelPendingConfirmations = (stub: ReturnType<typeof sessions.forSession>, turn: number) =>
		Effect.gen(function* () {
			const pending = yield* stub.listPendingToolConfirmations(turn)
			for (const call of pending) {
				yield* stub.resolveToolConfirmation({ id: call.id, status: "cancelled" })
			}
			return pending.map((call) => call.tool_use_id)
		})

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
			const holder: TurnFiberHolder = { fiber: undefined }
			const attempt = Effect.gen(function* () {
				const stub = sessions.forSession(sessionId)
				const snapshot = yield* getSnapshotOrNull(stub)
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
		turn: number,
		segment: number,
		expectedRequestId: string | null,
		errorType: string,
		message: string,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const result = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const stub = sessions.forSession(sessionId)
					const snapshot = yield* getSnapshotOrNull(stub)
					if (snapshot === null) {
						return null
					}
					const { state, details } = snapshot
					if (
						details.archived ||
						details.deleted ||
						details.paused ||
						state.status !== "running" ||
						state.turn !== turn
					) {
						return null
					}
					const openRequestId = details.open_model_request_id
					if (
						expectedRequestId !== null &&
						openRequestId !== null &&
						openRequestId !== expectedRequestId
					) {
						return null
					}
					const runningEntry = activeTurnEntries.get(sessionId)
					if (runningEntry !== undefined) {
						yield* Fiber.interrupt(runningEntry.fiber).pipe(Effect.ignore)
						activeTurnEntries.delete(sessionId)
					}
					const cancelledIds = yield* cancelPendingConfirmations(stub, turn)
					if (openRequestId !== null) {
						yield* appendAndPublish(sessionId, {
							eventId: submittedSessionEventId(sessionId, `req-end:${turn}:${segment}`),
							turn,
							type: "span.model_request_end",
							payload: {
								type: "span.model_request_end",
								turn,
								request_seq: segment,
								model_request_start_id: openRequestId,
								model_usage: EMPTY_MODEL_USAGE,
								is_error: true,
							},
						})
					}
					yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `err:${turn}:${segment}`),
						turn,
						type: "session.error",
						payload: {
							type: "session.error",
							turn,
							error: {
								type: errorType,
								message,
								retry_status: { type: "exhausted" },
							},
						},
					})
					const stopReason: StopReason = { type: "retries_exhausted" }
					const preExt = decodeSessionExtendedContext(details.system_context_json)
					yield* stub.patchDetails({
						open_model_request_id: null,
						interrupted: false,
						paused: false,
					})
					yield* stub.applyAction({ type: "complete_turn", stopReason: "error" })
					const idleRow = yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `idle:${turn}:${segment}`),
						turn,
						type: "session.status_idle",
						payload: {
							type: "session.status_idle",
							turn,
							stop_reason: stopReason,
							...(cancelledIds.length === 0 ? {} : { event_ids: cancelledIds }),
							usage: preExt.turn_usage,
						},
					})
					yield* updateExtendedContext(sessionId, (cur) => ({
						...cur,
						preview: {
							...EMPTY_PREVIEW_STATE,
							stopped_request_id: openRequestId ?? cur.preview.stopped_request_id,
						},
						turn_completed_at: {
							...(cur.turn_completed_at ?? {}),
							[String(turn)]: cur.turn_completed_at?.[String(turn)] ?? idleRow.createdAt,
						},
					}))
					yield* publishSessionWebhook(workspaceId, sessionId, idleRow, "session.status_idled")
					activeTurnInputs.delete(`${sessionId}:${turn}`)
					return {
						stopReason,
						runtime: decodeSessionRuntimeJson(details.runtime_json),
					}
				}),
			)
			if (result === null) {
				return
			}
			yield* retryHarnessInterrupt(sessionId, turn, result.runtime)
			yield* maybeDrainPendingQueue(sessionId, workspaceId, result.stopReason)
		})

	const executeTurn = (
		sessionId: SessionId,
		turn: number,
		segment: number,
		batch: ReadonlyArray<QueuedTurnMessage>,
		existingRequestId?: string | null,
		preloadedReads?: PreloadedTurnReadsValue,
		freshDispatch = false,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const setup = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const stub = sessions.forSession(sessionId)
					const snapshot = yield* getSnapshotOrNull(stub)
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
					const preTurnSpendStop = !spendAdmission.ok ? spendAdmission.stopReason : null
					if (preTurnSpendStop !== null) {
						const stopReason: StopReason = { type: preTurnSpendStop }
						yield* stub.patchDetails({
							open_model_request_id: null,
							interrupted: false,
							paused: false,
						})
						yield* stub.applyAction({ type: "complete_turn", stopReason: preTurnSpendStop })
						const idleRow = yield* appendAndPublish(sessionId, {
							eventId: submittedSessionEventId(sessionId, `idle:${turn}:${segment}`),
							turn,
							type: "session.status_idle",
							payload: {
								type: "session.status_idle",
								turn,
								stop_reason: stopReason,
								usage: ext.turn_usage,
							},
						})
						yield* updateExtendedContext(sessionId, (cur) => ({
							...cur,
							turn_completed_at: {
								...(cur.turn_completed_at ?? {}),
								[String(turn)]: cur.turn_completed_at?.[String(turn)] ?? idleRow.createdAt,
							},
						}))
						yield* publishSessionWebhook(meta.tenantId, sessionId, idleRow, "session.status_idled")
						activeTurnInputs.delete(`${sessionId}:${turn}`)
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

					yield* updateExtendedContext(sessionId, (cur) => ({
						...cur,
						turn_usage: segment === 1 ? EMPTY_MODEL_USAGE : cur.turn_usage,
						preview: { ...EMPTY_PREVIEW_STATE, request_id: requestId },
					}))
					yield* stub.patchDetails({
						open_model_request_id: requestId,
						model_requests_started: Math.max(details.model_requests_started + 1, segment),
						paused: false,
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
				}),
			)
			if (setup === null) {
				return
			}
			const { meta, ext, runtime, resources, requestId, runId, isFreshDispatch } = setup
			const harness = Option.getOrUndefined(harnessOpt)
			if (harness === undefined) {
				yield* settleTurnFailure(
					sessionId,
					meta.tenantId,
					turn,
					segment,
					requestId,
					HARNESS_UNAVAILABLE,
					HARNESS_UNAVAILABLE_MESSAGE,
					EMPTY_MODEL_USAGE,
					false,
					true,
				)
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
			const actor = yield* sessions.forSession(sessionId).getTurnActor(turn)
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
					: { published: ext.published ?? [] }),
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
				const pauseResult = yield* withSessionLock(
					sessionId,
					Effect.gen(function* () {
						const stub = sessions.forSession(sessionId)
						const snapshot = yield* getSnapshotOrNull(stub)
						if (snapshot === null) {
							return { kind: "aborted" as const }
						}
						const { state, details } = snapshot
						if (
							details.archived ||
							details.deleted ||
							state.status !== "running" ||
							state.turn !== turn ||
							details.open_model_request_id !== requestId
						) {
							return { kind: "aborted" as const }
						}
						const wasInterrupted = details.interrupted
						yield* appendAndPublish(sessionId, {
							eventId: submittedSessionEventId(sessionId, `req-end:${turn}:${segment}`),
							turn,
							type: "span.model_request_end",
							payload: {
								type: "span.model_request_end",
								turn,
								request_seq: segment,
								model_request_start_id: requestId,
								model_usage: err.model_usage,
								is_error: wasInterrupted,
							},
						})
						const nextExt = yield* updateExtendedContext(sessionId, (cur) => ({
							...cur,
							usage: addModelUsage(cur.usage, err.model_usage),
							turn_usage: addModelUsage(cur.turn_usage, err.model_usage),
							preview: { ...EMPTY_PREVIEW_STATE, stopped_request_id: requestId },
						}))
						if (wasInterrupted) {
							const cancelledIds = yield* cancelPendingConfirmations(stub, turn)
							const stopReason: StopReason = { type: "interrupted" }
							yield* stub.patchDetails({
								open_model_request_id: null,
								interrupted: false,
								paused: false,
							})
							yield* stub.applyAction({ type: "complete_turn", stopReason: "interrupted" })
							const idleRow = yield* appendAndPublish(sessionId, {
								eventId: submittedSessionEventId(sessionId, `idle:${turn}:${segment}`),
								turn,
								type: "session.status_idle",
								payload: {
									type: "session.status_idle",
									turn,
									stop_reason: stopReason,
									interrupted_by_user: true,
									...(cancelledIds.length === 0 ? {} : { event_ids: cancelledIds }),
									usage: nextExt.turn_usage,
								},
							})
							yield* updateExtendedContext(sessionId, (cur) => ({
								...cur,
								turn_completed_at: {
									...(cur.turn_completed_at ?? {}),
									[String(turn)]: cur.turn_completed_at?.[String(turn)] ?? idleRow.createdAt,
								},
							}))
							yield* publishSessionWebhook(
								meta.tenantId,
								sessionId,
								idleRow,
								"session.status_idled",
							)
							activeTurnInputs.delete(`${sessionId}:${turn}`)
							return { kind: "interrupted" as const, stopReason }
						}
						const pendingCallIds = (yield* stub.listPendingToolConfirmations(turn)).map(
							(c) => c.tool_use_id,
						)
						if (pendingCallIds.length === 0) {
							// All parked calls were already answered before the pause settled; continue immediately.
							yield* stub.patchDetails({ open_model_request_id: null, paused: false })
							return { kind: "continue" as const, nextSegment: segment + 1 }
						}
						yield* stub.patchDetails({ paused: true, open_model_request_id: null })
						yield* stub.applyAction({
							type: "pause_for_action",
							callIds: pendingCallIds,
						})
						const pauseRow = yield* appendAndPublish(sessionId, {
							eventId: submittedSessionEventId(sessionId, `pause:${turn}:${segment}`),
							turn,
							type: "session.status_idle",
							payload: {
								type: "session.status_idle",
								turn,
								stop_reason: { type: "requires_action" },
								event_ids: pendingCallIds,
								usage: nextExt.turn_usage,
							},
						})
						yield* publishSessionWebhook(meta.tenantId, sessionId, pauseRow, "session.status_idled")
						yield* syncTenantIndex(meta.tenantId, sessionId, "idle", turn, true, LISTED)
						return { kind: "paused" as const }
					}),
				)
				if (pauseResult.kind === "continue") {
					yield* forkTurnExecution(sessionId, turn, pauseResult.nextSegment, batch)
				} else if (pauseResult.kind === "interrupted") {
					yield* maybeDrainPendingQueue(sessionId, meta.tenantId, pauseResult.stopReason)
				}
				return
			}
			if (err._tag === "TurnInterrupted") {
				yield* settleTurnInterrupted(
					sessionId,
					meta.tenantId,
					turn,
					segment,
					requestId,
					err.model_usage ?? EMPTY_MODEL_USAGE,
				)
				return
			}
			if (err._tag === "TurnFailed") {
				yield* settleTurnFailure(
					sessionId,
					meta.tenantId,
					turn,
					segment,
					requestId,
					err.error_type,
					err.message,
					err.model_usage ?? EMPTY_MODEL_USAGE,
					err.terminal,
					false,
				)
				return
			}
			yield* settleTurnFailure(
				sessionId,
				meta.tenantId,
				turn,
				segment,
				requestId,
				HARNESS_UNAVAILABLE,
				HARNESS_UNAVAILABLE_MESSAGE,
				EMPTY_MODEL_USAGE,
				false,
				true,
			)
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
					const snapshot = yield* getSnapshotOrNull(stub)
					if (snapshot === null) {
						return null
					}
					const { state, details } = snapshot
					if (
						details.archived ||
						details.deleted ||
						state.status !== "running" ||
						state.turn !== turn ||
						details.open_model_request_id !== requestId
					) {
						return null
					}
					const modelUsage: ModelUsage = usageOf(reply)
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
					yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `req-end:${turn}:${segment}`),
						turn,
						type: "span.model_request_end",
						payload: {
							type: "span.model_request_end",
							turn,
							request_seq: segment,
							model_request_start_id: requestId,
							model_usage: modelUsage,
							is_error: false,
						},
					})
					// A person who interrupted the turn stopped it, even if the harness finished it after the aborted tool.
					const interruptedByUser = details.interrupted
					const stopReason: StopReason = interruptedByUser
						? { type: "interrupted" }
						: reply.stop_reason.type === "refusal"
							? { type: "refusal" }
							: { type: "end_turn" }
					const turnBatch = activeTurnInputs.get(`${sessionId}:${turn}`) ?? []
					const nextExt = yield* updateExtendedContext(sessionId, (cur) => ({
						...cur,
						usage: addModelUsage(cur.usage, modelUsage),
						turn_usage: addModelUsage(cur.turn_usage, modelUsage),
						preview: { ...EMPTY_PREVIEW_STATE, stopped_request_id: requestId },
						last_reply_turn: turn,
						...(reply.stop_reason.type === "refusal"
							? {}
							: {
									last_context_turn: turn,
									published: retainPublishedTurn(
										cur.published ?? [],
										turn,
										turnBatch.map((m) => m.text),
										reply.text,
									),
								}),
					}))
					yield* stub.patchDetails({
						open_model_request_id: null,
						interrupted: false,
						paused: false,
					})
					const steerPrefix = `${turnOperationId(turn)}:steer:`
					yield* stub.applyAction({
						type: "complete_turn",
						stopReason: interruptedByUser
							? "interrupted"
							: reply.stop_reason.type === "refusal"
								? "refusal"
								: "end_turn",
						...(reply.late_steers === undefined
							? {}
							: {
									lateInputs: reply.late_steers.map((steer) =>
										steer.startsWith(steerPrefix) ? steer.slice(steerPrefix.length) : steer,
									),
								}),
					})
					const idleRow = yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `idle:${turn}:${segment}`),
						turn,
						type: "session.status_idle",
						payload: {
							type: "session.status_idle",
							turn,
							stop_reason: stopReason,
							...(interruptedByUser ? { interrupted_by_user: true as const } : {}),
							usage: nextExt.turn_usage,
						},
						...(reply.output === undefined ? {} : { runOutput: reply.output }),
						...(reply.verification === undefined ? {} : { runVerification: reply.verification }),
						...(reply.timing === undefined ? {} : { runTiming: reply.timing }),
					})
					yield* updateExtendedContext(sessionId, (cur) => ({
						...cur,
						...(cur.output_contracts?.[String(turn)] === undefined
							? {}
							: {
									output_contracts: Object.fromEntries(
										Object.entries(cur.output_contracts).filter(([key]) => key !== String(turn)),
									),
								}),
						...(cur.replay_calls?.[String(turn)] === undefined
							? {}
							: {
									replay_calls: Object.fromEntries(
										Object.entries(cur.replay_calls).filter(([key]) => key !== String(turn)),
									),
								}),
						...(cur.verify_steps?.[String(turn)] === undefined
							? {}
							: {
									verify_steps: Object.fromEntries(
										Object.entries(cur.verify_steps).filter(([key]) => key !== String(turn)),
									),
								}),
						...(cur.run_spend_limits?.[String(turn)] === undefined
							? {}
							: {
									run_spend_limits: Object.fromEntries(
										Object.entries(cur.run_spend_limits).filter(([key]) => key !== String(turn)),
									),
								}),
						turn_completed_at: {
							...(cur.turn_completed_at ?? {}),
							[String(turn)]: cur.turn_completed_at?.[String(turn)] ?? idleRow.createdAt,
						},
					}))
					yield* publishSessionWebhook(workspaceId, sessionId, idleRow, "session.status_idled")
					activeTurnInputs.delete(`${sessionId}:${turn}`)
					return {
						stopReason,
						outputSave: yield* startOutputSave(sessionId, turn, reply.replies_only),
					}
				}),
			)
			if (settled === null) {
				return
			}
			if (settled.outputSave !== undefined) {
				yield* Fiber.await(settled.outputSave)
			}
			yield* maybeDrainPendingQueue(sessionId, workspaceId, settled.stopReason)
		})

	const settleTurnInterrupted = (
		sessionId: SessionId,
		workspaceId: string,
		turn: number,
		segment: number,
		requestId: string,
		modelUsage: ModelUsage,
	) =>
		Effect.gen(function* () {
			const settled = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const stub = sessions.forSession(sessionId)
					const snapshot = yield* getSnapshotOrNull(stub)
					if (snapshot === null) {
						return null
					}
					const { state, details } = snapshot
					const abortedForBudget =
						state.status === "idle" &&
						state.lastStopReason === "budget_reached" &&
						details.open_model_request_id === requestId
					if (
						details.archived ||
						details.deleted ||
						(!abortedForBudget && state.status !== "running") ||
						state.turn !== turn ||
						details.open_model_request_id !== requestId
					) {
						return null
					}
					const interruptedByUser = !abortedForBudget && (details.interrupted || details.paused)
					const cancelledIds = yield* cancelPendingConfirmations(stub, turn)
					yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `req-end:${turn}:${segment}`),
						turn,
						type: "span.model_request_end",
						payload: {
							type: "span.model_request_end",
							turn,
							request_seq: segment,
							model_request_start_id: requestId,
							model_usage: modelUsage,
							is_error: !abortedForBudget,
						},
					})
					const nextExt = yield* updateExtendedContext(sessionId, (cur) => ({
						...cur,
						usage: addModelUsage(cur.usage, modelUsage),
						turn_usage: addModelUsage(cur.turn_usage, modelUsage),
						preview: { ...EMPTY_PREVIEW_STATE, stopped_request_id: requestId },
					}))
					const stopReason: StopReason = abortedForBudget
						? { type: "budget_reached" }
						: { type: "interrupted" }
					const budgetStop = abortedForBudget
						? yield* budgetStopOf(workspaceId, snapshot.meta.agentId, sessionId, "budget_reached")
						: null
					yield* stub.patchDetails({
						open_model_request_id: null,
						interrupted: false,
						paused: false,
					})
					if (!abortedForBudget) {
						yield* stub.applyAction({ type: "complete_turn", stopReason: "interrupted" })
					}
					const idleRow = yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `idle:${turn}:${segment}`),
						turn,
						type: "session.status_idle",
						payload: {
							type: "session.status_idle",
							turn,
							stop_reason: stopReason,
							...(interruptedByUser ? { interrupted_by_user: true as const } : {}),
							...(budgetStop === null ? {} : { budget_stop: budgetStop }),
							...(cancelledIds.length === 0 ? {} : { event_ids: cancelledIds }),
							usage: nextExt.turn_usage,
						},
					})
					yield* updateExtendedContext(sessionId, (cur) => ({
						...cur,
						turn_completed_at: {
							...(cur.turn_completed_at ?? {}),
							[String(turn)]: cur.turn_completed_at?.[String(turn)] ?? idleRow.createdAt,
						},
					}))
					yield* publishSessionWebhook(workspaceId, sessionId, idleRow, "session.status_idled")
					activeTurnInputs.delete(`${sessionId}:${turn}`)
					return {
						stopReason,
						outputSave: savesOutputs(stopReason)
							? yield* startOutputSave(sessionId, turn)
							: undefined,
					}
				}),
			)
			if (settled === null) {
				return
			}
			if (settled.outputSave !== undefined) {
				yield* Fiber.await(settled.outputSave)
			}
			yield* maybeDrainPendingQueue(sessionId, workspaceId, settled.stopReason)
		})

	const settleTurnFailure = (
		sessionId: SessionId,
		workspaceId: string,
		turn: number,
		segment: number,
		requestId: string,
		errorType: string,
		message: string,
		modelUsage: ModelUsage,
		terminal: boolean,
		abandoned: boolean,
	) =>
		Effect.gen(function* () {
			const settled = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const stub = sessions.forSession(sessionId)
					const snapshot = yield* getSnapshotOrNull(stub)
					if (snapshot === null) {
						return null
					}
					const { state, details } = snapshot
					const abortedForBudget =
						state.status === "idle" &&
						state.lastStopReason === "budget_reached" &&
						details.open_model_request_id === requestId
					if (
						details.archived ||
						details.deleted ||
						(!abortedForBudget && state.status !== "running") ||
						state.turn !== turn ||
						details.open_model_request_id !== requestId
					) {
						return null
					}
					const spendAdmission = checkSpendAdmission(state.spend)
					const budgetStop = abortedForBudget
						? ("budget_reached" as const)
						: errorType === "billing_error" && !spendAdmission.ok
							? spendAdmission.stopReason
							: errorType === "billing_error"
								? (state.spend.turnSpendStop ?? null)
								: null
					const cancelledIds = yield* cancelPendingConfirmations(stub, turn)
					yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `req-end:${turn}:${segment}`),
						turn,
						type: "span.model_request_end",
						payload: {
							type: "span.model_request_end",
							turn,
							request_seq: segment,
							model_request_start_id: requestId,
							model_usage: modelUsage,
							is_error: budgetStop === null,
						},
					})
					if (budgetStop === null) {
						yield* appendAndPublish(sessionId, {
							eventId: submittedSessionEventId(sessionId, `err:${turn}:${segment}`),
							turn,
							type: "session.error",
							payload: {
								type: "session.error",
								turn,
								error: {
									type: errorType,
									message,
									retry_status: { type: terminal ? "terminal" : "exhausted" },
								},
							},
						})
					}
					const nextExt = yield* updateExtendedContext(sessionId, (cur) => ({
						...cur,
						usage: addModelUsage(cur.usage, modelUsage),
						turn_usage: addModelUsage(cur.turn_usage, modelUsage),
						preview: { ...EMPTY_PREVIEW_STATE, stopped_request_id: requestId },
					}))
					const stopReason: StopReason =
						budgetStop !== null ? { type: budgetStop } : { type: "retries_exhausted" }
					const stoppedBy =
						budgetStop !== null && !terminal
							? yield* budgetStopOf(
									workspaceId,
									snapshot.meta.agentId,
									sessionId,
									budgetStop,
									state.spend.turnPendingMachineMs,
								)
							: null
					yield* stub.patchDetails({
						open_model_request_id: null,
						interrupted: false,
						paused: false,
					})
					if (!abortedForBudget) {
						yield* stub.applyAction(
							terminal
								? { type: "archive" }
								: { type: "complete_turn", stopReason: budgetStop ?? "error" },
						)
					}
					const endRow = yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(
							sessionId,
							`${terminal ? "term" : "idle"}:${turn}:${segment}`,
						),
						turn,
						type: terminal ? "session.status_terminated" : "session.status_idle",
						payload: terminal
							? {
									type: "session.status_terminated",
									turn,
									...(cancelledIds.length === 0 ? {} : { event_ids: cancelledIds }),
								}
							: {
									type: "session.status_idle",
									turn,
									stop_reason: stopReason,
									...(stoppedBy === null ? {} : { budget_stop: stoppedBy }),
									...(cancelledIds.length === 0 ? {} : { event_ids: cancelledIds }),
									usage: nextExt.turn_usage,
								},
					})
					yield* updateExtendedContext(sessionId, (cur) => ({
						...cur,
						turn_completed_at: {
							...(cur.turn_completed_at ?? {}),
							[String(turn)]: cur.turn_completed_at?.[String(turn)] ?? endRow.createdAt,
						},
					}))
					yield* publishSessionWebhook(
						workspaceId,
						sessionId,
						endRow,
						terminal ? "session.status_terminated" : "session.status_idled",
					)
					activeTurnInputs.delete(`${sessionId}:${turn}`)
					return {
						stopReason,
						outputSave:
							!terminal && savesOutputs(stopReason)
								? yield* startOutputSave(sessionId, turn)
								: undefined,
						runtime: decodeSessionRuntimeJson(details.runtime_json),
					}
				}),
			)
			if (settled === null) {
				return
			}
			if (abandoned) {
				yield* retryHarnessInterrupt(sessionId, turn, settled.runtime)
			}
			if (settled.outputSave !== undefined) {
				yield* Fiber.await(settled.outputSave)
			}
			if (!terminal) {
				yield* maybeDrainPendingQueue(sessionId, workspaceId, settled.stopReason)
			}
		})

	const forkTurnExecution = (
		sessionId: SessionId,
		turn: number,
		segment: number,
		batch: ReadonlyArray<QueuedTurnMessage>,
		existingRequestId?: string | null,
		preloadedReads?: PreloadedTurnReadsValue,
		freshDispatch = false,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			if (batch.length > 0) {
				activeTurnInputs.set(`${sessionId}:${turn}`, batch)
			}
			const startedAt = yield* Clock.currentTimeMillis
			const holder: TurnFiberHolder = { fiber: undefined }
			const work = executeTurn(
				sessionId,
				turn,
				segment,
				batch,
				existingRequestId,
				preloadedReads,
				freshDispatch,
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

	const readTurnMessages = (
		stub: ReturnType<typeof sessions.forSession>,
		turn: number,
	): Effect.Effect<ReadonlyArray<QueuedTurnMessage>> =>
		Effect.gen(function* () {
			const page = yield* stub
				.listEvents({ types: ["user.message"], order: "desc", limit: 20 })
				.pipe(Effect.catchDefect(() => Effect.succeed({ data: [], nextCursor: null })))
			const messages: Array<QueuedTurnMessage> = []
			for (const row of page.data.toReversed()) {
				if (row.turn !== turn) {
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
					if (activeTurnEntries.has(sessionId)) {
						return null
					}
					const stub = sessions.forSession(sessionId)
					const snapshot = yield* getSnapshotOrNull(stub)
					if (snapshot === null || snapshot.meta.tenantId !== workspaceId) {
						return null
					}
					const { state, details } = snapshot
					if (
						details.archived ||
						details.deleted ||
						details.paused ||
						state.status === "terminated" ||
						state.status === "paused"
					) {
						return null
					}
					if (state.status === "running" && state.turn > 0) {
						const segment = Math.max(1, details.model_requests_started)
						const cachedBatch = activeTurnInputs.get(`${sessionId}:${state.turn}`)
						const batch =
							cachedBatch !== undefined && cachedBatch.length > 0
								? cachedBatch
								: yield* readTurnMessages(stub, state.turn)
						return {
							kind: "resume" as const,
							turn: state.turn,
							segment,
							batch,
							existingRequestId: details.open_model_request_id,
						}
					}
					if (state.status === "idle" && isAutoDrainableStopReason(state.lastStopReason)) {
						const drained = yield* stub.drainPendingInputs({ runId: yield* nextUuid() })
						if (!drained.claimed) {
							return null
						}
						const runtime = decodeSessionRuntimeJson(drained.details.runtime_json)
						const runRow = yield* appendAndPublish(sessionId, {
							eventId: submittedSessionEventId(sessionId, `running:${drained.turn}`),
							turn: drained.turn,
							type: "session.status_running",
							payload: {
								type: "session.status_running",
								turn: drained.turn,
								...(runtime === undefined ? {} : { runtime }),
							},
						})
						yield* publishSessionWebhook(
							workspaceId,
							sessionId,
							runRow,
							"session.status_run_started",
						)
						return {
							kind: "drain" as const,
							turn: drained.turn,
							batch: drained.inputs,
						}
					}
					return null
				}),
			)
			if (action === null) {
				return
			}
			if (action.kind === "resume") {
				yield* forkTurnExecution(
					sessionId,
					action.turn,
					action.segment,
					action.batch,
					action.existingRequestId,
				)
			} else {
				yield* forkTurnExecution(
					sessionId,
					action.turn,
					1,
					action.batch,
					undefined,
					undefined,
					true,
				)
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
							Effect.logWarning("Old turns were not archived", { sessionId, cause }),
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

	const expireAdmission: SessionRunnerService["expireAdmission"] = (sessionId, workspaceId) =>
		withSessionLock(
			sessionId,
			Effect.gen(function* () {
				const stub = sessions.forSession(sessionId)
				const left = yield* tenants.forTenant(workspaceId).leaveAdmissionQueue(sessionId)
				const snapshot = yield* getSnapshotOrNull(stub)
				if (!left || snapshot === null || snapshot.state.status !== "idle") {
					return
				}
				const dropped = yield* stub.clearPendingInputs()
				const first = dropped[0]
				if (first === undefined) {
					return
				}
				const turn = snapshot.state.turn
				yield* appendAndPublish(sessionId, {
					eventId: submittedSessionEventId(sessionId, `admission-timeout:${first}`),
					turn,
					type: "session.error",
					payload: {
						type: "session.error",
						turn,
						error: {
							type: ERROR_CODES.admissionTimeout,
							message: `${dropped.length} message(s) waited ${ADMISSION_WAIT_MS / 60_000} minutes for a running slot and were dropped: ${dropped.join(", ")}.`,
							retry_status: { type: "terminal" },
						},
					},
				})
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
					const snapshot = yield* getSnapshotOrNull(stub)
					if (snapshot === null) {
						return null
					}
					const turnCtx = yield* readTurnStartContext(
						workspaceId,
						snapshot.meta.agentId,
						snapshot.meta.agentVersion,
						snapshot.meta.environmentId,
						true,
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

	const openSession = (given: OpenSessionInput): Effect.Effect<SessionViewSnapshot> =>
		Effect.gen(function* () {
			const inherited =
				given.model_spend_limit_micro_usd ?? given.agent_default_model_spend_limit_micro_usd
			const input: OpenSessionInput =
				inherited === null || inherited === undefined
					? given
					: { ...given, model_spend_limit_micro_usd: inherited }
			const stub = sessions.forSession(input.session_id)
			const unattended =
				input.unattended !== undefined
					? input.unattended
					: input.automation_run !== undefined
						? yield* resolveAutomationUnattended(input.automation_run)
						: undefined
			yield* stub.init({
				sessionId: input.session_id,
				tenantId: input.workspace_id,
				agentId: input.agent_id,
				agentVersion: input.agent_version,
				environmentId: input.environment_id,
				harness: input.harness,
				model: input.model,
				...(input.lineage_id === undefined ? {} : { lineageId: input.lineage_id }),
				...(input.ref_name === undefined ? {} : { refName: input.ref_name }),
				...(input.parent_session_id === undefined
					? {}
					: { parentSessionId: input.parent_session_id }),
				...(input.model_spend_limit_micro_usd === undefined
					? {}
					: { limitMicroUsd: input.model_spend_limit_micro_usd }),
				...(input.head_commit_id === undefined ? {} : { headCommitId: input.head_commit_id }),
			})
			if (input.idempotency !== undefined) {
				yield* stub.claimIdempotency({
					key_hash: input.idempotency.key_hash,
					fingerprint: input.idempotency.fingerprint,
					result_json: input.idempotency.result_json ?? "{}",
				})
			}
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
				...(input.key === undefined ? {} : { key: input.key }),
				...(input.channel_conversation === undefined
					? {}
					: { channel_conversation: input.channel_conversation }),
				...(input.connect_vault === undefined ? {} : { connect_vault: input.connect_vault }),
				...(unattended === undefined ? {} : { unattended }),
				...(input.model_spend_limit_micro_usd === undefined
					? {}
					: { model_spend_limit_micro_usd: input.model_spend_limit_micro_usd }),
				...(input.inherited === undefined
					? {}
					: {
							last_context_turn: input.inherited.turn,
							published: input.inherited.published,
							...(input.inherited.seed_published ? { seed_published: true as const } : {}),
							...(input.inherited.system_messages.length === 0
								? {}
								: {
										system_messages: input.inherited.system_messages,
										system_context_length: input.inherited.system_context_length,
									}),
						}),
			}
			yield* stub.patchDetails({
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
			})
			// The object's own job lists the session if this request dies before it does.
			if (yield* stub.beginPublish()) {
				const published = yield* stub.getSnapshot()
				if (published !== null) {
					yield* publishSessionTo(tenants, published)
				}
				yield* stub.finishPublish()
			}
			const snapshot = yield* readSnapshot(input.session_id, input.workspace_id)
			if (snapshot === null) {
				return yield* Effect.die(new Error(`Failed to read opened session ${input.session_id}`))
			}
			return snapshot
		})

	const sendInitialMessages: SessionRunnerService["sendInitialMessages"] = (input) =>
		Effect.gen(function* () {
			if (input.messages.length === 0) {
				return { started: false, turn: 0 }
			}
			const started = yield* withSessionLock(
				input.session_id,
				Effect.gen(function* () {
					const stub = sessions.forSession(input.session_id)
					const snapshot = yield* getSnapshotOrNull(stub)
					if (snapshot === null || snapshot.meta.tenantId !== input.workspace_id) {
						return null
					}
					const { meta, state, details } = snapshot
					if (details.deleted || details.archived || state.status === "terminated") {
						return null
					}
					if (state.turn > 0 || state.status !== "idle") {
						return { alreadyStarted: true as const, turn: state.turn }
					}
					const turnCtx = yield* readTurnStartContext(
						input.workspace_id,
						meta.agentId,
						meta.agentVersion,
						meta.environmentId,
						true,
						input.session_id,
					)
					if (turnCtx.paused) {
						return null
					}
					if (turnCtx.limited !== null) {
						return { limited: turnCtx.limited }
					}
					const transition = yield* stub.applyAction({
						type: "start_turn",
						runId: yield* nextUuid(),
					})
					if (!transition.turnStarted) {
						yield* releaseRunningClaim(
							input.workspace_id,
							input.session_id,
							turnCtx.runningClaimSeq,
						)
						return { alreadyStarted: true as const, turn: transition.state.turn }
					}
					const turn = transition.state.turn
					const batch: Array<QueuedTurnMessage> = []
					for (const [idx, msg] of input.messages.entries()) {
						const eventId = submittedSessionEventId(input.session_id, `evt_initial_${idx}`)
						yield* appendAndPublish(input.session_id, {
							eventId,
							turn,
							type: "user.message",
							payload: {
								type: "user.message",
								content: msg.blocks ?? [{ type: "text", text: msg.text }],
								...(msg.images !== undefined && msg.images.length > 0
									? { images: msg.images }
									: {}),
								...(msg.incoming_event === undefined ? {} : { incoming_event: msg.incoming_event }),
								...(msg.actor === undefined ? {} : { actor: msg.actor }),
								...(msg.traceparent === undefined ? {} : { traceparent: msg.traceparent }),
							},
						})
						batch.push({
							text: msg.text,
							images: msg.images ?? [],
							event_id: eventId,
							turn,
						})
					}
					const runtime = decodeSessionRuntimeJson(details.runtime_json)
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
			)
			return { started: true, turn: started.turn }
		})

	const submitUserMessage: SessionRunnerService["sendUserMessage"] = (input) =>
		Effect.gen(function* () {
			const outcome = yield* withSessionLock(
				input.session_id,
				Effect.gen(function* () {
					const stub = sessions.forSession(input.session_id)
					const snapshot = yield* getSnapshotOrNull(stub)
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
					const eventPayload = {
						type: "user.message",
						content: input.blocks ?? [{ type: "text", text: input.text }],
						...(input.images !== undefined && input.images.length > 0
							? { images: input.images }
							: {}),
						...(input.incoming_event === undefined ? {} : { incoming_event: input.incoming_event }),
						...(input.actor === undefined ? {} : { actor: input.actor }),
						...(input.traceparent === undefined ? {} : { traceparent: input.traceparent }),
					}
					const willStartTurn =
						snapshot.state.status === "idle" &&
						!snapshot.details.archived &&
						!snapshot.details.paused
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
							true,
							input.session_id,
							true,
							input.admission === "queue" ? nowMs + ADMISSION_WAIT_MS : undefined,
						)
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
						return { result: { status: "workspace_paused" as const }, fork: null }
					}
					// A text message told to steer reaches the model before the running turn's next call, instead of
					// waiting for the turn to end. Steered only once the harness admits it, so a refusal or failure queues it.
					let steeredTurn: number | undefined
					if (
						input.while_running === "steer" &&
						input.output === undefined &&
						input.verify === undefined &&
						input.run_spend_limit_micro_usd === undefined &&
						input.replay === undefined &&
						turnExecutor !== undefined &&
						!willStartTurn &&
						snapshot.state.status === "running" &&
						snapshot.state.turn > 0 &&
						!snapshot.details.archived &&
						!snapshot.details.paused &&
						!snapshot.details.interrupted &&
						(input.images ?? []).length === 0
					) {
						const turn = snapshot.state.turn
						const runtime = decodeSessionRuntimeJson(snapshot.details.runtime_json)
						const steered = yield* turnExecutor
							.steerTurn(
								conversationName(input.session_id, runtime?.generation),
								turnOperationId(turn),
								`${turnOperationId(turn)}:steer:${eventId}`,
								input.text,
							)
							.pipe(
								Effect.retry({ times: 1 }),
								Effect.catch((error) =>
									Effect.as(
										Effect.logWarning("Message not steered; queued", error),
										"idle" as const,
									),
								),
							)
						if (steered === "steered") {
							steeredTurn = turn
						}
					}
					const submitted = yield* stub.submitUserInput({
						runId: yield* nextUuid(),
						expectedTenantId: input.workspace_id,
						inputId: eventId,
						text: input.text,
						images: input.images ?? [],
						maxPending: MAX_PENDING_USER_MESSAGES,
						eventPayload,
						...(steeredTurn === undefined ? {} : { steeredTurn }),
						...(admission === null ? {} : { awaitingAdmission: true }),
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
					if (submitted.status === "archived") {
						return { result: { status: "terminated" as const }, fork: null }
					}
					if (submitted.status === "paused") {
						return {
							result: { status: "queue_full" as const, awaiting_action: true as const },
							fork: null,
						}
					}
					if (submitted.status === "queue_full") {
						return {
							result: { status: "queue_full" as const, queue_length: submitted.queue_length },
							fork: null,
						}
					}
					if (submitted.status === "duplicate") {
						if (runnerKey !== undefined && input.event_id !== undefined) {
							yield* stub.claimIdempotency({
								key_hash: runnerKey,
								fingerprint: input.event_id,
								result_json: JSON.stringify({
									event: submitted.event,
									turn: submitted.turn,
									started: submitted.started,
								}),
							})
						}
						return {
							result: {
								status: "ok" as const,
								event: submitted.event,
								turn: submitted.turn,
								started: submitted.started,
							},
							fork: null,
						}
					}
					const event = submitted.event
					if (event === null) {
						return yield* Effect.die(new Error("submitUserInput returned null event"))
					}
					const output = input.output
					if (output !== undefined) {
						const turn = submitted.turn
						yield* updateExtendedContext(input.session_id, (cur) => ({
							...cur,
							output_contracts: {
								...Object.fromEntries(
									Object.entries(cur.output_contracts ?? {}).filter(([key]) => Number(key) >= turn),
								),
								[String(turn)]: output,
							},
						}))
					}
					const replay = input.replay
					if (replay !== undefined) {
						const turn = submitted.turn
						yield* updateExtendedContext(input.session_id, (cur) => ({
							...cur,
							replay_calls: {
								...Object.fromEntries(
									Object.entries(cur.replay_calls ?? {}).filter(([key]) => Number(key) >= turn),
								),
								[String(turn)]: replay,
							},
						}))
					}
					const verify = input.verify
					if (verify !== undefined) {
						const turn = submitted.turn
						yield* updateExtendedContext(input.session_id, (cur) => ({
							...cur,
							verify_steps: {
								...Object.fromEntries(
									Object.entries(cur.verify_steps ?? {}).filter(([key]) => Number(key) >= turn),
								),
								[String(turn)]: verify,
							},
						}))
					}
					const runSpendLimit = input.run_spend_limit_micro_usd
					if (runSpendLimit !== undefined) {
						const turn = submitted.turn
						yield* updateExtendedContext(input.session_id, (cur) => ({
							...cur,
							run_spend_limits: {
								...Object.fromEntries(
									Object.entries(cur.run_spend_limits ?? {}).filter(([key]) => Number(key) >= turn),
								),
								[String(turn)]: runSpendLimit,
							},
						}))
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
						return {
							result: { status: "ok" as const, event, turn: submitted.turn, started: false },
							fork: null,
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
						result: { status: "ok" as const, event, turn, started: true },
						fork: { turn, batch, preloadedReads },
					}
				}),
			)
			if (outcome.fork !== null) {
				yield* forkTurnExecution(
					input.session_id,
					outcome.fork.turn,
					1,
					outcome.fork.batch,
					undefined,
					outcome.fork.preloadedReads,
					true,
				)
			}
			return outcome.result
		})

	const sendSystemMessage: SessionRunnerService["sendSystemMessage"] = (input) =>
		withSessionLock(
			input.session_id,
			Effect.gen(function* () {
				const stub = sessions.forSession(input.session_id)
				const snapshot = yield* getSnapshotOrNull(stub)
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
				if (state.status === "paused" || details.paused) {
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
				yield* updateExtendedContext(input.session_id, (cur) => ({
					...cur,
					system_messages: [...(cur.system_messages ?? []), input.text],
					system_context_length: (cur.system_context_length ?? 0) + contentJsonLen,
				}))
				const event = yield* appendAndPublish(input.session_id, {
					eventId: input.event_id ?? sessionEventId(input.session_id, `sys:${nowMs}`),
					turn: state.turn,
					type: "system.message",
					payload: {
						type: "system.message",
						content: blocks,
					},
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
			return stopped.status === "ok" || stopped.status === "not_running"
				? yield* submitUserMessage(input)
				: first
		})

	const changeContext: SessionRunnerService["changeContext"] = (input) =>
		withSessionLock(
			input.session_id,
			executeChangeContext({ sessions, turns: turnExecutor }, input),
		)

	const sendUserInterrupt: SessionRunnerService["sendUserInterrupt"] = (input) =>
		Effect.gen(function* () {
			const outcome = yield* withSessionLock(
				input.session_id,
				Effect.gen(function* () {
					const stub = sessions.forSession(input.session_id)
					const snapshot = yield* getSnapshotOrNull(stub)
					if (snapshot === null || snapshot.meta.tenantId !== input.workspace_id) {
						return { result: { status: "not_found" as const }, after: null }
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
					if (state.status !== "running" && state.status !== "paused") {
						return { result: { status: "not_running" as const }, after: null }
					}
					const nowMs = yield* Clock.currentTimeMillis
					const runtime = decodeSessionRuntimeJson(details.runtime_json)
					const wasPaused = state.status === "paused" || details.paused
					const event = yield* appendAndPublish(input.session_id, {
						eventId: input.event_id ?? sessionEventId(input.session_id, `int:${nowMs}`),
						turn: state.turn,
						type: "user.interrupt",
						payload: { type: "user.interrupt", turn: state.turn },
					})
					if (runnerKey !== undefined && input.event_id !== undefined) {
						yield* stub.claimIdempotency({
							key_hash: runnerKey,
							fingerprint: input.event_id,
							result_json: JSON.stringify({ event }),
						})
					}
					if (wasPaused) {
						const cancelledIds = yield* cancelPendingConfirmations(stub, state.turn)
						const preExt = decodeSessionExtendedContext(details.system_context_json)
						const stopReason: StopReason = { type: "interrupted" }
						yield* stub.patchDetails({
							interrupted: false,
							paused: false,
							open_model_request_id: null,
						})
						yield* stub.applyAction({ type: "complete_turn", stopReason: "interrupted" })
						const idleRow = yield* appendAndPublish(input.session_id, {
							eventId: submittedSessionEventId(input.session_id, `idle-int:${state.turn}:${nowMs}`),
							turn: state.turn,
							type: "session.status_idle",
							payload: {
								type: "session.status_idle",
								turn: state.turn,
								stop_reason: stopReason,
								interrupted_by_user: true,
								...(cancelledIds.length === 0 ? {} : { event_ids: cancelledIds }),
								usage: preExt.turn_usage,
							},
						})
						yield* updateExtendedContext(input.session_id, (cur) => ({
							...cur,
							preview: {
								...EMPTY_PREVIEW_STATE,
								stopped_request_id: cur.preview.stopped_request_id,
							},
							turn_completed_at: {
								...(cur.turn_completed_at ?? {}),
								[String(state.turn)]:
									cur.turn_completed_at?.[String(state.turn)] ?? idleRow.createdAt,
							},
						}))
						yield* publishSessionWebhook(
							input.workspace_id,
							input.session_id,
							idleRow,
							"session.status_idled",
						)
						yield* syncTenantIndex(
							input.workspace_id,
							input.session_id,
							"idle",
							state.turn,
							false,
							LISTED,
						)
						activeTurnInputs.delete(`${input.session_id}:${state.turn}`)
						return {
							result: { status: "ok" as const, event },
							after: {
								kind: "paused" as const,
								turn: state.turn,
								runtime,
							},
						}
					}
					const segment = Math.max(1, details.model_requests_started)
					const openRequestId = details.open_model_request_id
					yield* stub.patchDetails({ interrupted: true })
					yield* updateExtendedContext(input.session_id, (cur) => ({
						...cur,
						preview: {
							...EMPTY_PREVIEW_STATE,
							stopped_request_id:
								openRequestId ??
								`${segmentKey(input.session_id, state.turn, segment)}:req:${segment}`,
						},
					}))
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
					const { turn, segment, openRequestId, runtime } = outcome.after
					if (harness !== undefined) {
						yield* forkBackground(
							harness
								.interrupt({
									session_id: input.session_id,
									turn,
									...(runtime === undefined ? {} : { runtime }),
								})
								.pipe(
									Effect.catchTag("HarnessUnavailable", () =>
										abandonRunningTurn(
											input.session_id,
											input.workspace_id,
											turn,
											segment,
											openRequestId,
											HARNESS_UNAVAILABLE,
											HARNESS_UNAVAILABLE_MESSAGE,
										),
									),
									Effect.ignore,
								),
							scope,
						)
					}
				}
			}
			return outcome.result
		})

	const continueAfterAnswer = (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
		turn: number,
		details: SessionDetailsRecord,
		answeredId: string,
	) =>
		Effect.gen(function* () {
			const stub = sessions.forSession(sessionId)
			const remaining = yield* stub.listPendingToolConfirmations(turn)
			let resumed = false
			let fork: { readonly turn: number; readonly segment: number } | null = null
			if (details.paused) {
				if (remaining.length > 0) {
					const ext = decodeSessionExtendedContext(details.system_context_json)
					yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `pause-refresh:${turn}:${answeredId}`),
						turn,
						type: "session.status_idle",
						payload: {
							type: "session.status_idle",
							turn,
							stop_reason: { type: "requires_action" },
							event_ids: remaining.map((c) => c.tool_use_id),
							usage: ext.turn_usage,
						},
					})
				} else {
					const nextSegment = details.model_requests_started + 1
					const runtime = decodeSessionRuntimeJson(details.runtime_json)
					yield* stub.patchDetails({ paused: false })
					const runRow = yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `running:${turn}:${nextSegment}`),
						turn,
						type: "session.status_running",
						payload: {
							type: "session.status_running",
							turn,
							...(runtime === undefined ? {} : { runtime }),
						},
					})
					yield* publishSessionWebhook(workspaceId, sessionId, runRow, "session.status_run_started")
					yield* syncTenantIndex(workspaceId, sessionId, "running", turn, false, LISTED)
					fork = { turn, segment: nextSegment }
					resumed = true
				}
			}
			return { resumed, fork }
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
					const snapshot = yield* getSnapshotOrNull(stub)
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
					const expired: Array<string> = []
					for (const call of due) {
						if (
							(yield* stub.resolveToolConfirmation({ id: call.id, status: "expired" })) !== null
						) {
							yield* stub.applyAction({ type: "resume_action", callId: call.tool_use_id })
							expired.push(call.tool_use_id)
						}
					}
					const last = expired.at(-1)
					if (last === undefined) {
						return null
					}
					return (yield* continueAfterAnswer(sessionId, workspaceId, state.turn, details, last))
						.fork
				}),
			)
			if (fork !== null) {
				yield* forkTurnExecution(
					sessionId,
					fork.turn,
					fork.segment,
					activeTurnInputs.get(`${sessionId}:${fork.turn}`) ?? [],
				)
			}
		})

	const answerToolConfirmation: SessionRunnerService["answerToolConfirmation"] = (input) =>
		Effect.gen(function* () {
			const outcome = yield* withSessionLock(
				input.session_id,
				Effect.gen(function* () {
					const stub = sessions.forSession(input.session_id)
					const snapshot = yield* getSnapshotOrNull(stub)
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
						existing.kind !== "confirmation" ||
						existing.turn !== state.turn
					) {
						return { result: { status: "not_pending" as const }, fork: null }
					}
					yield* stub.resolveToolConfirmation({
						id: confirmationId,
						status: input.allow ? "approved" : "denied",
						approved: input.allow,
						result_json:
							input.deny_message === undefined || input.deny_message === null
								? null
								: JSON.stringify({ deny_message: input.deny_message }),
					})
					const nowMs = yield* Clock.currentTimeMillis
					const event = yield* appendAndPublish(input.session_id, {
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
						},
					})
					yield* stub.applyAction({ type: "resume_action", callId: input.tool_use_id })
					const { resumed, fork } = yield* continueAfterAnswer(
						input.session_id,
						input.workspace_id,
						existing.turn,
						details,
						input.tool_use_id,
					)
					if (runnerKey !== undefined && input.event_id !== undefined) {
						yield* stub.claimIdempotency({
							key_hash: runnerKey,
							fingerprint: input.event_id,
							result_json: JSON.stringify({ event, resumed }),
						})
					}
					return { result: { status: "ok" as const, event, resumed }, fork }
				}),
			)
			if (outcome.fork !== null) {
				yield* forkTurnExecution(
					input.session_id,
					outcome.fork.turn,
					outcome.fork.segment,
					activeTurnInputs.get(`${input.session_id}:${outcome.fork.turn}`) ?? [],
				)
			}
			return outcome.result
		})

	const returnCustomToolResult: SessionRunnerService["returnCustomToolResult"] = (input) =>
		Effect.gen(function* () {
			const outcome = yield* withSessionLock(
				input.session_id,
				Effect.gen(function* () {
					const stub = sessions.forSession(input.session_id)
					const snapshot = yield* getSnapshotOrNull(stub)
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
						existing.kind !== "custom_tool" ||
						existing.turn !== state.turn
					) {
						return { result: { status: "not_pending" as const }, fork: null }
					}
					if (existing.tool_name === ASK_USER_TOOL && input.source !== "user.answer") {
						return { result: { status: "question" as const }, fork: null }
					}
					yield* stub.resolveToolConfirmation({
						id: confirmationId,
						status: "returned",
						result_json: JSON.stringify({
							text: input.text,
							images: input.images ?? [],
							is_error: input.is_error ?? false,
						}),
					})
					const nowMs = yield* Clock.currentTimeMillis
					const contentBlocks = input.content ?? [{ type: "text" as const, text: input.text }]
					const event = yield* appendAndPublish(input.session_id, {
						eventId:
							input.event_id ??
							sessionEventId(input.session_id, `toolres:${input.tool_use_id}:${nowMs}`),
						turn: existing.turn,
						type: "user.custom_tool_result",
						payload: {
							type: "user.custom_tool_result",
							custom_tool_use_id: input.tool_use_id,
							content: contentBlocks,
							...(input.is_error ? { is_error: true as const } : {}),
						},
					})
					yield* stub.applyAction({ type: "resume_action", callId: input.tool_use_id })
					const { resumed, fork } = yield* continueAfterAnswer(
						input.session_id,
						input.workspace_id,
						existing.turn,
						details,
						input.tool_use_id,
					)
					if (runnerKey !== undefined && input.event_id !== undefined) {
						yield* stub.claimIdempotency({
							key_hash: runnerKey,
							fingerprint: input.event_id,
							result_json: JSON.stringify({ event, resumed }),
						})
					}
					return { result: { status: "ok" as const, event, resumed }, fork }
				}),
			)
			if (outcome.fork !== null) {
				yield* forkTurnExecution(
					input.session_id,
					outcome.fork.turn,
					outcome.fork.segment,
					activeTurnInputs.get(`${input.session_id}:${outcome.fork.turn}`) ?? [],
				)
			}
			return outcome.result
		})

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
					const snapshot = yield* getSnapshotOrNull(stub)
					if (snapshot === null || snapshot.meta.tenantId !== workspaceId) {
						return { found: false as const }
					}
					const { state, details } = snapshot
					if (details.deleted) {
						return { found: false as const }
					}
					if (details.archived) {
						return { found: true as const, justArchived: false as const }
					}
					const nowMs = yield* Clock.currentTimeMillis
					const runningEntry = activeTurnEntries.get(sessionId)
					if (runningEntry !== undefined) {
						yield* Fiber.interrupt(runningEntry.fiber).pipe(Effect.ignore)
						activeTurnEntries.delete(sessionId)
					}
					const wasActive = state.status === "running" || state.status === "paused"
					const cancelledIds = wasActive ? yield* cancelPendingConfirmations(stub, state.turn) : []
					if (wasActive && details.open_model_request_id !== null) {
						yield* appendAndPublish(sessionId, {
							eventId: submittedSessionEventId(sessionId, `req-end-archive:${state.turn}:${nowMs}`),
							turn: state.turn,
							type: "span.model_request_end",
							payload: {
								type: "span.model_request_end",
								turn: state.turn,
								request_seq: Math.max(1, details.model_requests_started),
								model_request_start_id: details.open_model_request_id,
								model_usage: EMPTY_MODEL_USAGE,
								is_error: true,
							},
						})
					}
					yield* stub.patchDetails({
						archived: true,
						archived_at: nowMs,
						paused: false,
						open_model_request_id: null,
					})
					yield* stub.applyAction({ type: "archive" })
					const termRow = yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `terminated:${nowMs}`),
						turn: state.turn,
						type: "session.status_terminated",
						payload: {
							type: "session.status_terminated",
							turn: state.turn,
							...(cancelledIds.length === 0 ? {} : { event_ids: cancelledIds }),
						},
					})
					if (wasActive) {
						yield* updateExtendedContext(sessionId, (cur) => ({
							...cur,
							preview: EMPTY_PREVIEW_STATE,
							turn_completed_at: {
								...(cur.turn_completed_at ?? {}),
								[String(state.turn)]:
									cur.turn_completed_at?.[String(state.turn)] ?? termRow.createdAt,
							},
						}))
					}
					yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `archived:${nowMs}`),
						turn: state.turn,
						type: "session.archived",
						payload: { type: "session.archived" },
					})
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
					yield* syncTenantIndex(workspaceId, sessionId, "terminated", state.turn, false, ARCHIVED)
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
		executeForkSession(
			{
				sessions,
				repos: Option.getOrUndefined(repoClientOpt),
				turns: turnExecutor,
				openSession,
			},
			input,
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

	// What a session's subagent sessions have settled, when the session has a model spend limit they count against.
	const subagentsSpentUnderLimit = (stub: ReturnType<typeof sessions.forSession>) =>
		Effect.gen(function* () {
			const snapshot = yield* stub.getSnapshot()
			if (snapshot?.state.spend.limitMicroUsd === undefined) {
				return 0
			}
			const spent = yield* Effect.forEach(
				yield* stub.listSubagentSessions(),
				(child) =>
					Effect.map(
						sessions.forSession(child.sessionId).getSnapshot(),
						(childSnapshot) => childSnapshot?.state.spend.settledMicroUsd ?? 0,
					),
				{ concurrency: 8 },
			)
			return spent.reduce((sum, micro) => sum + micro, 0)
		})

	const beginModelUsage: SessionRunnerService["beginModelUsage"] = (input) =>
		Effect.gen(function* () {
			const stub = sessions.forSession(input.session_id)
			const nowMs = yield* Clock.currentTimeMillis
			let agentId = input.agent_id
			if (agentId === undefined) {
				const snapshot = yield* stub.getSnapshot()
				if (snapshot === null) {
					return yield* Effect.die(new Error("SessionDO has not been initialized"))
				}
				if (snapshot.state.status !== "running" || snapshot.state.turn !== input.turn) {
					return { allowed: false as const, reason: "turn_ended" as const }
				}
				agentId = snapshot.meta.agentId
			}
			const budget = yield* workspaceBudgetAdmission({
				workspaceId: input.workspace_id,
				agentId,
				sessionId: input.session_id,
				nowMs,
				...(input.turn_machine_ms === undefined ? {} : { pendingMachineMs: input.turn_machine_ms }),
			})
			if (budget === "blocked" || budget === "unavailable" || budget === "unpriced") {
				// Refusing the call ends the turn through its failure; calls already sent finish.
				const reason = budget === "blocked" ? "budget_reached" : "budget_unavailable"
				yield* stub.applyAction({
					type: "spend_refused",
					reason,
					...(input.turn_machine_ms === undefined
						? {}
						: { pendingMachineMs: input.turn_machine_ms }),
				})
				return { allowed: false as const, reason }
			}
			const subagentsSpent = yield* subagentsSpentUnderLimit(stub)
			// Admission is checked again with the request recorded in one step, after the await above.
			return yield* stub.admitModelRequest({
				...(subagentsSpent === 0 ? {} : { subagents_spent_micro_usd: subagentsSpent }),
				request_id: input.request_id,
				turn: input.turn,
				provider: input.provider,
				model: input.model,
				...(input.pricing_json === undefined ? {} : { pricing_json: input.pricing_json }),
				...(input.max_cost_micro_usd === undefined
					? {}
					: { max_cost_micro_usd: input.max_cost_micro_usd }),
				workspace_budget: budget,
			})
		})

	const settleModelUsage: SessionRunnerService["settleModelUsage"] = (input) =>
		Effect.gen(function* () {
			const stub = sessions.forSession(input.session_id)
			const nowMs = input.now_ms ?? (yield* Clock.currentTimeMillis)
			const settledRequest = yield* stub.settleModelRequest({
				request_id: input.request_id,
				status: input.status,
				input_tokens: input.input_tokens,
				output_tokens: input.output_tokens,
				total_tokens: input.total_tokens,
				cost_micro_usd: input.cost_micro_usd,
				priced: input.priced,
				...(input.cost_reported === true ? { cost_reported: true } : {}),
			})
			if (settledRequest === null) {
				// An unknown request may only be closed as failed; one settled already changes nothing.
				const existing = yield* stub.getModelRequest(input.request_id)
				return { ok: existing !== null || input.status === "failed", abortRunaway: false }
			}
			const transition = yield* stub.applyAction({
				type: "model_settled",
				costMicroUsd: input.priced ? input.cost_micro_usd : null,
			})
			const stateAfter = transition.state
			const isRunning = stateAfter.status === "running"
			const runawaySession =
				isRunning &&
				shouldAbortRunawaySpend(stateAfter.spend.settledMicroUsd, stateAfter.spend.limitMicroUsd)
			const recordSpend = input.record_workspace_budgets === true
			const checkRunaway = isRunning && !runawaySession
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
								now_ms: nowMs,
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
			const abortedByBudget = isRunning && (runawaySession || budgetSettlement.runaway)
			if (abortedByBudget) {
				yield* stub.receiveTenantBudgetStop().pipe(Effect.ignore)
			}
			const abortRunaway = transition.abortedForRunawaySpend || abortedByBudget
			if (abortRunaway) {
				const harness = Option.getOrUndefined(harnessOpt)
				if (harness !== undefined) {
					yield* harness
						.interrupt({ session_id: input.session_id, turn: stateAfter.turn })
						.pipe(Effect.ignore)
				}
			}
			return { ok: true, abortRunaway }
		})

	return {
		openSession,
		getSession: readSnapshot,
		appendAndPublish,
		sendInitialMessages,
		sendUserMessage,
		sendSystemMessage,
		sendUserInterrupt,
		changeContext,
		answerToolConfirmation,
		returnCustomToolResult,
		archiveSession,
		deleteSession,
		forkSession,
		waitForTurnSettlement,
		getQueuedMessages: (sessionId) =>
			sessions
				.forSession(sessionId)
				.listPendingInputs()
				.pipe(
					Effect.map((rows) => rows.map((row) => row.payload)),
					Effect.catchDefect(() => Effect.succeed([])),
				),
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

// A turn that starts after the check still gets the change, placed at its next boundary.
const executeChangeContext = (
	deps: {
		readonly sessions: SessionClientService
		readonly turns: Pick<TurnExecutorService, "changeContext"> | undefined
	},
	input: Parameters<SessionRunnerService["changeContext"]>[0],
): ReturnType<SessionRunnerService["changeContext"]> =>
	Effect.gen(function* () {
		const snapshot = yield* deps.sessions
			.forSession(input.session_id)
			.getSnapshot()
			.pipe(Effect.catchDefect(() => Effect.succeed(null)))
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
		if (state.status === "running" || state.status === "paused" || details.paused) {
			return { status: "running" as const }
		}
		if (deps.turns === undefined) {
			return { status: "unavailable" as const }
		}
		const runtime = decodeSessionRuntimeJson(details.runtime_json)
		const changed = yield* deps.turns
			.changeContext(conversationName(input.session_id, runtime?.generation), input.change)
			.pipe(Effect.option)
		if (Option.isNone(changed)) {
			return { status: "unavailable" as const }
		}
		return { status: changed.value }
	})

const FORK_IDEMPOTENCY_COMPLETED_JSON = '{"forked":true}'

const executeForkSession = (
	deps: {
		readonly sessions: SessionClientService
		readonly repos: RepoClientService | undefined
		readonly turns: Pick<TurnExecutorService, "forkConversation"> | undefined
		readonly openSession: (input: OpenSessionInput) => Effect.Effect<SessionViewSnapshot>
	},
	input: ForkSessionInput,
): Effect.Effect<ForkSessionResult> =>
	Effect.gen(function* () {
		const targetStub = deps.sessions.forSession(input.new_session_id)
		const readTargetSnapshotOrNull = () =>
			targetStub.getSnapshot().pipe(Effect.catchDefect(() => Effect.succeed(null)))

		let targetAlreadyInitialized = false
		if (input.idempotency !== undefined) {
			const existingTarget = yield* readTargetSnapshotOrNull()
			if (existingTarget !== null && !existingTarget.details.deleted) {
				if (existingTarget.meta.tenantId !== input.workspace_id) {
					return { status: "conflict" as const }
				}
				const claim = yield* targetStub.claimIdempotency({
					key_hash: input.idempotency.key_hash,
					fingerprint: input.idempotency.fingerprint,
					result_json: "{}",
				})
				if (claim.status === "conflict") {
					return { status: "conflict" as const }
				}
				if (claim.status === "reused" && claim.result_json !== "{}") {
					return {
						status: "ok" as const,
						session: buildSessionViewSnapshot(
							existingTarget.meta,
							existingTarget.state,
							existingTarget.details,
						),
					}
				}
				if (claim.status === "claimed") {
					// Pre-existing session had no matching idempotency record for this key; refuse to clobber it.
					return { status: "conflict" as const }
				}
				// claim.status === "reused" && claim.result_json === "{}" -> resume an incomplete fork attempt.
				targetAlreadyInitialized = true
			}
		}

		const sourceStub = deps.sessions.forSession(input.source_session_id)
		const readSourceSnapshotOrNull = () =>
			sourceStub.getSnapshot().pipe(Effect.catchDefect(() => Effect.succeed(null)))
		const sourceSnapshot = yield* readSourceSnapshotOrNull()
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
		// Details are written before the events they go with, so read after the events they must cover.
		const sourceDetails = (yield* readSourceSnapshotOrNull())?.details
		if (sourceDetails === undefined || sourceDetails.deleted) {
			return { status: "not_found" as const }
		}
		const forkRefName = `refs/heads/fork/${input.new_session_id}`
		const sourceExt = decodeSessionExtendedContext(sourceDetails.system_context_json)
		const runtime = decodeSessionRuntimeJson(sourceDetails.runtime_json)
		const keptTurn = firstPage.endedTurnAtSeq
		const published = (sourceExt.published ?? []).filter((exchange) => exchange.turn <= keptTurn)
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
					agentVersion: sourceMeta.agentVersion,
					environmentId: sourceMeta.environmentId,
					harness: sourceMeta.harness,
					model: sourceMeta.model,
					lineageId: firstPage.lineageId,
					refName: forkRefName,
					parentSessionId: input.source_session_id,
					...(sourceExt.model_spend_limit_micro_usd === undefined
						? {}
						: { limitMicroUsd: sourceExt.model_spend_limit_micro_usd }),
					pendingFork: true,
				})
				initializedByThisCall = true
				if (input.idempotency !== undefined) {
					const claim = yield* targetStub.claimIdempotency({
						key_hash: input.idempotency.key_hash,
						fingerprint: input.idempotency.fingerprint,
						result_json: "{}",
					})
					if (claim.status === "conflict") {
						initializedByThisCall = false
						return { status: "conflict" as const }
					}
					if (claim.status === "reused" && claim.result_json !== "{}") {
						initializedByThisCall = false
						const existingSnap = yield* readTargetSnapshotOrNull()
						if (existingSnap !== null && !existingSnap.details.deleted) {
							return {
								status: "ok" as const,
								session: buildSessionViewSnapshot(
									existingSnap.meta,
									existingSnap.state,
									existingSnap.details,
								),
							}
						}
					}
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
				for (const event of page.events) {
					if (event.type === "system.message") {
						systemMessages += 1
						systemLength += systemContextLength(event)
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
				agent_version: sourceMeta.agentVersion,
				environment_id: sourceMeta.environmentId,
				harness: sourceMeta.harness,
				model: sourceMeta.model,
				// A fork keeps the source's own limit, given below, and takes no default.
				agent_default_model_spend_limit_micro_usd: null,
				title: input.title === undefined ? sourceDetails.title : input.title,
				metadata_json: input.metadata_json ?? sourceDetails.metadata_json,
				overrides_json: sourceDetails.overrides_json,
				resources: decodeSessionResourcesJson(sourceDetails.resources_json),
				mcp_server_credentials: sourceExt.mcp_server_credentials,
				machine_credentials: sourceExt.machine_credentials,
				vault_ids: sourceExt.vault_ids,
				...(sourceExt.model_spend_limit_micro_usd === undefined
					? {}
					: { model_spend_limit_micro_usd: sourceExt.model_spend_limit_micro_usd }),
				lineage_id: firstPage.lineageId,
				ref_name: forkRefName,
				parent_session_id: input.source_session_id,
				...(runtime === undefined ? {} : { runtime }),
				inherited: {
					turn: keptTurn,
					published,
					seed_published: !inherited && published.length > 0,
					system_messages: (sourceExt.system_messages ?? []).slice(0, systemMessages),
					system_context_length: systemLength,
				},
				...(input.idempotency === undefined
					? {}
					: {
							idempotency: {
								key_hash: input.idempotency.key_hash,
								fingerprint: input.idempotency.fingerprint,
								result_json: FORK_IDEMPOTENCY_COMPLETED_JSON,
							},
						}),
			})
			return { status: "ok" as const, session: opened }
		}).pipe(Effect.onError(() => rollbackUnpublishedFork()))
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
	repos?: RepoClientService,
	turns?: Pick<TurnExecutorService, "forkConversation" | "changeContext">,
): SessionRunnerService => {
	const openSession: SessionRunnerService["openSession"] = (input) =>
		Effect.map(sessions.forSession(input.session_id).runnerOpenSession(input), (snap) =>
			buildSessionViewSnapshot(snap.meta, snap.state, snap.details),
		)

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
				Effect.catchDefect(() => Effect.succeed(null)),
			)

	return {
		openSession,
		getSession,
		appendAndPublish: (sessionId, input) => sessions.forSession(sessionId).appendEvent(input),
		sendInitialMessages: (input) =>
			sessions.forSession(input.session_id).runnerSendInitialMessages(input),
		sendUserMessage: (input) => sessions.forSession(input.session_id).runnerSendUserMessage(input),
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
		forkSession: (input) => executeForkSession({ sessions, repos, turns, openSession }, input),
		changeContext: (input) => executeChangeContext({ sessions, turns }, input),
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
		getQueuedMessages: (sessionId) =>
			sessions
				.forSession(sessionId)
				.listPendingInputs()
				.pipe(
					Effect.map((rows) => rows.map((row) => row.payload)),
					Effect.catchDefect(() => Effect.succeed([])),
				),
		ensureTurnActive: () => Effect.void,
		recoverSessionFromAlarm: () => Effect.void,
		expireUnansweredActions: () => Effect.void,
		admitQueued: () => Effect.succeed(false),
		expireAdmission: () => Effect.void,
		beginModelUsage: (input) =>
			Effect.gen(function* () {
				const res = yield* sessions.forSession(input.session_id).runnerBeginModelUsage(input)
				if (res.allowed) {
					return { allowed: true as const }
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
		return makeSessionRunnerRemote(sessions, repos, turns)
	}),
)
