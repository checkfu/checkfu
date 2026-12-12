import {
	NO_SESSION_INPUTS,
	decodeGraph,
	decodeSessionInputs,
	hasAutomationSessionInputs,
	overrideAutomationSessionInputs,
} from "@checkfu/domain/Automation"
import type { McpServerCredential } from "@checkfu/domain/Mcp"
import { ARCHIVED, DELETED, LISTED } from "@checkfu/domain/Listing"
import {
	HARNESS_UNAVAILABLE,
	HARNESS_UNAVAILABLE_MESSAGE,
	Harness,
	OutputsSaver,
	SessionId,
	addModelUsage,
	modelEventId,
	segmentKey,
	sessionEventId,
	submittedSessionEventId,
	toolConfirmationId,
	usageOf,
} from "@checkfu/domain/Session"
import type {
	HarnessReply,
	HarnessTurnInput,
	MachineCredential,
	MessageImage,
	SessionResource,
	SessionRuntime,
	SessionViewSnapshot,
	TextBlock,
	ToolResultContent,
} from "@checkfu/domain/Session"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import type { Unattended } from "@checkfu/pi/session-protocol"
import {
	AgentId,
	MAX_AGENT_SYSTEM_LENGTH,
	SessionId as SdkSessionId,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import type { ModelUsage, StopReason } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import { forkBackground, isInsideWorkerRequest } from "../CloudflareWaitUntil.ts"
import { RepoClient } from "../Repo/RepoClient.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantListingUpsertRow } from "../Tenant/TenantStore.ts"
import {
	UsageStore,
	enforceRunawaySpendAbort,
	isBlockedByWorkspaceBudget,
} from "../Usage/UsageStore.ts"
import { AutomationClient } from "../Workflow/AutomationClient.ts"
import { SessionClient } from "./SessionClient.ts"
import { SessionEventBus } from "./SessionEventBus.ts"
import { checkSpendAdmission } from "./SessionState.ts"
import { SessionTurnRecovery } from "./SessionTurnRecovery.ts"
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
import type { SessionEventRow } from "./SessionStore.ts"

const MAX_PENDING_USER_MESSAGES = 8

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

const shouldDrainQueue = (pendingCount: number, stopReason: StopReason): boolean =>
	pendingCount > 0 &&
	(stopReason.type === "end_turn" ||
		stopReason.type === "retries_exhausted" ||
		stopReason.type === "interrupted")

/** Input payload required to initialize and open a new session. */
export interface OpenSessionInput {
	readonly session_id: SessionId
	readonly workspace_id: WorkspaceId
	readonly agent_id: string
	readonly agent_version: number
	readonly environment_id: string
	readonly harness: string
	readonly model: string
	readonly title: string | null
	readonly metadata_json: string
	readonly overrides_json?: string
	readonly resources: ReadonlyArray<SessionResource>
	readonly mcp_server_credentials: ReadonlyArray<McpServerCredential>
	readonly machine_credentials: ReadonlyArray<MachineCredential>
	readonly vault_ids: ReadonlyArray<string>
	readonly end_user?: string
	readonly model_spend_limit_micro_usd?: number
	readonly max_steps?: number
	readonly reuse_key?: string | null
	readonly lineage_id?: string
	readonly ref_name?: string
	readonly parent_session_id?: string | null
	readonly automation_run?: SessionExtendedContext["automation_run"]
	readonly unattended?: Unattended
	readonly runtime?: SessionRuntime
	readonly idempotency?: {
		readonly key_hash: string
		readonly fingerprint: string
		readonly result_json?: string
	}
	readonly initial_message?: {
		readonly text: string
		readonly images?: ReadonlyArray<MessageImage>
		readonly incoming_event?: unknown
	}
}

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
		}>
	}) => Effect.Effect<{ readonly started: boolean; readonly turn: number }>
	readonly sendUserMessage: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly text: string
		readonly blocks?: ReadonlyArray<TextBlock>
		readonly images?: ReadonlyArray<MessageImage>
		readonly incoming_event?: unknown
		readonly event_id?: string
	}) => Effect.Effect<
		| {
				readonly status: "ok"
				readonly event: SessionEventRow
				readonly turn: number
				readonly started: boolean
		  }
		| { readonly status: "not_found" }
		| { readonly status: "terminated" }
		| { readonly status: "queue_full"; readonly awaiting_action?: true }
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
	}) => Effect.Effect<
		| { readonly status: "ok"; readonly event: SessionEventRow; readonly resumed: boolean }
		| { readonly status: "not_found" }
		| { readonly status: "not_pending" }
		| { readonly status: "terminated" }
	>
	readonly archiveSession: (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
	) => Effect.Effect<SessionViewSnapshot | null>
	readonly deleteSession: (sessionId: SessionId, workspaceId: WorkspaceId) => Effect.Effect<boolean>
	readonly forkSession: (input: {
		readonly source_session_id: SessionId
		readonly new_session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly at_seq?: number
		readonly title?: string | null
		readonly metadata_json?: string
	}) => Effect.Effect<SessionViewSnapshot | null>
	readonly waitForTurnSettlement: (
		sessionId: string,
		turn: number,
		timeout?: Duration.Input,
	) => Effect.Effect<{ readonly settled: boolean; readonly snapshot: SessionViewSnapshot | null }>
	readonly getQueuedMessages: (sessionId: string) => ReadonlyArray<QueuedTurnMessage>
	readonly ensureTurnActive: (sessionId: SessionId, workspaceId: WorkspaceId) => Effect.Effect<void>
	readonly beginModelUsage: (input: {
		readonly session_id: SessionId
		readonly workspace_id: WorkspaceId
		readonly request_id: string
		readonly turn: number
		readonly provider: string
		readonly model: string
		readonly pricing_json?: string
	}) => Effect.Effect<
		| { readonly allowed: true }
		| { readonly allowed: false; readonly reason: "budget_reached" | "budget_unavailable" }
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
	}) => Effect.Effect<{ readonly abortRunaway: boolean }>
}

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

/** Constructs the `SessionRunnerService` coordinating `SessionDO`, `TenantDO`, and execution harnesses. */
export const makeSessionRunner = Effect.gen(function* () {
	const sessions = yield* SessionClient
	const tenants = yield* TenantClient
	const bus = yield* SessionEventBus
	const repoClientOpt = yield* Effect.serviceOption(RepoClient)
	const harnessOpt = yield* Effect.serviceOption(Harness)
	const outputsSaverOpt = yield* Effect.serviceOption(OutputsSaver)
	const usageStoreOpt = yield* Effect.serviceOption(UsageStore)
	const webhookEventsOpt = yield* Effect.serviceOption(WebhookEvents)
	const scope = yield* Effect.scope

	const activeTurnEntries = new Map<
		string,
		{ readonly fiber: Fiber.Fiber<void, never>; readonly startedAt: number }
	>()
	const recoveryStruckRequests = new Set<string>()
	const activeOutputSaves = new Map<string, Fiber.Fiber<void, never>>()
	const activeInterruptRetries = new Map<string, Fiber.Fiber<void, never>>()
	const activeTurnInputs = new Map<string, ReadonlyArray<QueuedTurnMessage>>()
	const queuedMessages = new Map<string, Array<QueuedTurnMessage>>()
	const sessionLocks = new Map<string, Semaphore.Semaphore>()
	let eventNonce = 0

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
	) => {
		const webhookEvents = Option.getOrUndefined(webhookEventsOpt)
		if (webhookEvents === undefined) {
			return Effect.void
		}
		return webhookEvents
			.publish({
				event_id: `evt_session_${sessionId}_${row.seq}`,
				event_type: eventType,
				resource_type: "session",
				resource_id: sessionId,
				occurred_at: row.createdAt,
				workspace_id: WorkspaceId.make(workspaceId),
			})
			.pipe(Effect.ignore)
	}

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
							session_title_search: title === undefined ? null : (title ?? "").toLowerCase(),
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
					yield* syncTenantIndex(workspaceId, sessionId, "idle", turn, false, LISTED)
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
					const preTurnSpendStop = !spendAdmission.ok
						? spendAdmission.stopReason
						: details.model_spend_stop === "budget_reached"
							? ("budget_reached" as const)
							: null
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
						yield* syncTenantIndex(meta.tenantId, sessionId, "idle", turn, false, LISTED)
						activeTurnInputs.delete(`${sessionId}:${turn}`)
						return null
					}
					if (
						existingRequestId !== undefined &&
						existingRequestId !== null &&
						details.open_model_request_id === existingRequestId
					) {
						return { meta, ext, runtime, resources, requestId: existingRequestId }
					}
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
					return { meta, ext, runtime, resources, requestId }
				}),
			)
			if (setup === null) {
				return
			}
			const { meta, ext, runtime, resources, requestId } = setup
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

			const inputImages = batch.flatMap((m) => m.images)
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
				...(inputImages.length > 0 ? { images: inputImages } : {}),
				...(systemContext === undefined ? {} : { system_context: systemContext }),
				...(ext.unattended === undefined ? {} : { unattended: ext.unattended }),
				last_reply_turn: ext.last_reply_turn ?? 0,
				last_context_turn: ext.last_context_turn ?? 0,
				segment,
				...(runtime === undefined ? {} : { runtime, published: ext.published ?? [] }),
			}

			const outcome = yield* Effect.result(harness.runTurn(turnInput))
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
							yield* syncTenantIndex(meta.tenantId, sessionId, "idle", turn, false, LISTED)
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
					const stopReason: StopReason =
						reply.stop_reason.type === "refusal" ? { type: "refusal" } : { type: "end_turn" }
					const turnBatch = activeTurnInputs.get(`${sessionId}:${turn}`) ?? []
					const nextExt = yield* updateExtendedContext(sessionId, (cur) => ({
						...cur,
						usage: addModelUsage(cur.usage, modelUsage),
						turn_usage: addModelUsage(cur.turn_usage, modelUsage),
						preview: { ...EMPTY_PREVIEW_STATE, stopped_request_id: requestId },
						last_reply_turn: turn,
						...(stopReason.type === "refusal"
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
					yield* stub.applyAction({
						type: "complete_turn",
						stopReason: stopReason.type === "end_turn" ? "end_turn" : "error",
					})
					const idleRow = yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `idle:${turn}:${segment}`),
						turn,
						type: "session.status_idle",
						payload: {
							type: "session.status_idle",
							turn,
							stop_reason: stopReason,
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
					yield* syncTenantIndex(workspaceId, sessionId, "idle", turn, false, LISTED)
					activeTurnInputs.delete(`${sessionId}:${turn}`)
					return { stopReason }
				}),
			)
			if (settled === null) {
				return
			}
			const saver = Option.getOrUndefined(outputsSaverOpt)
			if (saver !== undefined) {
				const saveFiber = yield* forkBackground(
					saver.save({ session_id: sessionId, turn }).pipe(
						Effect.ignore,
						Effect.ensuring(
							Effect.sync(() => {
								activeOutputSaves.delete(sessionId)
							}),
						),
					),
					scope,
				)
				activeOutputSaves.set(sessionId, saveFiber)
				yield* Fiber.await(saveFiber).pipe(Effect.ignore)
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
					yield* syncTenantIndex(workspaceId, sessionId, "idle", turn, false, LISTED)
					activeTurnInputs.delete(`${sessionId}:${turn}`)
					return { stopReason }
				}),
			)
			if (settled === null) {
				return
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
							: errorType === "billing_error" && details.model_spend_stop === "budget_reached"
								? ("budget_reached" as const)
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
					yield* syncTenantIndex(
						workspaceId,
						sessionId,
						terminal ? "terminated" : "idle",
						turn,
						false,
						LISTED,
					)
					activeTurnInputs.delete(`${sessionId}:${turn}`)
					if (terminal) {
						queuedMessages.delete(sessionId)
					}
					return {
						stopReason,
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
			if (!terminal) {
				yield* maybeDrainPendingQueue(sessionId, workspaceId, settled.stopReason)
			}
		})

	const WORKER_RECOVERY_REFRESH_MS = 25_000
	// A third of the recovery interval, so two lost reports do not make a live turn look abandoned.
	const TURN_KEEP_ALIVE_MS = 10_000

	const forkTurnExecution = (
		sessionId: SessionId,
		turn: number,
		segment: number,
		batch: ReadonlyArray<QueuedTurnMessage>,
		existingRequestId?: string | null,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			if (batch.length > 0) {
				activeTurnInputs.set(`${sessionId}:${turn}`, batch)
			}
			const startedAt = yield* Clock.currentTimeMillis
			const holder: TurnFiberHolder = { fiber: undefined }
			const keepAlive = sessions
				.forSession(sessionId)
				.keepTurnAlive()
				.pipe(
					Effect.catchDefect(() => Effect.void),
					Effect.delay(TURN_KEEP_ALIVE_MS),
					Effect.forever,
				)
			const work = Effect.raceFirst(
				executeTurn(sessionId, turn, segment, batch, existingRequestId),
				keepAlive,
			).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						if (existingRequestId !== undefined && existingRequestId !== null) {
							recoveryStruckRequests.delete(existingRequestId)
						}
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

	// `unreported` is set by the Session object's alarm: the runner has not reported for a whole
	// recovery interval, so a turn fiber this isolate still holds is as stale as a Worker's.
	const reviveTurn = (
		sessionId: SessionId,
		workspaceId: WorkspaceId,
		unreported: boolean,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			if (Option.isNone(harnessOpt)) {
				return
			}
			const refreshStale = unreported || (yield* isInsideWorkerRequest)
			const nowMs = yield* Clock.currentTimeMillis
			const currentEntry = activeTurnEntries.get(sessionId)
			if (
				currentEntry !== undefined &&
				(!refreshStale || nowMs - currentEntry.startedAt < WORKER_RECOVERY_REFRESH_MS)
			) {
				return
			}
			const pending = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const entryNow = activeTurnEntries.get(sessionId)
					if (
						entryNow !== undefined &&
						(!refreshStale || nowMs - entryNow.startedAt < WORKER_RECOVERY_REFRESH_MS)
					) {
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
						state.status !== "running" ||
						state.turn <= 0
					) {
						return null
					}
					const segment = Math.max(1, details.model_requests_started)
					if (
						entryNow === undefined &&
						details.open_model_request_id !== null &&
						!recoveryStruckRequests.has(details.open_model_request_id)
					) {
						recoveryStruckRequests.add(details.open_model_request_id)
						const strike = yield* stub.applyAction({ type: "recovery_strike", atMs: nowMs })
						if (strike.failedByRecoveryExhaustion) {
							recoveryStruckRequests.delete(details.open_model_request_id)
							const turn = state.turn
							const openRequestId = details.open_model_request_id
							const cancelledIds = yield* cancelPendingConfirmations(stub, turn)
							const preExt = decodeSessionExtendedContext(details.system_context_json)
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
							yield* appendAndPublish(sessionId, {
								eventId: submittedSessionEventId(sessionId, `err:${turn}:${segment}`),
								turn,
								type: "session.error",
								payload: {
									type: "session.error",
									turn,
									error: {
										type: "recovery_exhausted",
										message: "The run was sealed after 3 crash recovery strikes within 15 minutes.",
										retry_status: { type: "exhausted" },
									},
								},
							})
							yield* stub.patchDetails({
								open_model_request_id: null,
								interrupted: false,
								paused: false,
							})
							const stopReason: StopReason = { type: "retries_exhausted" }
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
								preview: { ...EMPTY_PREVIEW_STATE, stopped_request_id: openRequestId },
								turn_completed_at: {
									...(cur.turn_completed_at ?? {}),
									[String(turn)]: cur.turn_completed_at?.[String(turn)] ?? idleRow.createdAt,
								},
							}))
							yield* publishSessionWebhook(workspaceId, sessionId, idleRow, "session.status_idled")
							yield* syncTenantIndex(workspaceId, sessionId, "idle", turn, false, LISTED)
							activeTurnInputs.delete(`${sessionId}:${turn}`)
							return null
						}
					}
					const cachedBatch = activeTurnInputs.get(`${sessionId}:${state.turn}`)
					const batch =
						cachedBatch !== undefined && cachedBatch.length > 0
							? cachedBatch
							: yield* readTurnMessages(stub, state.turn)
					return {
						turn: state.turn,
						segment,
						batch,
						existingRequestId: details.open_model_request_id,
					}
				}),
			)
			if (pending !== null) {
				yield* forkTurnExecution(
					sessionId,
					pending.turn,
					pending.segment,
					pending.batch,
					pending.existingRequestId,
				)
			}
		})

	const ensureTurnActive: SessionRunnerService["ensureTurnActive"] = (sessionId, workspaceId) =>
		reviveTurn(sessionId, workspaceId, false)

	const turnRecovery = yield* Effect.serviceOption(SessionTurnRecovery)
	if (Option.isSome(turnRecovery)) {
		turnRecovery.value.register((sessionId, workspaceId) =>
			reviveTurn(SessionId.make(sessionId), WorkspaceId.make(workspaceId), true),
		)
	}

	const maybeDrainPendingQueue = (
		sessionId: SessionId,
		workspaceId: string,
		stopReason: StopReason,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const started = yield* withSessionLock(
				sessionId,
				Effect.gen(function* () {
					const queue = queuedMessages.get(sessionId)
					if (queue === undefined || queue.length === 0) {
						return null
					}
					if (!shouldDrainQueue(queue.length, stopReason)) {
						// Keep queued messages intact so the next user message merges with them.
						return null
					}
					const stub = sessions.forSession(sessionId)
					const snapshot = yield* getSnapshotOrNull(stub)
					if (snapshot === null) {
						return null
					}
					const { state: beforeState, details } = snapshot
					if (details.archived || details.deleted || beforeState.status !== "idle") {
						return null
					}
					const batch = queue.splice(0, queue.length)
					const nowMs = yield* Clock.currentTimeMillis
					const transition = yield* stub.applyAction({
						type: "start_turn",
						runId: `run_${sessionId}_${nowMs}`,
					})
					if (transition.state.status !== "running" || transition.state.turn === beforeState.turn) {
						queue.unshift(...batch)
						return null
					}
					const nextTurn = transition.state.turn
					const runtime = decodeSessionRuntimeJson(details.runtime_json)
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
					yield* publishSessionWebhook(workspaceId, sessionId, runRow, "session.status_run_started")
					yield* syncTenantIndex(workspaceId, sessionId, "running", nextTurn, false, LISTED)
					return { nextTurn, batch }
				}),
			)
			if (started !== null) {
				yield* forkTurnExecution(sessionId, started.nextTurn, 1, started.batch)
			}
		})

	const openSession = (input: OpenSessionInput): Effect.Effect<SessionViewSnapshot> =>
		Effect.gen(function* () {
			const stub = sessions.forSession(input.session_id)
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
				...(input.max_steps === undefined ? {} : { maxSteps: input.max_steps }),
			})
			if (input.idempotency !== undefined) {
				yield* stub.claimIdempotency({
					key_hash: input.idempotency.key_hash,
					fingerprint: input.idempotency.fingerprint,
					result_json: input.idempotency.result_json ?? "{}",
				})
			}
			const unattended =
				input.unattended !== undefined
					? input.unattended
					: input.automation_run !== undefined
						? yield* resolveAutomationUnattended(input.automation_run)
						: undefined
			const ext: SessionExtendedContext = {
				...DEFAULT_EXTENDED_CONTEXT,
				mcp_server_credentials: input.mcp_server_credentials,
				machine_credentials: input.machine_credentials,
				vault_ids: input.vault_ids,
				...(input.end_user === undefined ? {} : { end_user: input.end_user }),
				...(input.automation_run === undefined ? {} : { automation_run: input.automation_run }),
				...(unattended === undefined ? {} : { unattended }),
				...(input.model_spend_limit_micro_usd === undefined
					? {}
					: { model_spend_limit_micro_usd: input.model_spend_limit_micro_usd }),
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
			const tenant = tenants.forTenant(input.workspace_id)
			yield* tenants.directory.registerSessionDirectory({
				session_id: input.session_id,
				workspace_id: input.workspace_id,
				agent_id: input.agent_id,
				environment_id: input.environment_id,
			})
			const meta = yield* stub.getMeta()
			const createdAt = meta.createdAt
			const memoryMounts = input.resources
				.filter(
					(r): r is Extract<SessionResource, { readonly type: "memory_store" }> =>
						r.type === "memory_store",
				)
				.map((r) => ({ session_id: input.session_id, memory_store_id: r.memory_store_id }))
			yield* tenant
				.recordListingRows(
					[
						makeSessionListingRow({
							id: input.session_id,
							workspace_id: input.workspace_id,
							created_at: createdAt,
							agent_id: input.agent_id,
							status: LISTED,
							session_agent_version: input.agent_version,
							session_title_search: (input.title ?? "").toLowerCase(),
							deployment_id: input.automation_run?.automation_id ?? null,
							session_status: "idle",
							session_status_seq: createdAt,
							session_requires_action: 0,
						}),
					],
					memoryMounts,
				)
				.pipe(Effect.ignore)
			if (input.initial_message !== undefined) {
				yield* sendUserMessage({
					session_id: input.session_id,
					workspace_id: input.workspace_id,
					text: input.initial_message.text,
					...(input.initial_message.images === undefined
						? {}
						: { images: input.initial_message.images }),
					...(input.initial_message.incoming_event === undefined
						? {}
						: { incoming_event: input.initial_message.incoming_event }),
				})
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
					const { state, details } = snapshot
					if (details.deleted || details.archived || state.status === "terminated") {
						return null
					}
					if (state.turn > 0 || state.status !== "idle") {
						return { alreadyStarted: true as const, turn: state.turn }
					}
					const batch: Array<QueuedTurnMessage> = []
					for (const [idx, msg] of input.messages.entries()) {
						const eventId = submittedSessionEventId(input.session_id, `evt_initial_${idx}`)
						yield* appendAndPublish(input.session_id, {
							eventId,
							turn: 1,
							type: "user.message",
							payload: {
								type: "user.message",
								content: msg.blocks ?? [{ type: "text", text: msg.text }],
								...(msg.images !== undefined && msg.images.length > 0
									? { images: msg.images }
									: {}),
								...(msg.incoming_event === undefined ? {} : { incoming_event: msg.incoming_event }),
							},
						})
						batch.push({
							text: msg.text,
							images: msg.images ?? [],
							event_id: eventId,
							turn: 1,
						})
					}
					const nowMs = yield* Clock.currentTimeMillis
					const transition = yield* stub.applyAction({
						type: "start_turn",
						runId: `run_${input.session_id}_${nowMs}`,
					})
					const turn = transition.state.turn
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
					)
					yield* syncTenantIndex(
						input.workspace_id,
						input.session_id,
						"running",
						turn,
						false,
						LISTED,
					)
					return { alreadyStarted: false as const, turn, batch }
				}),
			)
			if (started === null) {
				return { started: false, turn: 0 }
			}
			if (started.alreadyStarted) {
				return { started: false, turn: started.turn }
			}
			yield* forkTurnExecution(input.session_id, started.turn, 1, started.batch)
			return { started: true, turn: started.turn }
		})

	const sendUserMessage: SessionRunnerService["sendUserMessage"] = (input) =>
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
					if (details.deleted) {
						return { result: { status: "not_found" as const }, fork: null }
					}
					if (details.archived || state.status === "terminated") {
						return { result: { status: "terminated" as const }, fork: null }
					}
					if (state.status === "paused" || details.paused) {
						return {
							result: { status: "queue_full" as const, awaiting_action: true as const },
							fork: null,
						}
					}
					const nowMs = yield* Clock.currentTimeMillis
					const queue = queuedMessages.get(input.session_id) ?? []
					if (state.status === "running" && queue.length >= MAX_PENDING_USER_MESSAGES) {
						return { result: { status: "queue_full" as const }, fork: null }
					}
					eventNonce += 1
					const eventId =
						input.event_id ?? sessionEventId(input.session_id, `${nowMs}_${eventNonce}`)
					const targetTurn = state.turn + 1
					const event = yield* appendAndPublish(input.session_id, {
						eventId,
						turn: targetTurn,
						type: "user.message",
						payload: {
							type: "user.message",
							content: input.blocks ?? [{ type: "text", text: input.text }],
							...(input.images !== undefined && input.images.length > 0
								? { images: input.images }
								: {}),
							...(input.incoming_event === undefined
								? {}
								: { incoming_event: input.incoming_event }),
						},
					})
					const msg: QueuedTurnMessage = {
						text: input.text,
						images: input.images ?? [],
						event_id: eventId,
						turn: targetTurn,
					}
					if (state.status === "running") {
						queue.push(msg)
						queuedMessages.set(input.session_id, queue)
						if (runnerKey !== undefined && input.event_id !== undefined) {
							yield* stub.claimIdempotency({
								key_hash: runnerKey,
								fingerprint: input.event_id,
								result_json: JSON.stringify({ event, turn: targetTurn, started: false }),
							})
						}
						return {
							result: { status: "ok" as const, event, turn: targetTurn, started: false },
							fork: null,
						}
					}
					const transition = yield* stub.applyAction({
						type: "start_turn",
						runId: `run_${input.session_id}_${nowMs}`,
					})
					if (transition.state.status !== "running" || transition.state.turn === state.turn) {
						queue.push(msg)
						queuedMessages.set(input.session_id, queue)
						if (runnerKey !== undefined && input.event_id !== undefined) {
							yield* stub.claimIdempotency({
								key_hash: runnerKey,
								fingerprint: input.event_id,
								result_json: JSON.stringify({ event, turn: targetTurn, started: false }),
							})
						}
						return {
							result: { status: "ok" as const, event, turn: targetTurn, started: false },
							fork: null,
						}
					}
					const turn = transition.state.turn
					const prior = queue.splice(0, queue.length)
					const batch = [...prior, msg]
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
					)
					yield* syncTenantIndex(
						input.workspace_id,
						input.session_id,
						"running",
						turn,
						false,
						LISTED,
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
						fork: { turn, batch },
					}
				}),
			)
			if (outcome.fork !== null) {
				yield* forkTurnExecution(input.session_id, outcome.fork.turn, 1, outcome.fork.batch)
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
					const remaining = yield* stub.listPendingToolConfirmations(existing.turn)
					let resumed = false
					let fork: { readonly turn: number; readonly segment: number } | null = null
					if (details.paused) {
						if (remaining.length > 0) {
							const ext = decodeSessionExtendedContext(details.system_context_json)
							yield* appendAndPublish(input.session_id, {
								eventId: submittedSessionEventId(
									input.session_id,
									`pause-refresh:${existing.turn}:${input.tool_use_id}`,
								),
								turn: existing.turn,
								type: "session.status_idle",
								payload: {
									type: "session.status_idle",
									turn: existing.turn,
									stop_reason: { type: "requires_action" },
									event_ids: remaining.map((c) => c.tool_use_id),
									usage: ext.turn_usage,
								},
							})
						} else {
							const nextSegment = details.model_requests_started + 1
							const runtime = decodeSessionRuntimeJson(details.runtime_json)
							yield* stub.patchDetails({ paused: false })
							const runRow = yield* appendAndPublish(input.session_id, {
								eventId: submittedSessionEventId(
									input.session_id,
									`running:${existing.turn}:${nextSegment}`,
								),
								turn: existing.turn,
								type: "session.status_running",
								payload: {
									type: "session.status_running",
									turn: existing.turn,
									...(runtime === undefined ? {} : { runtime }),
								},
							})
							yield* publishSessionWebhook(
								input.workspace_id,
								input.session_id,
								runRow,
								"session.status_run_started",
							)
							yield* syncTenantIndex(
								input.workspace_id,
								input.session_id,
								"running",
								existing.turn,
								false,
								LISTED,
							)
							fork = { turn: existing.turn, segment: nextSegment }
							resumed = true
						}
					}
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
					const remaining = yield* stub.listPendingToolConfirmations(existing.turn)
					let resumed = false
					let fork: { readonly turn: number; readonly segment: number } | null = null
					if (details.paused) {
						if (remaining.length > 0) {
							const ext = decodeSessionExtendedContext(details.system_context_json)
							yield* appendAndPublish(input.session_id, {
								eventId: submittedSessionEventId(
									input.session_id,
									`pause-refresh:${existing.turn}:${input.tool_use_id}`,
								),
								turn: existing.turn,
								type: "session.status_idle",
								payload: {
									type: "session.status_idle",
									turn: existing.turn,
									stop_reason: { type: "requires_action" },
									event_ids: remaining.map((c) => c.tool_use_id),
									usage: ext.turn_usage,
								},
							})
						} else {
							const nextSegment = details.model_requests_started + 1
							const runtime = decodeSessionRuntimeJson(details.runtime_json)
							yield* stub.patchDetails({ paused: false })
							const runRow = yield* appendAndPublish(input.session_id, {
								eventId: submittedSessionEventId(
									input.session_id,
									`running:${existing.turn}:${nextSegment}`,
								),
								turn: existing.turn,
								type: "session.status_running",
								payload: {
									type: "session.status_running",
									turn: existing.turn,
									...(runtime === undefined ? {} : { runtime }),
								},
							})
							yield* publishSessionWebhook(
								input.workspace_id,
								input.session_id,
								runRow,
								"session.status_run_started",
							)
							yield* syncTenantIndex(
								input.workspace_id,
								input.session_id,
								"running",
								existing.turn,
								false,
								LISTED,
							)
							fork = { turn: existing.turn, segment: nextSegment }
							resumed = true
						}
					}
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
					yield* publishSessionWebhook(workspaceId, sessionId, termRow, "session.status_terminated")
					yield* appendAndPublish(sessionId, {
						eventId: submittedSessionEventId(sessionId, `archived:${nowMs}`),
						turn: state.turn,
						type: "session.archived",
						payload: { type: "session.archived" },
					})
					yield* syncTenantIndex(workspaceId, sessionId, "terminated", state.turn, false, ARCHIVED)
					queuedMessages.delete(sessionId)
					activeTurnInputs.delete(`${sessionId}:${state.turn}`)
					return {
						found: true as const,
						justArchived: true as const,
						wasActive,
						turn: state.turn,
						runtime: decodeSessionRuntimeJson(details.runtime_json),
					}
				}),
			)
			if (!archived.found) {
				return null
			}
			if (archived.justArchived) {
				const outputSaveFiber = activeOutputSaves.get(sessionId)
				if (outputSaveFiber !== undefined) {
					yield* Fiber.await(outputSaveFiber).pipe(Effect.ignore)
				}
				const harness = Option.getOrUndefined(harnessOpt)
				if (harness !== undefined && archived.wasActive) {
					const interruptRes = yield* Effect.result(
						harness.interrupt({
							session_id: sessionId,
							turn: archived.turn,
							...(archived.runtime === undefined ? {} : { runtime: archived.runtime }),
						}),
					)
					if (Result.isFailure(interruptRes)) {
						yield* updateExtendedContext(sessionId, (cur) => ({
							...cur,
							unstopped_turn: archived.turn,
						}))
					}
				}
				if (harness !== undefined) {
					yield* harness.discardWorkspace({ session_id: sessionId }).pipe(Effect.ignore)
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
			yield* archiveSession(sessionId, workspaceId)
			yield* stub.erase()
			yield* stub.patchDetails({ deleted: true })
			queuedMessages.delete(sessionId)
			sessionLocks.delete(sessionId)
			yield* tenants.forTenant(workspaceId).recordListingRows(
				[
					makeSessionListingRow({
						id: sessionId,
						workspace_id: workspaceId,
						created_at: meta.createdAt,
						status: DELETED,
					}),
				],
				[],
			)
			yield* tenants.directory.deleteSessionDirectory(sessionId)
			const repoClient = Option.getOrUndefined(repoClientOpt)
			if (repoClient !== undefined) {
				yield* repoClient
					.forLineage(meta.lineageId)
					.deleteRefsAndGc([meta.refName, meta.harnessHomeRef])
					.pipe(Effect.ignore)
			}
			return true
		})

	const forkSession: SessionRunnerService["forkSession"] = (input) =>
		Effect.gen(function* () {
			const sourceStub = sessions.forSession(input.source_session_id)
			const sourceSnapshot = yield* getSnapshotOrNull(sourceStub)
			if (
				sourceSnapshot === null ||
				sourceSnapshot.meta.tenantId !== input.workspace_id ||
				sourceSnapshot.details.deleted
			) {
				return null
			}
			const { meta: sourceMeta, details: sourceDetails } = sourceSnapshot
			const snapshot = yield* sourceStub.exportForkSnapshot(input.at_seq)
			const forkRefName = `refs/heads/fork/${input.new_session_id}`
			const repoClient = Option.getOrUndefined(repoClientOpt)
			if (repoClient !== undefined && snapshot.commitIdAtSeq !== null) {
				yield* repoClient
					.forLineage(snapshot.lineageId)
					.forkRef({ sourceCommitId: snapshot.commitIdAtSeq, newRefName: forkRefName })
					.pipe(Effect.ignore)
			}
			const sourceExt = decodeSessionExtendedContext(sourceDetails.system_context_json)
			const created = yield* openSession({
				session_id: input.new_session_id,
				workspace_id: input.workspace_id,
				agent_id: sourceMeta.agentId,
				agent_version: sourceMeta.agentVersion,
				environment_id: sourceMeta.environmentId,
				harness: sourceMeta.harness,
				model: sourceMeta.model,
				title: input.title === undefined ? sourceDetails.title : input.title,
				metadata_json: input.metadata_json ?? sourceDetails.metadata_json,
				overrides_json: sourceDetails.overrides_json,
				resources: decodeSessionResourcesJson(sourceDetails.resources_json),
				mcp_server_credentials: sourceExt.mcp_server_credentials,
				machine_credentials: sourceExt.machine_credentials,
				vault_ids: sourceExt.vault_ids,
				...(sourceExt.end_user === undefined ? {} : { end_user: sourceExt.end_user }),
				...(sourceExt.model_spend_limit_micro_usd === undefined
					? {}
					: { model_spend_limit_micro_usd: sourceExt.model_spend_limit_micro_usd }),
				lineage_id: snapshot.lineageId,
				ref_name: forkRefName,
				parent_session_id: input.source_session_id,
			})
			yield* sessions
				.forSession(input.new_session_id)
				.importForkEvents(snapshot.events, snapshot.commitIdAtSeq)
			return created
		})

	const waitForTurnSettlement: SessionRunnerService["waitForTurnSettlement"] = (
		sessionId,
		turn,
		timeout = "120 seconds",
	) =>
		Effect.gen(function* () {
			const current = yield* readSnapshot(sessionId)
			if (
				current !== null &&
				current.turn >= turn &&
				(current.status === "idle" || current.status === "terminated")
			) {
				return { settled: true, snapshot: current }
			}
			const waitStream = bus.subscribe(sessionId).pipe(
				Stream.filter(
					(event) =>
						event.turn >= turn &&
						(event.type === "session.status_idle" || event.type === "session.status_terminated"),
				),
				Stream.take(1),
				Stream.runCollect,
				Effect.timeoutOption(timeout),
			)
			const arrived = yield* waitStream
			const after = yield* readSnapshot(sessionId)
			return { settled: Option.isSome(arrived), snapshot: after }
		})

	const beginModelUsage: SessionRunnerService["beginModelUsage"] = (input) =>
		Effect.gen(function* () {
			const stub = sessions.forSession(input.session_id)
			const nowMs = yield* Clock.currentTimeMillis
			const snapshot = yield* stub.getSnapshot()
			if (snapshot === null) {
				return yield* Effect.die(new Error("SessionDO has not been initialized"))
			}
			const { meta, state: currentState } = snapshot
			const blocked = yield* isBlockedByWorkspaceBudget({
				workspaceId: input.workspace_id,
				agentId: meta.agentId,
				sessionId: input.session_id,
				nowMs,
			})
			if (blocked) {
				yield* stub.receiveTenantBudgetStop()
				return { allowed: false as const, reason: "budget_reached" as const }
			}
			const admission = checkSpendAdmission(currentState.spend)
			if (!admission.ok) {
				return { allowed: false as const, reason: admission.stopReason }
			}
			yield* stub.applyAction({ type: "model_started" })
			yield* stub.beginModelRequest({
				request_id: input.request_id,
				turn: input.turn,
				provider: input.provider,
				model: input.model,
				...(input.pricing_json === undefined ? {} : { pricing_json: input.pricing_json }),
			})
			return { allowed: true as const }
		})

	const settleModelUsage: SessionRunnerService["settleModelUsage"] = (input) =>
		Effect.gen(function* () {
			const stub = sessions.forSession(input.session_id)
			const nowMs = yield* Clock.currentTimeMillis
			yield* stub.settleModelRequest({
				request_id: input.request_id,
				status: input.status,
				input_tokens: input.input_tokens,
				output_tokens: input.output_tokens,
				total_tokens: input.total_tokens,
				cost_micro_usd: input.cost_micro_usd,
				priced: input.priced,
			})
			const transition = yield* stub.applyAction({
				type: "model_settled",
				costMicroUsd: input.priced ? input.cost_micro_usd : null,
			})
			const usageStore = Option.getOrUndefined(usageStoreOpt)
			if (usageStore !== undefined) {
				yield* usageStore
					.record({
						id: input.request_id,
						workspace_id: input.workspace_id,
						session_id: SdkSessionId.make(input.session_id),
						agent_id: AgentId.make(input.agent_id),
						model: input.model,
						input_tokens: input.input_tokens,
						output_tokens: input.output_tokens,
						total_tokens: input.total_tokens,
						cost_micro_usd: input.cost_micro_usd,
						occurred_at_ms: nowMs,
					})
					.pipe(Effect.ignore)
			}
			const abortedByBudget = yield* enforceRunawaySpendAbort({
				sessionId: SdkSessionId.make(input.session_id),
				workspaceId: input.workspace_id,
				agentId: input.agent_id,
				nowMs,
				onAbort: (sid, turn) =>
					Effect.gen(function* () {
						const harness = Option.getOrUndefined(harnessOpt)
						if (harness !== undefined) {
							yield* harness
								.interrupt({ session_id: SessionId.make(sid), turn })
								.pipe(Effect.ignore)
						}
					}),
			})
			const abortRunaway = transition.abortedForRunawaySpend || abortedByBudget
			if (abortRunaway) {
				const harness = Option.getOrUndefined(harnessOpt)
				const state = yield* stub.getState()
				if (harness !== undefined) {
					yield* harness
						.interrupt({ session_id: input.session_id, turn: state.turn })
						.pipe(Effect.ignore)
				}
			}
			return { abortRunaway }
		})

	return {
		openSession,
		getSession: readSnapshot,
		appendAndPublish,
		sendInitialMessages,
		sendUserMessage,
		sendSystemMessage,
		sendUserInterrupt,
		answerToolConfirmation,
		returnCustomToolResult,
		archiveSession,
		deleteSession,
		forkSession,
		waitForTurnSettlement,
		getQueuedMessages: (sessionId) => queuedMessages.get(sessionId) ?? [],
		ensureTurnActive,
		beginModelUsage,
		settleModelUsage,
	} satisfies SessionRunnerService
})

/** Live `SessionRunner` layer constructed from `makeSessionRunner`. */
export const SessionRunnerLive = Layer.effect(SessionRunner, makeSessionRunner)
