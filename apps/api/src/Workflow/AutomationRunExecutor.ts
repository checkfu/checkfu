import { MAX_SETTLEMENT_BUDGETS } from "@checkfu/domain/Usage"
import type { PlatformPage } from "./PlatformDispatch.ts"
import { RuntimeContext } from "alchemy/RuntimeContext"
import {
	AGENT_UNAVAILABLE,
	AGENT_UNAVAILABLE_MESSAGE,
	AutomationDelivery,
	AutomationId,
	AutomationRunDeadline,
	workflowRunDeadlineSeconds,
	DEFAULT_DECIDE_MODEL,
	ENVIRONMENT_UNAVAILABLE,
	ENVIRONMENT_UNAVAILABLE_MESSAGE,
	JUDGMENT_UNAVAILABLE,
	Judgment,
	JudgmentRefused,
	NO_SESSION_INPUTS,
	PlatformAutomationOrigin,
	RESOURCE_UNAVAILABLE,
	SessionInputs,
	WORKFLOW_PARKED,
	WorkflowCode,
	WorkflowCodeRefused,
	WorkflowHttp,
	WorkflowHttpRefused,
	WORKFLOW_MODEL_OUTCOME_UNCONFIRMED,
	WorkflowModel,
	WorkflowModelRefused,
	WorkflowOutputRefused,
	WorkflowOutputs,
	WorkflowResourceRefused,
	WorkflowResources,
	WorkflowScriptDispatch,
	WorkflowTool,
	WorkflowToolRefused,
	addRunUsage,
	criteriaArtifactRead,
	decodeGraph,
	decodePlatformAutomationConfig,
	decodeSessionInputs,
	encodeSessionInputs,
	hasAutomationSessionInputs,
	IncomingAutomationEvent,
	incomingEventText,
	nextPlatformAutomationOrigin,
	overrideAutomationSessionInputs,
	renderStartingMessage,
	startingMessage,
	retryWorkflowAction,
	sessionIdOfNextRun,
	triggerContext,
	triggerDedupeKey,
	walkGraph,
	workflowForkBranchId,
	workflowForkId,
	workflowRecoveryPoint,
	workflowToolOutcomeUnconfirmed,
	automationRunPosition,
} from "@checkfu/domain/Automation"
import type {
	AutomationBatchResult,
	AutomationGraph,
	AutomationGuardSnapshot,
	AutomationSessionPosition,
	WorkflowModelUsage,
	WorkflowParked,
} from "@checkfu/domain/Automation"
import { LISTED } from "@checkfu/domain/Listing"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import { MessageText, SessionId } from "@checkfu/domain/Session"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import {
	AutomationPlatformTrigger,
	AutomationRunStep,
	AutomationWorkflowUsage,
	MAX_AUTOMATION_CHILD_DEPTH,
	MAX_AUTOMATION_CRITERIA_ATTEMPTS,
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	DEFAULT_AUTOMATION_BATCH_CONCURRENCY,
	MAX_AUTOMATION_BATCH_CONCURRENCY,
	MAX_WORKFLOW_AGENT_OUTPUT_LENGTH,
	MAX_AUTOMATION_INLINE_OUTPUT_BYTES,
	MAX_AUTOMATION_RUN_STEPS,
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import type {
	AutomationCriteria,
	AutomationNode,
	AutomationQuestion,
	AutomationSchedule,
} from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { forkBackground } from "../CloudflareWaitUntil.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { keyedSession } from "../Session/SessionKey.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import { RECOVERY_TICK_INTERVAL_MS } from "../Session/SessionState.ts"
import { RECOVERY_STRIKE_EXHAUSTED_MESSAGE } from "../Sqlite/RecoveryStrikes.ts"
import { decodeSessionExtendedContext } from "../Session/SessionSnapshotCodec.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantListingUpsertRow } from "../Tenant/TenantStore.ts"
import { AutomationClient } from "./AutomationClient.ts"
import { makeWorkflowConsolidation } from "./WorkflowConsolidation.ts"
import { POLL_STATE_KEY, decodePollState, makeAutomationPoll } from "./AutomationPolling.ts"
import type { PollState } from "./AutomationPolling.ts"
import type { AutomationClientService, AutomationStub } from "./AutomationClient.ts"
import { LocalAutomationRun } from "./AutomationRun.do.ts"
import { AutomationRunExecutor } from "./AutomationRunExecutorService.ts"
import type {
	AutomationRunExecutorService,
	RecoverableStepCandidate,
	StartAutomationRunInput,
	StartAutomationRunResult,
} from "./AutomationRunExecutorService.ts"
import { decodeStoredOrThrow } from "../Sqlite/StoredValue.ts"
import { ADMISSION_CHECK_INTERVAL_MS, deterministicScheduleSlotId } from "./AutomationStore.ts"
import type {
	AutomationConfigRecord,
	AutomationDetailsRecord,
	AutomationRunDetailsRecord,
	RunDetailsPatch,
	AutomationRunFinish,
	AutomationRunMeta,
	AutomationRunSettlement,
} from "./AutomationStore.ts"

const RUNNING_SLOT_POLL = Duration.seconds(1)

const runningLimitMessage = (limit: number) =>
	`The workspace runs its limit of ${limit} sessions at once, and no slot freed before the step's timeout.`

const runningLimitReached = (limit: number) => ({
	opened: false as const,
	error_type: ERROR_CODES.workspaceConcurrencyLimited,
	message: runningLimitMessage(limit),
	unrecoverable: false,
})

// A turn the workspace's running-session limit refuses waits for a free slot, up to the step's timeout.
const whenRunningSlotFrees = <A>(
	start: Effect.Effect<A>,
	limited: (result: A) => boolean,
	timeoutSeconds: number,
) =>
	timeoutSeconds <= 0
		? start
		: start.pipe(
				Effect.repeat({
					schedule: Schedule.spaced(RUNNING_SLOT_POLL).pipe(
						Schedule.upTo({ duration: Duration.seconds(timeoutSeconds) }),
					),
					while: limited,
				}),
			)

const utf8 = new TextEncoder()
const MAX_STATE_KEYS = 32
const MAX_STATE_BYTES = 64 * 1024
const MAX_STATE_KEY_LENGTH = 128
const DEFAULT_YES_NO_SURE_AT = 0.7
const INTERNAL_STATE_REV_KEY = "$checkfu:rev"
const INTERNAL_STATS_CURSOR_KEY = "$internal:stats"

const sha256Hex = async (text: string): Promise<string> => {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(text)))
	let out = ""
	for (const byte of digest) {
		out += byte.toString(16).padStart(2, "0")
	}
	return out
}

export const nodeVisitKey = (node: string, visit: number): string =>
	visit === 1 ? node : `${node}/${visit}`

const inlineWorkflowRunId = (hash: string): string => `wfbranch_${hash}`

const decodeIncomingEvent = Schema.decodeUnknownOption(IncomingAutomationEvent)

/** The inline paths that recorded steps joined. */
const branchesOf = (steps: ReadonlyArray<AutomationRunStep>): ReadonlyArray<string> =>
	steps.flatMap(({ branch_runs }) =>
		Object.values(branch_runs ?? {}).filter((id) => id.startsWith("wfbranch_")),
	)

const PublicRunStatusSchema = Schema.Union([
	Schema.Literal("queued"),
	Schema.Literal("running"),
	Schema.Literal("waiting"),
	Schema.Literal("started"),
	Schema.Literal("succeeded"),
	Schema.Literal("skipped"),
	Schema.Literal("failed"),
	Schema.Literal("cancelled"),
])

const TriggerTypeSchema = Schema.Union([
	Schema.Literal("manual"),
	Schema.Literal("schedule"),
	Schema.Literal("webhook"),
	Schema.Literal("poll"),
	Schema.Literal("mcp"),
	Schema.Literal("platform"),
	Schema.Literal("replay"),
])

const StoredRunRecoverySourceSchema = Schema.Struct({
	run_id: Schema.String,
	run: Schema.Finite,
	node: Schema.String,
	position: Schema.Finite,
	branch: Schema.optionalKey(
		Schema.Struct({
			branch_id: Schema.String,
			node: Schema.String,
			position: Schema.Finite,
		}),
	),
})

const StoredRunTriggerSchema = Schema.Struct({
	run: Schema.Finite,
	automation_name: Schema.optionalKey(Schema.String),
	automation_revision: Schema.optionalKey(Schema.Finite),
	trigger_type: Schema.optionalKey(TriggerTypeSchema),
	scheduled_at: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
	delivery: Schema.optionalKey(AutomationDelivery),
	trigger_payload: Schema.optionalKey(Schema.Json),
	session_id: Schema.optionalKey(Schema.String),
	agent_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
	agent_version: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
	environment_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
	text: Schema.optionalKey(Schema.NullOr(Schema.String)),
	session_inputs: Schema.optionalKey(Schema.String),
	rerun_of: Schema.optionalKey(Schema.Finite),
	parent_run_id: Schema.optionalKey(Schema.String),
	parent_wait_id: Schema.optionalKey(Schema.String),
	parent_fork_node: Schema.optionalKey(Schema.String),
	parent_branch_name: Schema.optionalKey(Schema.String),
	parent_join_kind: Schema.optionalKey(
		Schema.Union([
			Schema.Literal("child"),
			Schema.Literal("parallel"),
			Schema.Literal("each_child"),
		]),
	),
	is_inline_branch: Schema.optionalKey(Schema.Boolean),
	root_run_id: Schema.optionalKey(Schema.String),
	ancestors: Schema.optionalKey(Schema.Array(Schema.String)),
	start_node: Schema.optionalKey(Schema.String),
	recovery: Schema.optionalKey(StoredRunRecoverySourceSchema),
	platform_origin: Schema.optionalKey(PlatformAutomationOrigin),
})

const StoredRunOutcomeSchema = Schema.Struct({
	public_status: PublicRunStatusSchema,
	result: Schema.optionalKey(Schema.String),
	session_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
	agent: Schema.optionalKey(
		Schema.NullOr(Schema.Struct({ id: Schema.String, version: Schema.Finite })),
	),
	error: Schema.optionalKey(
		Schema.NullOr(Schema.Struct({ type: Schema.String, message: Schema.String })),
	),
	stored_outputs: Schema.optionalKey(Schema.Boolean),
})

const StoredGuardSnapshotSchema = Schema.Struct({
	answer: Schema.Union([
		Schema.Literal("run"),
		Schema.Literal("review"),
		Schema.Literal("refuse"),
		Schema.Literal("unsure"),
	]),
	probabilities: Schema.Record(Schema.String, Schema.Finite),
	input_tokens: Schema.optionalKey(NonNegativeInt),
})

export const StoredActiveWaitSchema = Schema.Struct({
	wait_id: Schema.String,
	node: Schema.String,
	kind: Schema.Union([
		Schema.Literal("delay"),
		Schema.Literal("approval"),
		Schema.Literal("signal"),
	]),
	visit: Schema.optionalKey(Schema.Finite),
	message: Schema.NullOr(Schema.String),
	deadline_at: Schema.Finite,
	token: Schema.optionalKey(Schema.String),
	started_at: Schema.optionalKey(Schema.Finite),
	guard: Schema.optionalKey(StoredGuardSnapshotSchema),
})

const StoredJudgmentFailureSchema = Schema.Struct({
	error_type: Schema.String,
	message: Schema.String,
	unrecoverable: Schema.Boolean,
})

const StoredPendingParallelBranchSchema = Schema.Struct({
	name: Schema.String,
	kind: Schema.Union([Schema.Literal("inline"), Schema.Literal("child"), Schema.Literal("reused")]),
	run_id: Schema.optionalKey(Schema.String),
	deadline_at: Schema.optionalKey(Schema.Finite),
	reused_output: Schema.optionalKey(Schema.Json),
	start_error: Schema.optionalKey(StoredJudgmentFailureSchema),
})

const StoredEachChildPriorItemSchema = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		output: Schema.Json,
	}),
	Schema.Struct({
		ok: Schema.Literal(false),
		error_type: Schema.String,
		message: Schema.String,
		unrecoverable: Schema.Boolean,
	}),
])

export const StoredPendingJoinSchema = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("child"),
		wait_id: Schema.String,
		node: Schema.String,
		visit: Schema.Finite,
		started_at: Schema.Finite,
		child_run_id: Schema.String,
		deadline_at: Schema.Finite,
	}),
	Schema.Struct({
		kind: Schema.Literal("parallel"),
		wait_id: Schema.String,
		fork_node_id: Schema.String,
		node: Schema.String,
		visit: Schema.Finite,
		started_at: Schema.Finite,
		timeout_round: Schema.Finite,
		branches: Schema.Array(StoredPendingParallelBranchSchema),
	}),
	Schema.Struct({
		kind: Schema.Literal("each_child"),
		wait_id: Schema.String,
		node: Schema.String,
		visit: Schema.Finite,
		started_at: Schema.Finite,
		item_index: Schema.Finite,
		child_run_id: Schema.String,
		deadline_at: Schema.Finite,
		prior_items: Schema.Array(StoredEachChildPriorItemSchema),
	}),
])

const ChildRunOutcomeSchema = Schema.Struct({
	status: Schema.Union([
		Schema.Literal("started"),
		Schema.Literal("skipped"),
		Schema.Literal("succeeded"),
		Schema.Literal("failed"),
		Schema.Literal("cancelled"),
	]),
	result: Schema.optionalKey(Schema.String),
	error: Schema.optionalKey(Schema.String),
	error_type: Schema.optionalKey(Schema.String),
	unrecoverable: Schema.optionalKey(Schema.Boolean),
})

const AutomationSessionPositionSchema = Schema.Struct({
	after: Schema.NullOr(Schema.String),
	pending: Schema.Array(Schema.String),
})

export const StoredRunPositionSchema = Schema.Struct({
	public_status: Schema.optionalKey(PublicRunStatusSchema),
	execution_deadline: Schema.optionalKey(Schema.Finite),
	active_wait: Schema.optionalKey(Schema.NullOr(StoredActiveWaitSchema)),
	pending_join: Schema.optionalKey(Schema.NullOr(StoredPendingJoinSchema)),
	branch_ids: Schema.optionalKey(Schema.Array(Schema.String)),
	active_session: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				session_id: Schema.String,
				turn: Schema.Finite,
				node: Schema.optionalKey(Schema.String),
				visit: Schema.optionalKey(Schema.Finite),
				agent: Schema.optionalKey(Schema.Struct({ id: Schema.String, version: Schema.Finite })),
				since: Schema.optionalKey(Schema.Finite),
			}),
		),
	),
	active_batch: Schema.optionalKey(
		Schema.NullOr(Schema.Struct({ node: Schema.String, visit: Schema.Finite })),
	),
	session_cursors: Schema.optionalKey(
		Schema.Record(Schema.String, AutomationSessionPositionSchema),
	),
	in_flight: Schema.optionalKey(
		Schema.Struct({
			node: Schema.String,
			visit: Schema.Finite,
			since: Schema.optionalKey(Schema.Finite),
		}),
	),
})

const StoredRunProgressSchema = Schema.Struct({
	steps: Schema.optionalKey(Schema.Array(AutomationRunStep)),
	branch_steps: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(AutomationRunStep))),
	inherited_steps: Schema.optionalKey(Schema.Array(AutomationRunStep)),
})

const StoredRunRecoveryMetaSchema = Schema.Struct({
	recovery_run_id: Schema.optionalKey(Schema.String),
	recovery_run: Schema.optionalKey(Schema.Finite),
	source_run_id: Schema.optionalKey(Schema.String),
})

const AutomationInternalStatsSchema = Schema.Struct({
	last_run_at: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
	started_count: Schema.optionalKey(Schema.Finite),
	skipped_count: Schema.optionalKey(Schema.Finite),
	delivery_erasure_revision: Schema.optionalKey(Schema.Finite),
	workflow_usage: Schema.optionalKey(AutomationWorkflowUsage),
})

const StoredScheduleSchema = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("cron"),
		expression: Schema.String,
		timezone: Schema.String,
	}),
	Schema.Struct({
		type: Schema.Literal("once"),
		at: Schema.Finite,
	}),
])

const LightweightNodeSchema = Schema.Struct({
	type: Schema.String,
	result: Schema.optionalKey(Schema.String),
	key: Schema.optionalKey(Schema.String),
	value: Schema.optionalKey(Schema.Json),
	for: Schema.optionalKey(Schema.Finite),
	then: Schema.optionalKey(
		Schema.Struct({
			out: Schema.optionalKey(Schema.NullOr(Schema.String)),
		}),
	),
	branches: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
})
type LightweightNode = typeof LightweightNodeSchema.Type

const LightweightGraphSchema = Schema.Struct({
	start: Schema.String,
	nodes: Schema.Record(Schema.String, LightweightNodeSchema),
})
type LightweightGraph = typeof LightweightGraphSchema.Type

const ResolveWaitPayloadSchema = Schema.Struct({
	resolution: Schema.optionalKey(Schema.String),
	token: Schema.optionalKey(Schema.String),
})

const decodeAutomationStatsJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(AutomationInternalStatsSchema),
)
const decodeRunTriggerJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(StoredRunTriggerSchema),
)
const decodeRunOutcomeJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(StoredRunOutcomeSchema),
)
const decodeRunPositionJson = decodeStoredOrThrow(
	Schema.fromJsonString(StoredRunPositionSchema),
	"position_json",
)
const decodeRunProgressJson = decodeStoredOrThrow(
	Schema.fromJsonString(StoredRunProgressSchema),
	"progress_json",
)
const decodeRunRecoveryJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(StoredRunRecoveryMetaSchema),
)
const decodeStoredScheduleJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(StoredScheduleSchema),
)
const decodeJsonValue = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))
const decodeSessionPositionJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(AutomationSessionPositionSchema),
)
const decodeLightweightGraphJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(LightweightGraphSchema),
)
const decodeResolveWaitPayload = Schema.decodeUnknownOption(ResolveWaitPayloadSchema)
const decodeChildRunOutcomeJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(ChildRunOutcomeSchema),
)

export type PublicRunStatus =
	| "queued"
	| "running"
	| "waiting"
	| "started"
	| "succeeded"
	| "skipped"
	| "failed"
	| "cancelled"

export type DomainTriggerType = "schedule" | "manual" | "platform" | "poll"

export const toDomainTrigger = (
	triggerType: StartAutomationRunInput["trigger_type"] | string,
): DomainTriggerType => {
	if (triggerType === "schedule" || triggerType === "platform" || triggerType === "poll") {
		return triggerType
	}
	return "manual"
}

export interface StoredRunRecoverySource {
	readonly run_id: string
	readonly run: number
	readonly node: string
	readonly position: number
	readonly branch?: {
		readonly branch_id: string
		readonly node: string
		readonly position: number
	}
}

const runDefaults = (
	current: AutomationDetailsRecord,
	trigger: StoredRunTrigger | null,
): AutomationDetailsRecord =>
	trigger?.agent_id
		? { ...current, agent_id: trigger.agent_id, agent_version: trigger.agent_version ?? 0 }
		: current

export interface StoredRunTrigger {
	readonly run: number
	readonly automation_name: string
	readonly automation_revision: number
	readonly trigger_type: StartAutomationRunInput["trigger_type"]
	readonly scheduled_at: number | null
	readonly delivery?: AutomationDelivery
	readonly trigger_payload?: unknown
	readonly session_id: string
	readonly agent_id: string | null
	readonly agent_version: number | null
	readonly environment_id: string | null
	readonly text: string | null
	readonly session_inputs?: string
	readonly rerun_of?: number
	readonly parent_run_id?: string
	readonly parent_wait_id?: string
	readonly parent_fork_node?: string
	readonly parent_branch_name?: string
	readonly parent_join_kind?: "child" | "parallel" | "each_child"
	readonly is_inline_branch?: boolean
	readonly root_run_id?: string
	readonly ancestors?: ReadonlyArray<string>
	readonly start_node?: string
	readonly recovery?: StoredRunRecoverySource
	readonly platform_origin?: PlatformAutomationOrigin
}

export interface StoredRunOutcome {
	readonly public_status: PublicRunStatus
	readonly result?: string
	readonly session_id?: string | null
	readonly agent?: { readonly id: string; readonly version: number } | null
	readonly error?: { readonly type: string; readonly message: string } | null
	readonly stored_outputs?: boolean
}

export type StoredActiveWait = typeof StoredActiveWaitSchema.Type
export type StoredPendingJoin = typeof StoredPendingJoinSchema.Type
export type StoredPendingParallelBranch = typeof StoredPendingParallelBranchSchema.Type
export type StoredEachChildPriorItem = typeof StoredEachChildPriorItemSchema.Type

export interface StoredRunPosition {
	readonly public_status?: PublicRunStatus
	readonly execution_deadline?: number
	readonly active_wait?: StoredActiveWait | null
	readonly pending_join?: StoredPendingJoin | null
	readonly branch_ids?: ReadonlyArray<string>
	/**
	 * The session an agent step waits on, and its turn. Its node, visit and agent let a drive that
	 * takes the run over read the same turn instead of starting another.
	 */
	readonly active_session?: {
		readonly session_id: string
		readonly turn: number
		readonly node?: string
		readonly visit?: number
		readonly agent?: { readonly id: string; readonly version: number }
		/** When the turn was sent, which its step's timeout counts from. */
		readonly since?: number
	} | null
	/** The batch step whose items' Sessions run; any drive takes it up from its kept items. */
	readonly active_batch?: { readonly node: string; readonly visit: number } | null
	readonly session_cursors?: Readonly<Record<string, AutomationSessionPosition>>
	/**
	 * The node whose action was last sent; a run re-driven after a Worker crash resumes here.
	 * `since` is when the node was first marked, which is when its step began.
	 */
	readonly in_flight?: { readonly node: string; readonly visit: number; readonly since?: number }
}

export interface StoredRunProgress {
	readonly steps: ReadonlyArray<AutomationRunStep>
	readonly branch_steps?: Readonly<Record<string, ReadonlyArray<AutomationRunStep>>>
	readonly inherited_steps?: ReadonlyArray<AutomationRunStep>
}

export interface StoredRunRecoveryMeta {
	readonly recovery_run_id?: string
	readonly recovery_run?: number
	readonly source_run_id?: string
}

export interface AutomationInternalStats {
	readonly last_run_at: number | null
	readonly started_count: number
	readonly skipped_count: number
	readonly delivery_erasure_revision: number
	readonly workflow_usage?: AutomationWorkflowUsage
	/** The last poll, kept apart from these counters and written only by the poll alarm. */
	readonly last_poll?: PollState
}

export const readAutomationStats = (stub: AutomationStub): Effect.Effect<AutomationInternalStats> =>
	Effect.map(
		Effect.all([
			stub.getPollingCursor(INTERNAL_STATS_CURSOR_KEY),
			stub.getPollingCursor(POLL_STATE_KEY),
		]),
		([raw, rawPoll]) => {
			const parsed =
				raw === null || raw === ""
					? undefined
					: Option.getOrUndefined(decodeAutomationStatsJson(raw))
			const lastPoll =
				rawPoll === null ? undefined : Option.getOrUndefined(decodePollState(rawPoll))
			return {
				last_run_at: parsed?.last_run_at ?? null,
				started_count: parsed?.started_count ?? 0,
				skipped_count: parsed?.skipped_count ?? 0,
				delivery_erasure_revision: parsed?.delivery_erasure_revision ?? 0,
				...(parsed?.workflow_usage === undefined ? {} : { workflow_usage: parsed.workflow_usage }),
				...(lastPoll === undefined ? {} : { last_poll: lastPoll }),
			}
		},
	)

export const patchAutomationStats = (
	stub: AutomationStub,
	update: (current: AutomationInternalStats) => AutomationInternalStats,
): Effect.Effect<AutomationInternalStats> =>
	Effect.gen(function* () {
		const current = yield* readAutomationStats(stub)
		const next = update(current)
		const { last_poll: _lastPoll, ...counters } = next
		yield* stub.setPollingCursor(INTERNAL_STATS_CURSOR_KEY, JSON.stringify(counters))
		return next
	})

export const parseRunTrigger = (raw: string): StoredRunTrigger | null => {
	if (raw === "") {
		return null
	}
	const parsed = Option.getOrUndefined(decodeRunTriggerJson(raw))
	if (parsed === undefined) {
		return null
	}
	return {
		run: parsed.run,
		automation_name: parsed.automation_name ?? "",
		automation_revision: parsed.automation_revision ?? 1,
		trigger_type: parsed.trigger_type ?? "manual",
		scheduled_at: parsed.scheduled_at ?? null,
		...(parsed.delivery === undefined ? {} : { delivery: parsed.delivery }),
		...(parsed.trigger_payload === undefined ? {} : { trigger_payload: parsed.trigger_payload }),
		session_id: parsed.session_id ?? "",
		agent_id: parsed.agent_id ?? null,
		agent_version: parsed.agent_version ?? null,
		environment_id: parsed.environment_id ?? null,
		text: parsed.text ?? null,
		...(parsed.session_inputs === undefined ? {} : { session_inputs: parsed.session_inputs }),
		...(parsed.rerun_of === undefined ? {} : { rerun_of: parsed.rerun_of }),
		...(parsed.parent_run_id === undefined ? {} : { parent_run_id: parsed.parent_run_id }),
		...(parsed.parent_wait_id === undefined ? {} : { parent_wait_id: parsed.parent_wait_id }),
		...(parsed.parent_fork_node === undefined ? {} : { parent_fork_node: parsed.parent_fork_node }),
		...(parsed.parent_branch_name === undefined
			? {}
			: { parent_branch_name: parsed.parent_branch_name }),
		...(parsed.parent_join_kind === undefined ? {} : { parent_join_kind: parsed.parent_join_kind }),
		...(parsed.is_inline_branch === undefined ? {} : { is_inline_branch: parsed.is_inline_branch }),
		...(parsed.root_run_id === undefined ? {} : { root_run_id: parsed.root_run_id }),
		...(parsed.ancestors === undefined ? {} : { ancestors: parsed.ancestors }),
		...(parsed.start_node === undefined ? {} : { start_node: parsed.start_node }),
		...(parsed.recovery === undefined ? {} : { recovery: parsed.recovery }),
		...(parsed.platform_origin === undefined ? {} : { platform_origin: parsed.platform_origin }),
	}
}

export const parseRunOutcome = (raw: string): StoredRunOutcome | null => {
	if (raw === "") {
		return null
	}
	return Option.getOrNull(decodeRunOutcomeJson(raw))
}

const MODEL_BUDGET_REACHED = {
	error_type: "budget_reached",
	message: "A budget that applies to the run is spent, so the model call was refused.",
}
const MODEL_BUDGETS_UNREADABLE = {
	error_type: "budget_unavailable",
	message: "The workspace's budgets could not be read, so the model call was refused.",
}
const MODEL_PRICE_UNKNOWN = {
	error_type: "budget_unavailable",
	message:
		"An earlier model call of this run has no known price, so under a budget the model call was refused.",
}

export const parseRunPosition = (raw: string): StoredRunPosition => {
	if (raw === "") {
		return {}
	}
	return decodeRunPositionJson(raw)
}

/** An answered wait stays in the position until its step is saved, so a crashed run can resume it. */
export const openWaitOf = (
	meta: Pick<AutomationRunMeta, "status">,
	position: StoredRunPosition,
): StoredActiveWait | null => (meta.status === "waiting" ? (position.active_wait ?? null) : null)

export const parseRunProgress = (raw: string): StoredRunProgress => {
	if (raw === "") {
		return { steps: [] }
	}
	const parsed = decodeRunProgressJson(raw)
	return {
		steps: parsed.steps ?? [],
		...(parsed.branch_steps === undefined ? {} : { branch_steps: parsed.branch_steps }),
		...(parsed.inherited_steps === undefined ? {} : { inherited_steps: parsed.inherited_steps }),
	}
}

export const parseRunRecovery = (raw: string | null): StoredRunRecoveryMeta => {
	if (raw === null || raw === "") {
		return {}
	}
	return Option.getOrElse(decodeRunRecoveryJson(raw), () => ({}))
}

export const parseAutomationScheduleJson = (
	raw: string | null,
):
	| { readonly type: "cron"; readonly expression: string; readonly timezone: string }
	| { readonly type: "once"; readonly at: number }
	| null => {
	if (raw === null || raw === "") {
		return null
	}
	return Option.getOrNull(decodeStoredScheduleJson(raw))
}

export const encodeAutomationScheduleJson = (
	schedule:
		| { readonly type: "cron"; readonly expression: string; readonly timezone: string }
		| { readonly type: "once"; readonly at: number }
		| AutomationSchedule
		| null,
): string | null => (schedule === null ? null : JSON.stringify(schedule))

export const fitsAutomationStateValues = (values: Schema.JsonObject): boolean => {
	const text = JSON.stringify(values)
	if (utf8.encode(text).byteLength > MAX_STATE_BYTES) {
		return false
	}
	const keys = Object.keys(values)
	return (
		keys.length <= MAX_STATE_KEYS &&
		keys.every(
			(key) => key.length > 0 && key.length <= MAX_STATE_KEY_LENGTH && !key.startsWith("$checkfu:"),
		)
	)
}

export const readAutomationUserState = (
	stub: AutomationStub,
): Effect.Effect<{ readonly revision: number; readonly values: Schema.JsonObject }> =>
	Effect.map(stub.getStateValues(), (rawMap) => {
		let revision = 0
		const values: Record<string, Schema.Json> = {}
		for (const [key, rawVal] of Object.entries(rawMap)) {
			if (key === INTERNAL_STATE_REV_KEY) {
				const parsedRev = Number(rawVal)
				if (Number.isSafeInteger(parsedRev) && parsedRev >= 0) {
					revision = parsedRev
				}
				continue
			}
			if (key.startsWith("$checkfu:")) {
				continue
			}
			values[key] = Option.getOrElse(decodeJsonValue(rawVal), () => rawVal)
		}
		return { revision, values }
	})

export const commitAutomationUserState = (
	stub: AutomationStub,
	expectedRevision: number,
	nextValues: Schema.JsonObject,
): Effect.Effect<
	| { readonly ok: true; readonly revision: number }
	| { readonly ok: false; readonly reason: "conflict" | "over_budget" }
> =>
	Effect.gen(function* () {
		if (!fitsAutomationStateValues(nextValues)) {
			return { ok: false as const, reason: "over_budget" as const }
		}
		const current = yield* readAutomationUserState(stub)
		if (current.revision !== expectedRevision) {
			return { ok: false as const, reason: "conflict" as const }
		}
		const nextRevision = current.revision + 1
		const hadDeletes = Object.keys(current.values).some((key) => !Object.hasOwn(nextValues, key))
		if (hadDeletes) {
			yield* stub.resetStateValues()
		}
		for (const [key, value] of Object.entries(nextValues)) {
			yield* stub.setStateValue(key, JSON.stringify(value))
		}
		yield* stub.setStateValue(INTERNAL_STATE_REV_KEY, String(nextRevision))
		return { ok: true as const, revision: nextRevision }
	})

export const resetAutomationUserState = (stub: AutomationStub): Effect.Effect<number> =>
	Effect.gen(function* () {
		const current = yield* readAutomationUserState(stub)
		const nextRevision = current.revision + 1
		yield* stub.resetStateValues()
		yield* stub.setStateValue(INTERNAL_STATE_REV_KEY, String(nextRevision))
		return nextRevision
	})

export const makeDeploymentRunListingRow = (input: {
	readonly id: string
	readonly workspace_id: string
	readonly created_at: number
	readonly automation_id: string
	readonly trigger: DomainTriggerType
	readonly run_status: PublicRunStatus
	readonly has_error: boolean
}): TenantListingUpsertRow => ({
	kind: "deployment_run",
	id: input.id,
	workspace_id: input.workspace_id,
	created_at: input.created_at,
	agent_id: null,
	status: LISTED,
	resource_created_at: input.created_at,
	resource_name_search: null,
	resource_name_version: null,
	session_agent_version: null,
	session_title_search: null,
	file_name_search: null,
	file_session_id: null,
	deployment_id: input.automation_id,
	run_trigger: input.trigger,
	run_has_error: input.has_error ? 1 : 0,
	run_status: input.run_status,
	session_status: null,
	session_status_seq: null,
	session_requires_action: null,
})

type WaitResolution = "approved" | "declined" | "elapsed" | "received" | "timed_out" | "cancelled"

const WAIT_RESOLUTIONS = new Set<string>([
	"approved",
	"declined",
	"elapsed",
	"received",
	"timed_out",
	"cancelled",
])

const isWaitResolution = (value: unknown): value is WaitResolution =>
	typeof value === "string" && WAIT_RESOLUTIONS.has(value)

interface ChildRunOutcome {
	readonly status: "started" | "skipped" | "succeeded" | "failed" | "cancelled"
	readonly result?: string
	readonly error?: string
	readonly error_type?: string
	readonly unrecoverable?: boolean
}

const childOutcomeToResult = (
	childRunId: string,
	outcome: ChildRunOutcome,
	timedOut: boolean,
): Result.Result<
	Schema.Json,
	{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
> => {
	if (timedOut) {
		return Result.fail({
			error_type: "workflow_child_timeout",
			message: `Child run ${childRunId} did not finish before the deadline.`,
			unrecoverable: false,
		})
	}
	if (outcome.status === "failed" || outcome.status === "cancelled") {
		return Result.fail({
			error_type: outcome.error_type ?? "workflow_child_failed",
			message:
				outcome.error_type !== undefined && outcome.error !== undefined
					? outcome.error
					: `Child run ${childRunId} ${outcome.status}${outcome.error === undefined ? "." : ` (${outcome.error}).`}`,
			unrecoverable: outcome.unrecoverable ?? false,
		})
	}
	return Result.succeed({
		run_id: childRunId,
		status: outcome.status,
		...(outcome.result === undefined ? {} : { result: outcome.result }),
	})
}

const inlineOutcomeToResult = (
	outcome: ChildRunOutcome,
): Result.Result<
	Schema.Json,
	{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
> => {
	if (outcome.status === "failed") {
		return Result.fail({
			error_type: outcome.error_type ?? "workflow_branch_failed",
			message: outcome.error ?? "The inline branch failed.",
			unrecoverable: outcome.unrecoverable ?? false,
		})
	}
	if (outcome.status === "cancelled") {
		return Result.fail({
			error_type: "workflow_branch_incomplete",
			message: "The branch did not finish.",
			unrecoverable: false,
		})
	}
	return Result.succeed(
		outcome.status === "succeeded"
			? { status: "succeeded", result: outcome.result ?? null }
			: { status: outcome.status },
	)
}

const criteriaQuestions = (
	criteria: AutomationCriteria,
): Readonly<Record<string, AutomationQuestion>> =>
	Object.fromEntries(criteria.checks.map(({ name, ask }) => [name, { type: "yes_no", ask }]))

type CriteriaAttemptRecord = NonNullable<AutomationRunStep["criteria"]>[number]

const evaluateCriteriaAttempt = (
	criteria: AutomationCriteria,
	attempt: number,
	answer: {
		readonly probabilities: Readonly<Record<string, ReadonlyArray<number>>>
		readonly input_tokens?: number
		readonly artifact?: CriteriaAttemptRecord["artifact"]
	},
) => {
	const sure = criteria.sure_at ?? DEFAULT_YES_NO_SURE_AT
	const checks: Array<readonly [string, CriteriaAttemptRecord["checks"][string]]> = []
	const revise: Array<string> = []
	for (const check of criteria.checks) {
		const probability = answer.probabilities[check.name]?.[0]
		if (
			probability === undefined ||
			!Number.isFinite(probability) ||
			probability < 0 ||
			probability > 1
		) {
			return null
		}
		const verdict = probability >= sure ? "yes" : probability <= 1 - sure ? "no" : "unsure"
		checks.push([check.name, { answer: verdict, probability }])
		if (verdict === "no" || (verdict === "unsure" && criteria.on_unsure !== "accept")) {
			revise.push(`- ${check.name}: ${check.ask.slice(0, 512)}`)
		}
	}
	const trace: CriteriaAttemptRecord = {
		attempt,
		checks: Object.fromEntries(checks),
		...(answer.input_tokens === undefined ? {} : { input_tokens: answer.input_tokens }),
		...(answer.artifact === undefined ? {} : { artifact: answer.artifact }),
	}
	return { trace, revise }
}

const isRetryableRpcFailure = Schema.is(
	Schema.TaggedStruct("RpcCallError", {
		cause: Schema.Struct({ retryable: Schema.Literal(true) }),
	}),
)

const criteriaArtifactContent = Schema.is(
	Schema.Struct({ content: Schema.String, version: PositiveInt }),
)

const AgentTextPayload = Schema.fromJsonString(
	Schema.Struct({
		content: Schema.Array(Schema.Struct({ text: Schema.String })),
	}),
)
const decodeAgentTextPayload = Schema.decodeUnknownOption(AgentTextPayload)

const StatusIdlePayload = Schema.fromJsonString(
	Schema.Struct({
		stop_reason: Schema.optionalKey(Schema.Struct({ type: Schema.String })),
		interrupted_by_user: Schema.optionalKey(Schema.Boolean),
	}),
)
const decodeStatusIdlePayload = Schema.decodeUnknownOption(StatusIdlePayload)

const SessionErrorPayload = Schema.fromJsonString(
	Schema.Struct({
		error: Schema.optionalKey(Schema.Struct({ type: Schema.String, message: Schema.String })),
	}),
)
const decodeSessionErrorPayload = Schema.decodeUnknownOption(SessionErrorPayload)

const runDeliveryFromInput = (input: StartAutomationRunInput): AutomationDelivery | undefined => {
	if (input.delivery !== undefined) {
		return input.delivery
	}
	if (input.trigger_payload === undefined) {
		return undefined
	}
	const body =
		typeof input.trigger_payload === "string"
			? input.trigger_payload
			: JSON.stringify(input.trigger_payload)
	const source =
		input.trigger_type === "webhook"
			? "webhook"
			: input.trigger_type === "mcp"
				? "mcp"
				: input.trigger_type === "poll"
					? "poll"
					: input.trigger_type === "platform"
						? "platform"
						: "manual"
	return { source, body }
}

// How soon a run whose agent step's turn still runs asks after it again: soon at first, then
// less often as the turn runs on, so a long turn rings its run's alarm a few times a minute.
const agentTurnRingMs = (runningMs: number) => Math.min(15_000, 2000 + Math.floor(runningMs / 2))

const sourceUnavailable = new Error("Platform source unavailable")
const unavailableSource = () => Effect.die(sourceUnavailable)

export const makeAutomationRunExecutor = Effect.gen(function* () {
	const remoteAutomations = yield* AutomationClient
	// A drive inside a run's own object calls the object directly, never through its stub.
	const automations: AutomationClientService = {
		forAutomation: (automationId) => remoteAutomations.forAutomation(automationId),
		forRun: (runId) => {
			const remote = remoteAutomations.forRun(runId)
			return new Proxy(remote, {
				get:
					(target, key: keyof typeof remote) =>
					(...args: ReadonlyArray<never>) =>
						Effect.gen(function* () {
							const local = yield* LocalAutomationRun
							const run = local?.runId === runId ? local.run : target
							const method: (...a: ReadonlyArray<never>) => Effect.Effect<unknown> = run[key]
							return yield* method(...args)
						}),
			})
		},
	}
	const makePoll = yield* makeAutomationPoll
	const tenants = yield* TenantClient
	const sessions = yield* SessionClient
	const sessionRunner = yield* SessionRunner
	const scope = yield* Effect.scope

	const runtimeOpt = yield* Effect.serviceOption(RuntimeContext)
	const randomOpt = yield* Effect.serviceOption(SecureRandom.SecureRandom)
	const withRuntime = <A, E>(effect: Effect.Effect<A, E, RuntimeContext>): Effect.Effect<A, E> =>
		Option.match(runtimeOpt, {
			onNone: () => effect.pipe(Effect.provide(RuntimeContext.phantom)),
			onSome: (ctx) => effect.pipe(Effect.provideService(RuntimeContext, ctx)),
		})
	const nextUuid = (): Effect.Effect<string> =>
		Option.match(randomOpt, {
			onNone: () =>
				Effect.flatMap(SecureRandom.SecureRandom, (random) => random.uuidV4()).pipe(
					Effect.provide(SecureRandom.layerWebCrypto),
				),
			onSome: (random) => random.uuidV4(),
		})

	const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
	// Webhook endpoints hear about the automations and runs they subscribe to; a failed
	// publication never changes the run.
	const publishWebhook = (event: {
		readonly event_id: string
		readonly event_type: WebhookPublicationEventType
		readonly resource_type: "automation" | "automation_run"
		readonly resource_id: string
		readonly workspace_id: WorkspaceId
		readonly automation_id: string
	}) =>
		webhookEvents === undefined
			? Effect.void
			: Effect.flatMap(Clock.currentTimeMillis, (occurred_at) =>
					// A delivery ID cannot contain a dot, and node IDs may.
					webhookEvents.publish({
						...event,
						event_id: event.event_id.replaceAll(".", "_"),
						occurred_at,
					}),
				)
	const publishWebhookEvent = (event: Parameters<typeof publishWebhook>[0]) =>
		publishWebhook(event).pipe(
			Effect.catchCause((cause) => Effect.logWarning("Webhook event not published", cause)),
		)
	const judgmentOpt = yield* Effect.serviceOption(Judgment)
	const modelOpt = yield* Effect.serviceOption(WorkflowModel)
	const httpOpt = yield* Effect.serviceOption(WorkflowHttp)
	const codeOpt = yield* Effect.serviceOption(WorkflowCode)
	const toolOpt = yield* Effect.serviceOption(WorkflowTool)
	const resourcesOpt = yield* Effect.serviceOption(WorkflowResources)
	const outputsOpt = yield* Effect.serviceOption(WorkflowOutputs)
	const sessionInputsOpt = yield* Effect.serviceOption(SessionInputs)
	const consolidateNotes = yield* makeWorkflowConsolidation

	const activeRunFibers = new Map<string, Fiber.Fiber<void, never>>()

	const readChildRunOutcome = (runId: string): Effect.Effect<ChildRunOutcome> =>
		Effect.gen(function* () {
			const meta = yield* automations.forRun(runId).getRun()
			if (meta === null) {
				return { status: "failed" as const, error: `Child run ${runId} not found.` }
			}
			const parsed = parseRunOutcome(meta.outputsJson)
			const errorMessage = parsed?.error?.message ?? meta.error ?? undefined
			return {
				status:
					parsed?.public_status === "started" ||
					parsed?.public_status === "skipped" ||
					parsed?.public_status === "succeeded" ||
					parsed?.public_status === "failed" ||
					parsed?.public_status === "cancelled"
						? parsed.public_status
						: meta.status === "completed"
							? "succeeded"
							: meta.status === "cancelled"
								? "cancelled"
								: "failed",
				...(parsed?.result === undefined ? {} : { result: parsed.result }),
				...(errorMessage === undefined ? {} : { error: errorMessage }),
				...(runId.startsWith("wfbranch_") && parsed?.error?.type !== undefined
					? { error_type: parsed.error.type }
					: {}),
			}
		})

	// Every step recorded by the inline paths a run joined, including paths nested inside them.
	const readInlineBranchSteps = (
		steps: ReadonlyArray<AutomationRunStep>,
		embedded: ReadonlyMap<string, ReadonlyArray<AutomationRunStep>>,
	): Effect.Effect<ReadonlyArray<AutomationRunStep>> =>
		Effect.gen(function* () {
			const known = new Map(embedded)
			const pending = new Set(branchesOf(steps))
			const found: Array<AutomationRunStep> = []
			for (const id of pending) {
				let branchSteps = known.get(id)
				if (branchSteps === undefined) {
					const progress = parseRunProgress(
						(yield* automations.forRun(id).getDetails()).progress_json,
					)
					branchSteps = progress.steps
					for (const [nested, nestedSteps] of Object.entries(progress.branch_steps ?? {})) {
						if (!known.has(nested)) {
							known.set(nested, nestedSteps)
						}
					}
				}
				found.push(...branchSteps)
				for (const nested of branchesOf(branchSteps)) {
					pending.add(nested)
				}
			}
			return found
		})

	const notifyParentOfSettlement = (
		runId: string,
		trigger: StoredRunTrigger,
		outcome: ChildRunOutcome,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			if (trigger.parent_run_id === undefined || trigger.parent_wait_id === undefined) {
				return
			}
			const parentRunId = trigger.parent_run_id
			const parentStub = automations.forRun(parentRunId)
			const joinKind = trigger.parent_join_kind ?? "child"
			if (joinKind === "parallel") {
				const forkNodeId = trigger.parent_fork_node ?? trigger.parent_wait_id
				const failed = outcome.status === "failed" || outcome.status === "cancelled"
				const settled = yield* parentStub.settleForkBranch(
					runId,
					failed ? "failed" : "completed",
					JSON.stringify(outcome),
				)
				if (!settled.allSettled) {
					return
				}
				const parentDetails = yield* parentStub.getDetails()
				const parentPos = parseRunPosition(parentDetails.position_json)
				const activeWaitId =
					parentPos.pending_join?.kind === "parallel" &&
					parentPos.pending_join.fork_node_id === forkNodeId
						? parentPos.pending_join.wait_id
						: trigger.parent_wait_id
				const won = yield* parentStub.resolveWait(
					activeWaitId,
					JSON.stringify({ resolution: "settled" }),
				)
				if (won) {
					yield* resumeAfterWaitInternal({
						runId: parentRunId,
						waitId: activeWaitId,
						resolution: "settled",
						timedOut: false,
					})
				}
				return
			}
			const won = yield* parentStub.resolveWait(
				trigger.parent_wait_id,
				JSON.stringify({ resolution: "settled" }),
			)
			if (won) {
				yield* resumeAfterWaitInternal({
					runId: parentRunId,
					waitId: trigger.parent_wait_id,
					resolution: "settled",
					timedOut: false,
				})
			}
		})

	const recordRunListing = (
		workspaceId: string,
		runId: string,
		automationId: string,
		createdAt: number,
		triggerType: StartAutomationRunInput["trigger_type"],
		runStatus: PublicRunStatus,
		hasError: boolean,
	) =>
		tenants.forTenant(workspaceId).recordListingRows(
			[
				makeDeploymentRunListingRow({
					id: runId,
					workspace_id: workspaceId,
					created_at: createdAt,
					automation_id: automationId,
					trigger: toDomainTrigger(triggerType),
					run_status: runStatus,
					has_error: hasError,
				}),
			],
			[],
		)
	const syncRunListing = (...row: Parameters<typeof recordRunListing>) =>
		recordRunListing(...row).pipe(Effect.ignore)

	const makeOutputStorage = (
		workspaceId: WorkspaceId,
		automationId: AutomationId,
		rootRunId: string,
		namespace?: string,
	) => {
		const outputs = Option.getOrUndefined(outputsOpt)
		if (outputs === undefined) {
			return undefined
		}
		const owner = { workspace_id: workspaceId, automation_id: automationId, run_id: rootRunId }
		const scoped = (step: string) => (namespace === undefined ? step : `${namespace}/${step}`)
		type CompactOutput =
			| { readonly output: Schema.Json }
			| { readonly stored_output: NonNullable<AutomationRunStep["stored_output"]> }
		return {
			compact: (
				step: string,
				output: Schema.Json,
			): Effect.Effect<CompactOutput, WorkflowOutputRefused> =>
				utf8.encode(JSON.stringify(output)).byteLength <= MAX_AUTOMATION_INLINE_OUTPUT_BYTES
					? Effect.succeed<CompactOutput>({ output })
					: withRuntime(outputs.put({ ...owner, step: scoped(step), output })).pipe(
							Effect.map((stored_output): CompactOutput => ({ stored_output })),
						),
			restore: (
				value: CompactOutput,
			): Effect.Effect<
				{
					readonly output: Schema.Json
					readonly stored_output?: NonNullable<AutomationRunStep["stored_output"]>
				},
				WorkflowOutputRefused
			> => {
				if ("output" in value) {
					return Effect.succeed(value)
				}
				return withRuntime(outputs.get({ ...owner, reference: value.stored_output })).pipe(
					Effect.flatMap(({ stored }) =>
						stored === null
							? Effect.fail(
									WorkflowOutputRefused.make({
										error_type: "workflow_output_unavailable",
										message: "The stored workflow output is unavailable.",
										unrecoverable: false,
									}),
								)
							: Effect.succeed({ ...stored, stored_output: value.stored_output }),
					),
				)
			},
		}
	}

	const openAgentSession = Effect.fnUntraced(function* (params: {
		readonly workspaceId: WorkspaceId
		readonly automationId: AutomationId
		readonly runId: string
		readonly rootRunId: string
		readonly branchId?: string
		readonly automationName: string
		readonly config: AutomationConfigRecord
		readonly details: AutomationDetailsRecord
		readonly trigger: StoredRunTrigger
		readonly nodeId: string
		readonly node: Extract<AutomationNode, { readonly type: "agent" }> | undefined
		readonly steps: ReadonlyArray<AutomationRunStep>
		readonly candidateSessionId: SessionId
		/** A batch item's message, already rendered: its Session is its own, whatever the automation reuses. */
		readonly itemPrompt?: string
		/** The model spend limit each batch item's Session starts with, in place of the Agent's default. */
		readonly itemSpendLimit?: number
	}): Effect.fn.Return<
		| {
				readonly opened: true
				readonly session_id: SessionId
				readonly turn: number
				readonly agent: { readonly id: string; readonly version: number }
		  }
		| {
				readonly opened: false
				readonly error_type: string
				readonly message: string
				readonly unrecoverable: boolean
		  }
	> {
		if (yield* tenants.workspacePaused(params.workspaceId)) {
			return {
				opened: false as const,
				error_type: ERROR_CODES.workspacePaused,
				message: "The workspace is paused and is not starting new work.",
				unrecoverable: false,
			}
		}
		const agentId = params.node?.agent?.id ?? (params.details.agent_id || null)
		const agentVersion =
			params.node?.agent?.version ??
			(params.details.agent_version > 0 ? params.details.agent_version : null)
		if (agentId === null || agentVersion === null) {
			return {
				opened: false as const,
				error_type: AGENT_UNAVAILABLE,
				message: AGENT_UNAVAILABLE_MESSAGE,
				unrecoverable: false,
			}
		}
		const environmentId = params.node?.environment_id ?? (params.details.environment_id || null)
		if (environmentId === null) {
			return {
				opened: false as const,
				error_type: ENVIRONMENT_UNAVAILABLE,
				message: ENVIRONMENT_UNAVAILABLE_MESSAGE,
				unrecoverable: false,
			}
		}
		const promptText = params.itemPrompt ?? params.node?.prompt ?? (params.details.text || null)
		if (promptText === null) {
			return {
				opened: false as const,
				error_type: "graph_unusable",
				message: "The agent node has no prompt.",
				unrecoverable: false,
			}
		}
		const context = () =>
			triggerContext({
				trigger: toDomainTrigger(params.trigger.trigger_type),
				scheduled_at: params.trigger.scheduled_at,
				...(params.trigger.delivery === undefined ? {} : { delivery: params.trigger.delivery }),
			})
		const rendered =
			params.itemPrompt === undefined
				? renderStartingMessage(promptText, context, params.steps)
				: startingMessage(params.itemPrompt)
		const incomingEvent =
			params.itemPrompt === undefined
				? Option.getOrUndefined(decodeIncomingEvent(params.trigger.trigger_payload))
				: undefined
		if (!rendered.ok) {
			return {
				opened: false as const,
				error_type: rendered.error_type,
				message: rendered.message,
				unrecoverable: false,
			}
		}
		// a batch item asks for a running slot once: its step tries again at its next pass
		const slotTimeoutSeconds = params.itemPrompt === undefined ? (params.node?.timeout ?? 3600) : 0

		const sessionKey =
			params.itemPrompt !== undefined ||
			params.config.reuseKey === null ||
			params.config.reuseKey === ""
				? undefined
				: params.config.reuseKey
		const sessionId =
			sessionKey === undefined
				? params.candidateSessionId
				: (yield* keyedSession(sessionKey, params.workspaceId, (id) =>
						sessions.forSession(id).slot(),
					).pipe(Effect.orDie)).id
		if (sessionKey !== undefined) {
			const existing = yield* sessionRunner.getSession(sessionId, params.workspaceId)
			if (existing !== null && existing.status !== "terminated") {
				const sent = yield* whenRunningSlotFrees(
					sessionRunner.sendUserMessage({
						session_id: sessionId,
						workspace_id: params.workspaceId,
						automationId: params.automationId,
						text: rendered.text,
					}),
					(result) => result.status === "concurrency_limited",
					slotTimeoutSeconds,
				)
				if (sent.status === "concurrency_limited") {
					return runningLimitReached(sent.limit)
				}
				if (sent.status === "ok") {
					return {
						opened: true as const,
						session_id: sessionId,
						turn: sent.turn,
						agent: { id: agentId, version: agentVersion },
					}
				}
			}
		}

		// Resolve session inputs if present
		const rawInputs =
			params.details.session_inputs_json !== "" && params.details.session_inputs_json !== "{}"
				? params.details.session_inputs_json
				: undefined
		let resolvedInputsJson = rawInputs
		if (params.node !== undefined && hasAutomationSessionInputs(params.node)) {
			const base =
				resolvedInputsJson === undefined
					? NO_SESSION_INPUTS
					: Option.getOrUndefined(decodeSessionInputs(resolvedInputsJson))
			if (base === undefined) {
				return {
					opened: false as const,
					error_type: RESOURCE_UNAVAILABLE,
					message: "The agent's resolved session inputs cannot be read.",
					unrecoverable: false,
				}
			}
			const encoded = encodeSessionInputs(overrideAutomationSessionInputs(base, params.node))
			if (encoded === undefined) {
				return {
					opened: false as const,
					error_type: RESOURCE_UNAVAILABLE,
					message: "The agent's resolved session inputs cannot be stored.",
					unrecoverable: false,
				}
			}
			resolvedInputsJson = encoded
		}

		const startFirstTurn = Effect.fnUntraced(function* () {
			const sent = yield* whenRunningSlotFrees(
				sessionRunner.sendInitialMessages({
					session_id: sessionId,
					workspace_id: params.workspaceId,
					automationId: params.automationId,
					messages:
						incomingEvent === undefined
							? [{ text: rendered.text }]
							: [
									{ text: incomingEventText(incomingEvent), incoming_event: incomingEvent },
									{ text: rendered.text },
								],
				}),
				(result) => result.concurrency_limited !== undefined,
				slotTimeoutSeconds,
			)
			if (sent.concurrency_limited !== undefined) {
				return runningLimitReached(sent.concurrency_limited.limit)
			}
			return {
				opened: true as const,
				session_id: sessionId,
				turn: 1,
				agent: { id: agentId, version: agentVersion },
			}
		})

		const sessionInputs = Option.getOrUndefined(sessionInputsOpt)
		const openWithInputs = Effect.fnUntraced(function* (
			service: NonNullable<typeof sessionInputs>,
			inputs: string,
		) {
			const opened = yield* Effect.result(
				withRuntime(
					service.open({
						session_id: sessionId,
						workspace_id: params.workspaceId,
						automation_id: params.automationId,
						automation_run: {
							run_id: params.rootRunId,
							automation_id: params.automationId,
							...(params.branchId === undefined ? {} : { branch_id: params.branchId }),
							node: params.nodeId,
						},
						agent_id: agentId,
						agent_version: agentVersion,
						environment_id: environmentId,
						title: params.automationName,
						inputs,
						...(sessionKey === undefined ? {} : { key: sessionKey }),
						...(params.itemSpendLimit === undefined
							? {}
							: { model_spend_limit_micro_usd: params.itemSpendLimit }),
					}),
				),
			)
			if (Result.isFailure(opened)) {
				const err = opened.failure
				if (err._tag === "SessionInputsRefused") {
					return {
						opened: false as const,
						error_type: err.error_type,
						message: err.message,
						unrecoverable: err.unrecoverable,
					}
				}
				return {
					opened: false as const,
					error_type: RESOURCE_UNAVAILABLE,
					message: "The automation's session inputs are temporarily unavailable.",
					unrecoverable: false,
				}
			}
			return yield* startFirstTurn()
		})
		if (resolvedInputsJson !== undefined && sessionInputs !== undefined) {
			return yield* openWithInputs(sessionInputs, resolvedInputsJson)
		}

		// Direct SessionRunner open when no custom session_inputs are needed
		const tenant = tenants.forTenant(params.workspaceId)
		const agentHead = yield* tenant.getAgentV2(agentId)
		if (
			agentHead === null ||
			agentHead.workspace_id !== params.workspaceId ||
			agentHead.status === "archived" ||
			agentVersion < 1 ||
			agentVersion > agentHead.version
		) {
			return {
				opened: false as const,
				error_type: AGENT_UNAVAILABLE,
				message: AGENT_UNAVAILABLE_MESSAGE,
				unrecoverable: true,
			}
		}
		const agentVer =
			agentVersion === agentHead.version
				? null
				: yield* tenant.getAgentVersionV2(agentId, agentVersion)
		if (agentVersion !== agentHead.version && agentVer === null) {
			return {
				opened: false as const,
				error_type: AGENT_UNAVAILABLE,
				message: AGENT_UNAVAILABLE_MESSAGE,
				unrecoverable: true,
			}
		}
		const env = yield* tenant.getEnvironmentV2(environmentId)
		if (env === null || env.workspace_id !== params.workspaceId || env.status !== "active") {
			return {
				opened: false as const,
				error_type: ENVIRONMENT_UNAVAILABLE,
				message: ENVIRONMENT_UNAVAILABLE_MESSAGE,
				unrecoverable: true,
			}
		}
		// The Agent's pinned Skills are mounted like those of a Session opened through the API.
		const defaultInputs = encodeSessionInputs(NO_SESSION_INPUTS)
		if (sessionInputs !== undefined && defaultInputs !== undefined) {
			return yield* openWithInputs(sessionInputs, defaultInputs)
		}
		yield* sessionRunner.openSession({
			session_id: sessionId,
			workspace_id: params.workspaceId,
			agent_id: agentId,
			agent_version: agentVersion,
			environment_id: environmentId,
			harness: agentVer?.harness ?? agentHead.harness,
			model: agentVer?.model_id ?? agentHead.model_id,
			agent_default_model_spend_limit_micro_usd: (agentVer ?? agentHead)
				.default_model_spend_limit_micro_usd,
			...(params.itemSpendLimit === undefined
				? {}
				: { model_spend_limit_micro_usd: params.itemSpendLimit }),
			title: params.automationName,
			metadata_json: "{}",
			resources: [],
			mcp_server_credentials: [],
			machine_credentials: [],
			vault_ids: [],
			...(sessionKey === undefined ? {} : { key: sessionKey }),
			automation_run: {
				automation_id: params.automationId,
				run_id: params.rootRunId,
				...(params.branchId === undefined ? {} : { branch_id: params.branchId }),
				node: params.nodeId,
			},
		})
		return yield* startFirstTurn()
	})

	const readSettledAgentTurn = Effect.fnUntraced(function* (
		sessionId: SessionId,
		turn: number,
		agent: { readonly id: string; readonly version: number },
		timeoutSeconds: number,
		workspaceId: WorkspaceId,
		/** only asks whether the turn has settled; undefined while it runs and is not yet overdue */
		ask?: { readonly overdue: boolean },
	) {
		const settled = yield* sessionRunner.waitForTurnSettlement(
			sessionId,
			turn,
			ask === undefined ? Duration.seconds(timeoutSeconds) : Duration.zero,
		)
		if (!settled.settled) {
			if (ask?.overdue === false) {
				return undefined
			}
			yield* sessionRunner
				.sendUserInterrupt({ session_id: sessionId, workspace_id: workspaceId })
				.pipe(Effect.ignore)
			return {
				exit: "error" as const,
				session_id: sessionId,
				agent,
				error: {
					type: "workflow_agent_timeout",
					message: "The agent did not finish before its timeout.",
				},
			}
		}
		const page = yield* sessions.forSession(sessionId).listEvents({ order: "desc", limit: 32 })
		const turnEvents = page.data.filter((ev) => ev.turn === turn)
		const agentMsg = turnEvents.find((ev) => ev.type === "agent.message")
		const output =
			agentMsg === undefined
				? undefined
				: Option.map(decodeAgentTextPayload(agentMsg.payloadJson), (p) =>
						p.content.map((b) => b.text).join(""),
					).pipe(Option.getOrUndefined)
		const errorRow = turnEvents.find((ev) => ev.type === "session.error")
		const errorPayload =
			errorRow === undefined
				? undefined
				: Option.getOrUndefined(decodeSessionErrorPayload(errorRow.payloadJson))?.error
		const terminatedRow = turnEvents.find((ev) => ev.type === "session.status_terminated")
		const idleRow = turnEvents.find((ev) => ev.type === "session.status_idle")
		const idlePayload =
			idleRow === undefined
				? undefined
				: Option.getOrUndefined(decodeStatusIdlePayload(idleRow.payloadJson))
		const stopType =
			idlePayload?.interrupted_by_user === true ? "interrupted" : idlePayload?.stop_reason?.type

		if (settled.snapshot?.requires_action === true || stopType === "requires_action") {
			return {
				exit: "needs_action" as const,
				session_id: sessionId,
				agent,
				output: output ?? "",
			}
		}
		if (
			terminatedRow !== undefined ||
			errorPayload !== undefined ||
			(stopType !== undefined && stopType !== "end_turn" && stopType !== "max_tokens")
		) {
			return {
				exit: "error" as const,
				session_id: sessionId,
				agent,
				...(output === undefined ? {} : { output }),
				error: errorPayload ?? {
					type: stopType ?? "workflow_agent_error",
					message: "The agent did not finish the turn.",
				},
			}
		}
		return {
			exit: "done" as const,
			session_id: sessionId,
			agent,
			...(output === undefined ? {} : { output }),
		}
	})

	// The run's recovery alarm strikes a run that is silent for a whole interval. A third of that
	// interval lets two reports be lost before a working run is struck.
	const RUN_KEEP_ALIVE_MS = 10_000
	// When each run driven in this isolate last kept itself alive, and by which drive. A drive whose
	// Worker request ran out of time stops without ending, so a run is driven here only while its
	// drive keeps beating: one silent for a recovery interval no longer holds recovery off.
	const runBeats = new Map<string, { readonly drive: object; readonly at: number }>()
	const keepRunAlive = (runId: string) =>
		Effect.suspend(() => {
			const drive = {}
			// whatever starts a drive has just moved the run's recovery alarm on, so the drive beats
			// at once and first reports to the run object an interval in
			return Clock.currentTimeMillis.pipe(
				Effect.tap((at) => Effect.sync(() => runBeats.set(runId, { drive, at }))),
				Effect.andThen(Effect.sleep(RUN_KEEP_ALIVE_MS)),
				Effect.andThen(
					automations
						.forRun(runId)
						.keepRunAlive()
						.pipe(Effect.catchDefect(() => Effect.void)),
				),
				Effect.forever,
				Effect.ensuring(
					Effect.sync(() => {
						if (runBeats.get(runId)?.drive === drive) {
							runBeats.delete(runId)
						}
					}),
				),
			)
		})

	interface ExecuteGraphRunParams {
		readonly runId: string
		readonly rootRunId: string
		readonly automationId: AutomationId
		readonly workspaceId: WorkspaceId
		readonly config: AutomationConfigRecord
		readonly details: AutomationDetailsRecord
		/** The run's own details, when the piece that starts this drive has just read them. */
		readonly runDetails?: AutomationRunDetailsRecord
		readonly trigger: StoredRunTrigger
		readonly graphJson: string
		readonly createdAt: number
		readonly isInlineBranch: boolean
		readonly branchStart?: string
		readonly inheritedInputs?: ReadonlyArray<AutomationRunStep>
		readonly priorSteps?: ReadonlyArray<AutomationRunStep>
		readonly recoverySourceRunId?: string
		readonly recoveryBranchLeaf?: NonNullable<StoredRunRecoverySource["branch"]>
		readonly resumedWait?: {
			readonly waitId: string
			readonly node: string
			readonly visit: number
			readonly resolution: WaitResolution
			readonly startedAt?: number
			readonly guard?: AutomationGuardSnapshot
		}
		readonly resumedChild?: {
			readonly node: string
			readonly visit: number
			readonly startedAt: number
			readonly result: Result.Result<
				Schema.Json,
				{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
			>
		}
		readonly resumedEachChild?: {
			readonly node: string
			readonly visit: number
			readonly startedAt: number
			readonly itemIndex: number
			readonly priorItems: ReadonlyArray<
				Result.Result<
					{ readonly output: Schema.Json },
					{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
				>
			>
			readonly currentResult: Result.Result<
				{ readonly output: Schema.Json },
				{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
			>
		}
		readonly resumedParallel?: {
			readonly node: string
			readonly visit: number
			readonly startedAt: number
			readonly reusedBranches?: Readonly<Record<string, Schema.Json>>
			readonly branches: ReadonlyArray<{
				readonly name: string
				readonly result: Result.Result<
					Schema.Json,
					{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
				>
				readonly branch_id?: string
			}>
		}
		readonly resumedBranchSteps?: Readonly<Record<string, ReadonlyArray<AutomationRunStep>>>
	}

	const executeGraphRun = (params: ExecuteGraphRunParams): Effect.Effect<void> =>
		Effect.gen(function* () {
			const runStub = automations.forRun(params.runId)
			const autoStub = automations.forAutomation(params.automationId)
			const normalDeadline = yield* AutomationRunDeadline
			const deadlineSeconds = workflowRunDeadlineSeconds(
				params.graphJson || undefined,
				normalDeadline,
			)
			const startNowMs = yield* Clock.currentTimeMillis
			const existingDetails = params.runDetails ?? (yield* runStub.getDetails())
			const existingPos = parseRunPosition(existingDetails.position_json)
			if (
				params.resumedWait !== undefined &&
				existingPos.active_wait?.wait_id !== params.resumedWait.waitId
			) {
				return
			}
			const executionDeadline =
				existingPos.execution_deadline ?? startNowMs + deadlineSeconds * 1000

			if (existingDetails.cancel_requested) {
				yield* settleRunOutcome(
					params,
					"cancelled",
					"cancelled",
					{ public_status: "cancelled" },
					null,
				)
				return
			}

			yield* runStub.patchDetails({
				position_json: JSON.stringify({
					...existingPos,
					public_status: "running",
					execution_deadline: executionDeadline,
				} satisfies StoredRunPosition),
			})
			if (!params.isInlineBranch) {
				yield* syncRunListing(
					params.workspaceId,
					params.runId,
					params.automationId,
					params.createdAt,
					params.trigger.trigger_type,
					"running",
					false,
				)
				yield* publishWebhookEvent({
					event_id: `evt_${params.runId}_started`,
					event_type: "automation_run.started",
					resource_type: "automation_run",
					resource_id: params.runId,
					workspace_id: params.workspaceId,
					automation_id: params.automationId,
				})
			}

			const existingProgress = parseRunProgress(existingDetails.progress_json)
			const recordedSteps: Array<AutomationRunStep> = [...existingProgress.steps]
			const persistedInheritedSteps = params.inheritedInputs ?? existingProgress.inherited_steps
			const recordedBranchSteps = new Map<string, ReadonlyArray<AutomationRunStep>>([
				...Object.entries(existingProgress.branch_steps ?? {}),
				...Object.entries(params.resumedBranchSteps ?? {}),
			])
			const outputStorage = makeOutputStorage(
				params.workspaceId,
				params.automationId,
				params.rootRunId,
				params.isInlineBranch ? params.runId : undefined,
			)
			// A recovery run carries the steps before its recovery point, whose outputs the source run stored.
			const recoverySource =
				params.trigger.recovery === undefined
					? undefined
					: makeOutputStorage(
							params.workspaceId,
							params.automationId,
							params.trigger.recovery.run_id,
						)
			const hydrateSteps = (
				stepsToHydrate: ReadonlyArray<AutomationRunStep>,
			): Effect.Effect<ReadonlyArray<AutomationRunStep>> => {
				if (outputStorage === undefined || stepsToHydrate.length === 0) {
					return Effect.succeed(stepsToHydrate)
				}
				return Effect.forEach(stepsToHydrate, (step) => {
					const stored = step.stored_output
					if (stored === undefined || step.output !== undefined) {
						return Effect.succeed(step)
					}
					const own = outputStorage.restore({ stored_output: stored })
					return (
						recoverySource === undefined
							? own
							: own.pipe(Effect.catch(() => recoverySource.restore({ stored_output: stored })))
					).pipe(
						Effect.map((restored): AutomationRunStep => ({ ...step, output: restored.output })),
						Effect.orElseSucceed(() => step),
					)
				})
			}
			const hydratedRecordedSteps = yield* hydrateSteps(recordedSteps)
			const hydratedInheritedSteps =
				persistedInheritedSteps === undefined
					? undefined
					: yield* hydrateSteps(persistedInheritedSteps)
			const effectivePriorSteps =
				recordedSteps.length > 0
					? hydratedRecordedSteps
					: params.priorSteps === undefined
						? undefined
						: yield* hydrateSteps(params.priorSteps)
			const stepPositionOffset = recordedSteps.length
			let totalStepsBudget = Math.max(recordedSteps.length, params.priorSteps?.length ?? 0)
			let anyStoredOutputs = recordedSteps.some((step) => step.stored_output !== undefined)
			let parkedForWait = false
			let consumedResumedWait = false
			let consumedResumedChild = false
			let consumedResumedEach = false
			let consumedResumedParallel = false

			const checkStopStatus = () =>
				Effect.gen(function* () {
					const at = yield* Clock.currentTimeMillis
					const d = yield* runStub.getDetails()
					if (d.cancel_requested) {
						return { at, stop: "cancelled" as const }
					}
					if (at >= executionDeadline) {
						return { at, stop: "timed_out" as const }
					}
					if (d.spend_stopped) {
						return { at, stop: "budget_exceeded" as const }
					}
					return { at, stop: null }
				})

			const patchPosition = (update: (cur: StoredRunPosition) => StoredRunPosition) =>
				Effect.gen(function* () {
					const d = yield* runStub.getDetails()
					const next = update(parseRunPosition(d.position_json))
					yield* runStub.patchDetails({ position_json: JSON.stringify(next) })
					return next
				})

			// walkGraph asks resumeStepStartedAt once per node, just before the node runs its action.
			let currentStep: { readonly node: string; readonly visit: number } | undefined
			let recordedInFlight: { readonly node: string; readonly visit: number } | undefined
			// Records the running node before its action is sent. A run re-driven after a Worker crash
			// resumes at that node, where a claimed write reports its outcome as unconfirmed.
			const markInFlight = Effect.suspend(() => {
				const step = currentStep
				if (
					step === undefined ||
					(recordedInFlight?.node === step.node && recordedInFlight.visit === step.visit)
				) {
					return Effect.void
				}
				recordedInFlight = step
				return Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
					patchPosition((cur) => ({
						...cur,
						// a drive that takes the node up again keeps when it was first marked
						in_flight:
							cur.in_flight?.node === step.node &&
							cur.in_flight.visit === step.visit &&
							cur.in_flight.since !== undefined
								? cur.in_flight
								: { ...step, since: nowMs },
					})),
				)
			})
			const dispatchOnce = <A, E>(
				marker: string,
				effect: Effect.Effect<A, E>,
				unconfirmed: E,
			): Effect.Effect<A, E> =>
				Effect.flatMap(runStub.claimDispatch(`${params.runId}/${marker}`), (claimed) =>
					claimed ? effect : Effect.fail(unconfirmed),
				)

			// The run's own model and decision calls are held to the workspace's budgets as a session's
			// are. Their spend is kept on the run they belong to and debited from the budgets.
			const rootStub = automations.forRun(params.rootRunId)
			const workspaceBudgets = { workspace_id: params.workspaceId, agent_id: "", session_id: "" }
			const admitModelCall = Effect.gen(function* () {
				const admission = yield* tenants
					.forTenant(params.workspaceId)
					.workspaceBudgetAdmission({
						...workspaceBudgets,
						now_ms: yield* Clock.currentTimeMillis,
					})
					.pipe(Effect.catchDefect(() => Effect.succeed("unavailable" as const)))
				if (admission === "blocked") {
					return yield* Effect.fail(MODEL_BUDGET_REACHED)
				}
				if (admission === "unavailable") {
					return yield* Effect.fail(MODEL_BUDGETS_UNREADABLE)
				}
				if (
					admission === "unpriced" ||
					(admission === "guarded" && (yield* rootStub.getModelSpend()).unpriced_requests > 0)
				) {
					return yield* Effect.fail(MODEL_PRICE_UNKNOWN)
				}
				return admission
			})
			// Usage the provider did not report at all is a request of unknown price. Only a blocking
			// budget can stop a run that spends past it.
			const recordModelRequest = (
				id: string,
				model: string,
				usage: WorkflowModelUsage | undefined,
				priced: boolean,
				admission: "open" | "guarded",
			) =>
				Effect.gen(function* () {
					const input_tokens = usage?.input_tokens ?? 0
					const output_tokens = usage?.output_tokens ?? 0
					const now_ms = yield* Clock.currentTimeMillis
					yield* rootStub.recordModelUsage(
						{
							id,
							workspace_id: params.workspaceId,
							session_id: "",
							agent_id: "",
							automation_id: params.automationId,
							automation_run_id: params.rootRunId,
							model,
							input_tokens,
							output_tokens,
							total_tokens: input_tokens + output_tokens,
							cost_micro_usd: usage?.cost_micro_usd ?? 0,
							occurred_at_ms: now_ms,
						},
						priced,
					)
					if (admission === "open") {
						return
					}
					if (!priced) {
						yield* tenants
							.forTenant(params.workspaceId)
							.settleWorkspaceBudgets({
								...workspaceBudgets,
								request_id: id,
								now_ms,
								priced: false,
								record_spend: false,
								check_runaway: false,
								total_tokens: input_tokens + output_tokens,
								cost_micro_usd: 0,
								max_count: MAX_SETTLEMENT_BUDGETS,
							})
							.pipe(Effect.catchDefect(() => Effect.void))
					}
					const runaway = yield* tenants
						.forTenant(params.workspaceId)
						.isRunawayOverWorkspaceBudget({
							...workspaceBudgets,
							now_ms: yield* Clock.currentTimeMillis,
						})
						.pipe(Effect.catchDefect(() => Effect.succeed(false)))
					if (runaway) {
						// Calls already sent finish; the run and the branch that spent stop at their next step.
						yield* rootStub.patchDetails({ spend_stopped: true })
						if (params.rootRunId !== params.runId) {
							yield* runStub.patchDetails({ spend_stopped: true })
						}
					}
				})
			const recordModelCall = (
				step: string,
				model: string,
				admission: "open" | "guarded",
				outcome: Exit.Exit<WorkflowModelUsage, WorkflowModelRefused>,
			) => {
				const id = `${params.runId}/${step}`
				if (Exit.isSuccess(outcome)) {
					const priced = outcome.value.cost_micro_usd !== undefined
					return recordModelRequest(id, model, outcome.value, priced, admission)
				}
				const refused = Cause.findErrorOption(outcome.cause)
				if (Option.isNone(refused)) {
					return Effect.void
				}
				if (refused.value.error_type === WORKFLOW_MODEL_OUTCOME_UNCONFIRMED.error_type) {
					return recordModelRequest(id, model, undefined, false, admission)
				}
				const billed = refused.value.usage
				return billed === undefined
					? Effect.void
					: recordModelRequest(id, model, billed, billed.cost_micro_usd !== undefined, admission)
			}
			const judgmentService = Option.getOrUndefined(judgmentOpt)
			// A decision service reports the tokens it read and no price. Its calls are counted in
			// tokens and are held to the budgets, and are not what makes a later call's price unknown.
			const judged = <A extends { readonly input_tokens?: number }>(
				model: string,
				ask: Effect.Effect<A, JudgmentRefused>,
			): Effect.Effect<A, JudgmentRefused> =>
				Effect.gen(function* () {
					const admission = yield* Effect.mapError(admitModelCall, (refused) =>
						JudgmentRefused.make({ ...refused, unrecoverable: false }),
					)
					const answer = yield* ask
					yield* recordModelRequest(
						`${params.runId}/${yield* nextUuid()}`,
						model,
						answer.input_tokens === undefined ? {} : { input_tokens: answer.input_tokens },
						true,
						admission,
					)
					return answer
				})
			const judgment: Judgment["Service"] | undefined =
				judgmentService === undefined
					? undefined
					: {
							ask: (args) => judged(args.model, judgmentService.ask(args)),
							askMany: (args) => judged(args.model, judgmentService.askMany(args)),
						}

			const decodedGraph = decodeGraph(params.graphJson || undefined)
			if (Option.isNone(decodedGraph)) {
				// Fallback for lightweight custom graphs containing set_state / fork / wait / end
				const rawGraph = Option.getOrUndefined(decodeLightweightGraphJson(params.graphJson))
				if (rawGraph !== undefined) {
					yield* executeLightweightGraph(params, rawGraph, executionDeadline)
					return
				}
				yield* settleRunOutcome(
					params,
					"failed",
					"failed",
					{
						public_status: "failed",
						error: {
							type: "graph_unusable",
							message: "The automation's nodes cannot be followed.",
						},
					},
					"The automation's nodes cannot be followed.",
				)
				return
			}

			const baseGraph: AutomationGraph = decodedGraph.value
			const effectiveStart =
				params.branchStart ??
				params.trigger.start_node ??
				params.trigger.recovery?.node ??
				baseGraph.start
			const graph: AutomationGraph = { ...baseGraph, start: effectiveStart }

			const triggerCtx = () =>
				triggerContext({
					trigger: toDomainTrigger(params.trigger.trigger_type),
					scheduled_at: params.trigger.scheduled_at,
					...(params.trigger.delivery === undefined ? {} : { delivery: params.trigger.delivery }),
				})

			const judge = (
				node: string,
				request: {
					readonly question: AutomationQuestion
					readonly model?: string
					readonly provider_credential_id?: string
				},
				state: string,
			) => {
				if (judgment === undefined) {
					return Effect.fail({
						error_type: JUDGMENT_UNAVAILABLE,
						message: "This deployment has no decision model.",
						unrecoverable: true,
					})
				}
				return withRuntime(
					judgment.ask({
						automation_id: params.automationId,
						run: params.trigger.run,
						node,
						model: request.model ?? DEFAULT_DECIDE_MODEL,
						state,
						question: request.question,
						...(request.provider_credential_id === undefined
							? {}
							: { provider_credential_id: request.provider_credential_id }),
					}),
				).pipe(
					Effect.mapError((err) => ({
						error_type: err.error_type,
						message: err.message,
						unrecoverable: err.unrecoverable,
					})),
				)
			}

			const settledBranchesByNode = new Map<string, Record<string, Schema.Json>>()
			if (
				params.resumedParallel?.reusedBranches !== undefined &&
				Object.keys(params.resumedParallel.reusedBranches).length > 0
			) {
				settledBranchesByNode.set(
					nodeVisitKey(params.resumedParallel.node, params.resumedParallel.visit),
					{
						...params.resumedParallel.reusedBranches,
					},
				)
			}
			if (params.recoverySourceRunId !== undefined) {
				const sourceStub = automations.forRun(params.recoverySourceRunId)
				const sourceDetails = yield* sourceStub.getDetails()
				const sourceProgress = parseRunProgress(sourceDetails.progress_json)
				const failedParallel = sourceProgress.steps.at(-1)
				if (
					failedParallel !== undefined &&
					failedParallel.type === "parallel" &&
					failedParallel.exit === "error"
				) {
					const parallelNode = graph.nodes[failedParallel.node]
					if (parallelNode !== undefined && parallelNode.type === "parallel") {
						const sourceForkId = workflowForkId(
							params.recoverySourceRunId,
							sourceProgress.steps.length,
						)
						const settledMap: Record<string, Schema.Json> = {}
						for (const [idx, [branchName, spec]] of Object.entries(
							parallelNode.branches,
						).entries()) {
							if (spec === undefined || !("type" in spec) || spec.type !== "inline") {
								continue
							}
							const sourceBranchRunId =
								failedParallel.branch_runs?.[branchName] ??
								inlineWorkflowRunId(
									yield* Effect.promise(() =>
										sha256Hex(workflowForkBranchId(sourceForkId, idx + 1)),
									),
								)
							const sourceBranchStub = automations.forRun(sourceBranchRunId)
							const sourceBranchMeta = yield* sourceBranchStub.getRun()
							if (sourceBranchMeta !== null && sourceBranchMeta.status === "completed") {
								const sourceOutcome = parseRunOutcome(sourceBranchMeta.outputsJson)
								const sourceBranchDetails = yield* sourceBranchStub.getDetails()
								const sourceBranchProgress = parseRunProgress(sourceBranchDetails.progress_json)
								recordedBranchSteps.set(sourceBranchRunId, sourceBranchProgress.steps)
								settledMap[branchName] =
									sourceOutcome?.public_status === "succeeded"
										? { status: "succeeded", result: sourceOutcome.result ?? null }
										: { status: sourceOutcome?.public_status ?? "succeeded" }
							}
						}
						if (Object.keys(settledMap).length > 0) {
							settledBranchesByNode.set(failedParallel.node, settledMap)
						}
					}
				}
			}

			const outcome = yield* walkGraph(
				graph,
				triggerCtx,
				judge,
				{
					recordToolCalls: true,
					...(settledBranchesByNode.size === 0
						? {}
						: {
								settledParallelBranches: (nodeId) => settledBranchesByNode.get(nodeId),
							}),
					...(effectivePriorSteps === undefined ? {} : { priorSteps: effectivePriorSteps }),
					...(stepPositionOffset === 0 ? {} : { stepPositionOffset }),
					resumeStepStartedAt: (id, visit) => {
						currentStep = { node: id, visit }
						if (
							!consumedResumedWait &&
							params.resumedWait !== undefined &&
							params.resumedWait.node === id &&
							params.resumedWait.visit === visit
						) {
							return params.resumedWait.startedAt
						}
						if (
							!consumedResumedChild &&
							params.resumedChild !== undefined &&
							params.resumedChild.node === id &&
							params.resumedChild.visit === visit
						) {
							return params.resumedChild.startedAt
						}
						if (
							!consumedResumedEach &&
							params.resumedEachChild !== undefined &&
							params.resumedEachChild.node === id &&
							params.resumedEachChild.visit === visit
						) {
							return params.resumedEachChild.startedAt
						}
						if (
							!consumedResumedParallel &&
							params.resumedParallel !== undefined &&
							params.resumedParallel.node === id &&
							params.resumedParallel.visit === visit
						) {
							return params.resumedParallel.startedAt
						}
						// a drive that takes up a step an earlier drive began and did not record, as after
						// a drive cut mid-step: the step began when its node was first marked
						const begun = existingPos.in_flight
						if (begun?.node === id && begun.visit === visit && begun.since !== undefined) {
							return begun.since
						}
						// a node marked before marks kept their time has none: an agent step then began
						// when its turn was sent, not when this drive came back to ask after it
						const sent = existingPos.active_session
						if (
							sent !== undefined &&
							sent !== null &&
							sent.node === id &&
							sent.visit === visit &&
							sent.since !== undefined
						) {
							return sent.since
						}
						return undefined
					},
					resumeGuard: (id, visit) => {
						if (
							!consumedResumedWait &&
							params.resumedWait !== undefined &&
							params.resumedWait.node === id &&
							params.resumedWait.visit === visit &&
							params.resumedWait.guard !== undefined
						) {
							consumedResumedWait = true
							return {
								guard: params.resumedWait.guard,
								resolution: params.resumedWait.resolution,
							}
						}
						return undefined
					},
					resumedEachChild: (nodeId, visit) => {
						if (
							!consumedResumedEach &&
							params.resumedEachChild !== undefined &&
							params.resumedEachChild.node === nodeId &&
							params.resumedEachChild.visit === visit
						) {
							consumedResumedEach = true
							return {
								itemIndex: params.resumedEachChild.itemIndex,
								priorItems: params.resumedEachChild.priorItems,
								currentResult: params.resumedEachChild.currentResult,
							}
						}
						return undefined
					},
					reserveSteps: (_activity, count) =>
						Effect.sync(() => {
							if (totalStepsBudget + count > MAX_AUTOMATION_RUN_STEPS) {
								return false
							}
							totalStepsBudget += count
							return true
						}),
					...(outputStorage === undefined
						? {}
						: {
								storeOutput: (id, output) =>
									outputStorage.compact(id, output).pipe(
										Effect.map((val) => {
											if ("stored_output" in val) {
												anyStoredOutputs = true
												return val.stored_output
											}
											return undefined
										}),
									),
							}),
					startStep: () => checkStopStatus(),
					finishStep: (position, startedAt, step, afterWait) =>
						Effect.gen(function* () {
							const nowMs = yield* Clock.currentTimeMillis
							const completed: AutomationRunStep = {
								...step,
								started_at: startedAt,
								finished_at: Math.max(startedAt, nowMs),
							}
							if (completed.stored_output !== undefined) {
								anyStoredOutputs = true
							}
							recordedSteps.push(completed)
							const row = {
								nodeId: completed.node,
								status: completed.exit === "error" ? "failed" : "completed",
								inputJson: JSON.stringify({
									position,
									type: completed.type,
									visit: completed.visit ?? 1,
								}),
								outputJson: JSON.stringify(completed),
								error: completed.error?.message ?? null,
							} as const
							const wait = params.resumedWait
							const consuming =
								wait !== undefined &&
								wait.node === completed.node &&
								wait.visit === (completed.visit ?? 1)
							let checkpoint: RunDetailsPatch | undefined
							if (consuming) {
								const current = yield* runStub.getDetails()
								const pos = parseRunPosition(current.position_json)
								if (pos.active_wait?.wait_id !== wait.waitId || current.cancel_requested) {
									return yield* Effect.interrupt
								}
								checkpoint = {
									completedWait: { expectedPosition: current.position_json, step: row },
									position_json: JSON.stringify({
										...pos,
										active_wait: null,
										in_flight: afterWait,
									}),
								}
							} else {
								yield* runStub.recordStep(row)
							}
							const saved = yield* runStub.patchDetails({
								...checkpoint,
								progress_json: JSON.stringify({
									steps: recordedSteps,
									...(recordedBranchSteps.size === 0
										? {}
										: { branch_steps: Object.fromEntries(recordedBranchSteps) }),
									...(persistedInheritedSteps === undefined
										? {}
										: { inherited_steps: persistedInheritedSteps }),
								} satisfies StoredRunProgress),
							})
							if (checkpoint !== undefined && saved.position_json !== checkpoint.position_json) {
								return yield* Effect.interrupt
							}
							return completed
						}),
					batch: (id, node, items, prompt, steps, visit) =>
						Effect.gen(function* () {
							yield* markInFlight
							const concurrency = node.concurrency ?? DEFAULT_AUTOMATION_BATCH_CONCURRENCY
							const timeoutSeconds = node.timeout ?? 3600
							const pieced = (yield* LocalAutomationRun)?.runId === params.runId
							const sessionPrefix = params.isInlineBranch
								? `sess_${params.runId}`
								: params.trigger.session_id
							const agentNode = {
								type: "agent" as const,
								...(node.agent === undefined ? {} : { agent: node.agent }),
								...(node.environment_id === undefined
									? {}
									: { environment_id: node.environment_id }),
								...(node.timeout === undefined ? {} : { timeout: node.timeout }),
							}
							const agent = node.agent ?? {
								id: params.details.agent_id,
								version: params.details.agent_version,
							}
							yield* patchPosition((cur) => ({ ...cur, active_batch: { node: id, visit } }))
							const settle = (result: AutomationBatchResult) =>
								Effect.as(
									patchPosition((cur) => ({ ...cur, active_batch: null })),
									result,
								)
							for (;;) {
								// Each pass settles the items whose turns have ended, then starts the next ones.
								const running = yield* runStub.listBatchItems({
									node: id,
									visit,
									status: "running",
									limit: concurrency,
								})
								let oldest: number | undefined
								for (const item of running) {
									if (item.state.type !== "running") {
										continue
									}
									const { sessionId, turn, since } = item.state
									const nowMs = yield* Clock.currentTimeMillis
									const reply = yield* readSettledAgentTurn(
										SessionId.make(sessionId),
										turn,
										agent,
										timeoutSeconds,
										params.workspaceId,
										pieced ? { overdue: nowMs - since >= timeoutSeconds * 1000 } : undefined,
									)
									if (reply === undefined) {
										oldest = Math.min(oldest ?? since, since)
										continue
									}
									yield* runStub.putBatchItem(id, visit, {
										index: item.index,
										state:
											reply.exit === "done"
												? {
														type: "done",
														sessionId,
														output: (reply.output ?? "").slice(0, MAX_WORKFLOW_AGENT_OUTPUT_LENGTH),
													}
												: {
														type: "failed",
														sessionId,
														errorType:
															reply.exit === "needs_action"
																? "workflow_batch_item_needs_action"
																: (reply.error?.type ?? "workflow_agent_error"),
														message:
															reply.exit === "needs_action"
																? "The item's Session stopped to wait for an action."
																: (reply.error?.message ?? "The agent did not finish the turn."),
													},
									})
								}
								const counts = yield* runStub.countBatchItems(id, visit)
								if (counts.started >= items.length && counts.running === 0) {
									return yield* settle({
										exit: "out",
										output: { items: items.length, done: counts.done, failed: counts.failed },
									})
								}
								const room = Math.max(0, concurrency - counts.running)
								const last = Math.min(items.length, counts.started + room)
								let limited = false
								for (let index = counts.started; index < last; index++) {
									const sessionId = SessionId.make(
										`${sessionPrefix}${visit === 1 ? "" : `_${visit}`}_${id}_${index}`,
									)
									// a piece cut after it sent an item's turn, and before it kept it, finds that turn here
									const sent = yield* sessionRunner.getSession(sessionId, params.workspaceId)
									if (sent !== null && sent.turn >= 1) {
										const since = yield* Clock.currentTimeMillis
										yield* runStub.putBatchItem(id, visit, {
											index,
											state: { type: "running", sessionId, turn: 1, since },
										})
										oldest = Math.min(oldest ?? since, since)
										continue
									}
									const opened = yield* openAgentSession({
										workspaceId: params.workspaceId,
										automationId: params.automationId,
										runId: params.runId,
										rootRunId: params.rootRunId,
										...(params.isInlineBranch ? { branchId: params.runId } : {}),
										automationName: params.config.name,
										config: params.config,
										details: params.details,
										trigger: params.trigger,
										nodeId: id,
										node: agentNode,
										steps,
										candidateSessionId: sessionId,
										itemPrompt: prompt(index),
										...(node.item_spend_limit_micro_usd === undefined
											? {}
											: { itemSpendLimit: node.item_spend_limit_micro_usd }),
									})
									if (
										!opened.opened &&
										opened.error_type === ERROR_CODES.workspaceConcurrencyLimited
									) {
										limited = true
										break
									}
									if (!opened.opened && opened.unrecoverable) {
										return yield* settle({
											exit: "error",
											error: { type: opened.error_type, message: opened.message },
										})
									}
									const since = yield* Clock.currentTimeMillis
									yield* runStub.putBatchItem(id, visit, {
										index,
										state: opened.opened
											? { type: "running", sessionId: opened.session_id, turn: opened.turn, since }
											: {
													type: "failed",
													sessionId: null,
													errorType: opened.error_type,
													message: opened.message,
												},
									})
									if (opened.opened) {
										oldest = Math.min(oldest ?? since, since)
									}
								}
								if (pieced && (oldest !== undefined || limited)) {
									const nowMs = yield* Clock.currentTimeMillis
									yield* runStub.armDrive(agentTurnRingMs(nowMs - (oldest ?? nowMs)))
									parkedForWait = true
									return { [WORKFLOW_PARKED]: true } satisfies WorkflowParked
								}
								if (limited && oldest === undefined) {
									yield* Effect.sleep(RUNNING_SLOT_POLL)
								}
							}
						}),
					agent: (id, node, steps, visit) =>
						Effect.gen(function* () {
							yield* markInFlight
							// a drive that took the run over reads the turn its last drive sent, if it sent one
							const sent = parseRunPosition(
								(yield* runStub.getDetails()).position_json,
							).active_session
							const resumed =
								sent?.node === id && sent.visit === visit && sent.agent !== undefined
									? {
											opened: true as const,
											session_id: SessionId.make(sent.session_id),
											turn: sent.turn,
											agent: sent.agent,
											since: sent.since,
										}
									: undefined
							const sessionPrefix = params.isInlineBranch
								? `sess_${params.runId}`
								: params.trigger.session_id
							const candidateSessionId = SessionId.make(
								`${sessionPrefix}${visit === 1 ? "" : `_${visit}`}_${id}`,
							)
							const opened =
								resumed ??
								(yield* openAgentSession({
									workspaceId: params.workspaceId,
									automationId: params.automationId,
									runId: params.runId,
									rootRunId: params.rootRunId,
									...(params.isInlineBranch ? { branchId: params.runId } : {}),
									automationName: params.config.name,
									config: params.config,
									details: params.details,
									trigger: params.trigger,
									nodeId: id,
									node,
									steps,
									candidateSessionId,
								}))
							if (!opened.opened) {
								return {
									exit: "error" as const,
									error: { type: opened.error_type, message: opened.message },
								}
							}
							let turn = opened.turn
							const sessionId = opened.session_id
							const criteria = node.criteria
							const trace: Array<CriteriaAttemptRecord> = []
							let attempt = 1
							for (;;) {
								const nowMs = yield* Clock.currentTimeMillis
								const since = (trace.length === 0 ? resumed?.since : undefined) ?? nowMs
								yield* patchPosition((cur) => ({
									...cur,
									active_session: {
										session_id: sessionId,
										turn,
										node: id,
										visit,
										agent: opened.agent,
										since,
									},
								}))
								// in a piece driven inside the run's object, a step asks after its turn and
								// rings the object again while it runs; a revision's turn is waited on
								const timeoutSeconds = node.timeout ?? 3600
								const pieced =
									(yield* LocalAutomationRun)?.runId === params.runId && trace.length === 0
								const reply = yield* readSettledAgentTurn(
									sessionId,
									turn,
									opened.agent,
									timeoutSeconds,
									params.workspaceId,
									pieced ? { overdue: nowMs - since >= timeoutSeconds * 1000 } : undefined,
								)
								if (reply === undefined) {
									yield* runStub.armDrive(agentTurnRingMs(nowMs - since))
									parkedForWait = true
									return { [WORKFLOW_PARKED]: true } satisfies WorkflowParked
								}
								yield* patchPosition((cur) => ({ ...cur, active_session: null }))
								if (reply.exit !== "done" || criteria === undefined) {
									return {
										...reply,
										...(trace.length === 0 ? {} : { criteria: trace }),
									}
								}
								if (judgment === undefined) {
									return {
										...reply,
										exit: "error" as const,
										criteria: trace,
										error: {
											type: JUDGMENT_UNAVAILABLE,
											message: "This deployment has no decision model.",
										},
									}
								}
								let criteriaState = reply.output ?? ""
								let artifactMeta: CriteriaAttemptRecord["artifact"]
								if (criteria.source !== undefined) {
									const resources = Option.getOrUndefined(resourcesOpt)
									if (resources === undefined) {
										return {
											...reply,
											exit: "error" as const,
											criteria: trace,
											error: {
												type: "workflow_criteria_artifact_unavailable",
												message: "Artifact criteria are unavailable.",
											},
										}
									}
									if (
										!Schema.is(ResourceId)(criteria.source.artifact_id) ||
										!Schema.is(MessageText)(criteria.source.revision_prompt)
									) {
										return {
											...reply,
											exit: "error" as const,
											criteria: trace,
											error: {
												type: "workflow_criteria_artifact_invalid",
												message: "Render a valid Artifact ID and revision prompt for criteria.",
											},
										}
									}
									const readRes = yield* Effect.result(
										withRuntime(
											resources.execute({
												workspace_id: params.workspaceId,
												automation_id: params.automationId,
												run_id: params.runId,
												step: `${nodeVisitKey(id, visit)}/criteria/${attempt}`,
												request: criteriaArtifactRead(criteria.source),
											}),
										),
									)
									if (
										Result.isFailure(readRes) ||
										readRes.success.exit !== "out" ||
										!criteriaArtifactContent(readRes.success.output)
									) {
										return {
											...reply,
											exit: "error" as const,
											criteria: trace,
											error: {
												type: Result.isFailure(readRes)
													? readRes.failure.error_type
													: "workflow_criteria_artifact_missing",
												message: Result.isFailure(readRes)
													? readRes.failure.message
													: "The Artifact file for criteria is missing.",
											},
										}
									}
									if (
										utf8.encode(readRes.success.output.content).byteLength >
										MAX_AUTOMATION_DECISION_INPUT_BYTES
									) {
										return {
											...reply,
											exit: "error" as const,
											criteria: trace,
											error: {
												type: "workflow_criteria_artifact_too_large",
												message: "The Artifact file for criteria exceeds 64 KiB.",
											},
										}
									}
									criteriaState = readRes.success.output.content
									artifactMeta = {
										artifact_id: criteria.source.artifact_id,
										path: criteria.source.path,
										version: readRes.success.output.version,
									}
								}
								const answer = yield* Effect.result(
									withRuntime(
										judgment.askMany({
											automation_id: params.automationId,
											run: params.trigger.run,
											node: id,
											model: DEFAULT_DECIDE_MODEL,
											state: criteriaState,
											questions: criteriaQuestions(criteria),
											...(criteria.provider_credential_id === undefined
												? {}
												: { provider_credential_id: criteria.provider_credential_id }),
										}),
									),
								)
								if (Result.isFailure(answer)) {
									return {
										...reply,
										exit: "error" as const,
										criteria: trace,
										error: { type: answer.failure.error_type, message: answer.failure.message },
									}
								}
								const reviewed = evaluateCriteriaAttempt(criteria, attempt, {
									...answer.success,
									...(artifactMeta === undefined ? {} : { artifact: artifactMeta }),
								})
								if (reviewed === null) {
									return {
										...reply,
										exit: "error" as const,
										criteria: trace,
										error: {
											type: "judgment_invalid",
											message: "The model did not return a probability for every criterion.",
										},
									}
								}
								trace.push(reviewed.trace)
								if (reviewed.revise.length === 0) {
									return { ...reply, criteria: trace }
								}
								if (attempt >= (criteria.max_attempts ?? 3)) {
									return { ...reply, exit: "not_met" as const, criteria: trace }
								}
								const revisionMessage = [
									criteria.source?.revision_prompt ??
										"Revise your previous reply to meet these checks.",
									...reviewed.revise,
								].join("\n")
								if (!Schema.is(MessageText)(revisionMessage)) {
									return {
										...reply,
										exit: "error" as const,
										criteria: trace,
										error: {
											type: "workflow_criteria_revision_invalid",
											message:
												"The rendered revision prompt and checks exceed the Session message limit.",
										},
									}
								}
								const sent = yield* whenRunningSlotFrees(
									sessionRunner.sendUserMessage({
										session_id: sessionId,
										workspace_id: params.workspaceId,
										automationId: params.automationId,
										text: revisionMessage,
									}),
									(result) => result.status === "concurrency_limited",
									node.timeout ?? 3600,
								)
								if (sent.status === "concurrency_limited") {
									return {
										...reply,
										exit: "error" as const,
										criteria: trace,
										error: {
											type: ERROR_CODES.workspaceConcurrencyLimited,
											message: runningLimitMessage(sent.limit),
										},
									}
								}
								if (
									sent.status !== "ok" ||
									sent.turn !== turn + 1 ||
									sent.turn > MAX_AUTOMATION_CRITERIA_ATTEMPTS
								) {
									return {
										...reply,
										exit: "error" as const,
										criteria: trace,
										error: {
											type: "workflow_agent_revision_failed",
											message: "The agent session could not accept the revision.",
										},
									}
								}
								attempt += 1
								turn = sent.turn
							}
						}),
					consolidate: (step, node) =>
						Effect.gen(function* () {
							const model = Option.getOrUndefined(modelOpt)
							if (model === undefined) {
								return yield* Effect.fail(
									WorkflowModelRefused.make({
										error_type: "workflow_model_unavailable",
										message: "Workflow model steps are unavailable.",
										unrecoverable: false,
									}),
								)
							}
							yield* markInFlight
							// Each chunk is its own metered model call; how far each Session was read is kept
							// with the notes, so a step taken up again goes on from there.
							const complete = (prompt: string) =>
								Effect.gen(function* () {
									const admission = yield* Effect.mapError(admitModelCall, (refused) =>
										WorkflowModelRefused.make({ ...refused, unrecoverable: false }),
									)
									const outcome = yield* Effect.exit(
										withRuntime(
											model.complete({
												workspace_id: params.workspaceId,
												request: {
													model: node.model,
													provider_credential_id: node.provider_credential_id,
													prompt,
												},
											}),
										),
									)
									yield* recordModelCall(
										`${step}/${yield* nextUuid()}`,
										node.model,
										admission,
										outcome,
									)
									const done = yield* Effect.mapError(outcome, ({ usage: _billed, ...refused }) =>
										WorkflowModelRefused.make(refused),
									)
									return {
										text:
											typeof done.output === "string" ? done.output : JSON.stringify(done.output),
										cost_micro_usd: done.cost_micro_usd ?? 0,
										input_tokens: done.input_tokens ?? 0,
										output_tokens: done.output_tokens ?? 0,
									}
								})
							const consolidated = yield* withRuntime(
								consolidateNotes({
									workspace_id: params.workspaceId,
									run_id: params.runId,
									node,
									complete,
								}),
							)
							return {
								exit: consolidated.exit,
								output: consolidated.output,
								input_tokens: consolidated.input_tokens,
								output_tokens: consolidated.output_tokens,
							}
						}),
					model: (step, request) =>
						Effect.gen(function* () {
							const model = Option.getOrUndefined(modelOpt)
							if (model === undefined) {
								return yield* Effect.fail(
									WorkflowModelRefused.make({
										error_type: "workflow_model_unavailable",
										message: "Workflow model steps are unavailable.",
										unrecoverable: false,
									}),
								)
							}
							const admission = yield* Effect.mapError(admitModelCall, (refused) =>
								WorkflowModelRefused.make({ ...refused, unrecoverable: false }),
							)
							yield* markInFlight
							const outcome = yield* Effect.exit(
								dispatchOnce(
									step,
									withRuntime(
										model.complete({
											workspace_id: params.workspaceId,
											request,
										}),
									),
									WORKFLOW_MODEL_OUTCOME_UNCONFIRMED,
								),
							)
							yield* recordModelCall(step, request.model, admission, outcome)
							const completed = yield* Effect.mapError(
								outcome,
								({ usage: _billed, ...refused }) => refused,
							)
							if (outputStorage === undefined) {
								return completed
							}
							const compacted = yield* outputStorage.compact(step, completed.output)
							const restored = yield* outputStorage.restore(compacted)
							if ("stored_output" in compacted) {
								anyStoredOutputs = true
							}
							return {
								...restored,
								...(completed.input_tokens === undefined
									? {}
									: { input_tokens: completed.input_tokens }),
								...(completed.output_tokens === undefined
									? {}
									: { output_tokens: completed.output_tokens }),
							}
						}),
					http: (id, request) =>
						Effect.gen(function* () {
							const http = Option.getOrUndefined(httpOpt)
							if (http === undefined) {
								return yield* Effect.fail(
									WorkflowHttpRefused.make({
										error_type: "http_unavailable",
										message: "HTTP workflow actions are unavailable on this deployment.",
										unrecoverable: false,
									}),
								)
							}
							const { retry, ...req } = request
							const sendOnce = (attemptId: string) =>
								withRuntime(
									http.send({
										call_id: `${params.runId}/${attemptId}`,
										workspace_id: params.workspaceId,
										request: req,
										...(outputStorage === undefined ? {} : { large_outputs: true as const }),
									}),
								).pipe(Effect.map(({ output }) => output))
							const canRetry = req.method === "GET" || req.method === "HEAD"
							yield* markInFlight
							const result =
								retry !== undefined && canRetry
									? yield* retryWorkflowAction(
											retry,
											(attempt) => sendOnce(`${id}/attempt-${attempt}`),
											(_attempt, seconds) => Effect.sleep(Duration.seconds(seconds)),
										)
									: {
											output: yield* canRetry
												? sendOnce(id)
												: dispatchOnce(
														id,
														sendOnce(id),
														WorkflowHttpRefused.make({
															error_type: "http_outcome_unconfirmed",
															message:
																"Check the HTTP destination to confirm whether the previous request took effect.",
															unrecoverable: false,
														}),
													),
										}
							if (outputStorage === undefined) {
								return result
							}
							const compacted = yield* outputStorage.compact(id, result.output)
							const restored = yield* outputStorage.restore(compacted)
							if ("stored_output" in compacted) {
								anyStoredOutputs = true
							}
							return { ...result, ...restored }
						}),
					tool: (id, request) =>
						Effect.gen(function* () {
							const tool = Option.getOrUndefined(toolOpt)
							if (tool === undefined) {
								return yield* Effect.fail(
									WorkflowToolRefused.make({
										error_type: "tool_unavailable",
										message: "Workflow tools are unavailable on this deployment.",
										unrecoverable: false,
									}),
								)
							}
							const { retry, ...req } = request
							const callOnce = (attemptId: string) =>
								withRuntime(
									tool.call({
										call_id: `${params.runId}/${attemptId}`,
										workspace_id: params.workspaceId,
										request: req,
										...(outputStorage === undefined ? {} : { large_outputs: true as const }),
									}),
								).pipe(Effect.map(({ output }) => output))
							yield* markInFlight
							const result =
								retry !== undefined && req.idempotent === true
									? yield* retryWorkflowAction(
											retry,
											(attempt) => callOnce(`${id}/attempt-${attempt}`),
											(_attempt, seconds) => Effect.sleep(Duration.seconds(seconds)),
										)
									: {
											output: yield* req.idempotent === true
												? callOnce(id)
												: dispatchOnce(id, callOnce(id), workflowToolOutcomeUnconfirmed),
										}
							if (outputStorage === undefined) {
								return result
							}
							const compacted = yield* outputStorage.compact(id, result.output)
							const restored = yield* outputStorage.restore(compacted)
							if ("stored_output" in compacted) {
								anyStoredOutputs = true
							}
							return { ...result, ...restored }
						}),
					code: (id, request) =>
						Effect.gen(function* () {
							const code = Option.getOrUndefined(codeOpt)
							if (code === undefined) {
								return yield* Effect.fail(
									WorkflowCodeRefused.make({
										error_type: "code_unavailable",
										message: "The workflow script sandbox is unavailable.",
										unrecoverable: false,
									}),
								)
							}
							const currentState = yield* readAutomationUserState(autoStub)
							const call_id = `${params.runId}/${id}`
							const execute = code.run({
								call_id,
								workspace_id: params.workspaceId,
								request: {
									...request,
									state: currentState.values,
									...(outputStorage === undefined ? {} : { large_outputs: true as const }),
								},
							})
							// A script's first non-idempotent tool call claims this marker, so a script
							// restarted after a Worker crash reports its writes as unconfirmed.
							const marker = `${call_id}/script-writes`
							yield* markInFlight
							const result = yield* withRuntime(
								Object.keys(request.tools ?? {}).length === 0
									? execute
									: execute.pipe(
											Effect.provideService(WorkflowScriptDispatch, {
												claimed: runStub.isDispatchClaimed(marker),
												claim: runStub.claimDispatch(marker),
											}),
										),
							)
							const writes = result.state_writes
							if (
								writes !== undefined &&
								(Object.keys(writes.set).length > 0 || writes.delete.length > 0)
							) {
								const nextMap = new Map(Object.entries(currentState.values))
								for (const deleted of writes.delete) {
									nextMap.delete(deleted)
								}
								for (const [key, value] of Object.entries(writes.set)) {
									nextMap.set(key, value)
								}
								const committed = yield* commitAutomationUserState(
									autoStub,
									currentState.revision,
									Object.fromEntries(nextMap),
								)
								if (!committed.ok) {
									return yield* Effect.fail(
										WorkflowCodeRefused.make({
											error_type:
												committed.reason === "over_budget"
													? "code_state_limit"
													: "code_state_conflict",
											message:
												committed.reason === "over_budget"
													? "Automation state exceeds 32 keys or 64 KiB, or has an invalid key."
													: "Automation state changed while the script was running.",
											unrecoverable: false,
											...(result.script_calls === undefined
												? {}
												: { script_calls: result.script_calls }),
										}),
									)
								}
							}
							if (outputStorage === undefined) {
								return result
							}
							const compacted = yield* outputStorage.compact(id, result.output)
							const restored = yield* outputStorage.restore(compacted)
							if ("stored_output" in compacted) {
								anyStoredOutputs = true
							}
							return { ...result, ...restored }
						}),
					resource: (nodeId, step, request) =>
						Effect.gen(function* () {
							const resources = Option.getOrUndefined(resourcesOpt)
							if (resources === undefined) {
								return yield* Effect.fail(
									WorkflowResourceRefused.make({
										error_type: "workflow_resource_unavailable",
										message: "Workflow resource steps are unavailable.",
										unrecoverable: false,
									}),
								)
							}
							const cursorKey =
								request.type === "sessions"
									? JSON.stringify([nodeId, request.agent_id, request.status ?? null])
									: null
							// The run stages its cursor moves and the Automation keeps them only if the run
							// does not fail, so a failed run leaves the same Sessions for the next one.
							const cursorRun = automations.forRun(params.rootRunId)
							const staged =
								cursorKey === null
									? undefined
									: parseRunPosition((yield* cursorRun.getDetails()).position_json)
											.session_cursors?.[cursorKey]
							const rawPosition =
								cursorKey === null || staged !== undefined
									? null
									: yield* autoStub.getSessionCursor(cursorKey)
							const previousPosition: AutomationSessionPosition | undefined =
								staged ??
								(rawPosition === null || rawPosition === ""
									? undefined
									: Option.getOrUndefined(decodeSessionPositionJson(rawPosition)))
							const execute = withRuntime(
								resources.execute({
									workspace_id: params.workspaceId,
									automation_id: params.automationId,
									run_id: params.runId,
									step,
									request,
									...(previousPosition === undefined ? {} : { position: previousPosition }),
								}),
							)
							yield* markInFlight
							const res = yield* (request.type === "file" && request.action === "write") ||
							(request.type === "memory" && request.action !== "read")
								? dispatchOnce(
										step,
										execute,
										WorkflowResourceRefused.make({
											error_type: "workflow_resource_write_unconfirmed",
											message:
												"Check the resource to confirm whether the previous write took effect.",
											unrecoverable: false,
										}),
									)
								: execute
							const bytes = utf8.encode(JSON.stringify(res.output)).byteLength
							if (bytes > MAX_AUTOMATION_STORED_OUTPUT_BYTES) {
								return yield* Effect.fail(
									WorkflowResourceRefused.make({
										error_type: "workflow_resource_output_too_large",
										message: "The resource step result exceeds 256 KiB.",
										unrecoverable: false,
									}),
								)
							}
							if (cursorKey !== null && res.position !== undefined) {
								const moved = res.position
								const current = parseRunPosition((yield* cursorRun.getDetails()).position_json)
								yield* cursorRun.patchDetails({
									position_json: JSON.stringify({
										...current,
										session_cursors: { ...current.session_cursors, [cursorKey]: moved },
									} satisfies StoredRunPosition),
								})
							}
							if (outputStorage === undefined) {
								return { exit: res.exit, output: res.output }
							}
							const compacted = yield* outputStorage.compact(step, res.output)
							const restored = yield* outputStorage.restore(compacted)
							if ("stored_output" in compacted) {
								anyStoredOutputs = true
							}
							return { exit: res.exit, ...restored }
						}),
					wait: (id, request, visit, waitCtx) =>
						Effect.gen(function* () {
							if (
								!consumedResumedWait &&
								params.resumedWait !== undefined &&
								params.resumedWait.node === id &&
								params.resumedWait.visit === visit
							) {
								consumedResumedWait = true
								return params.resumedWait.resolution
							}
							const nowMs = yield* Clock.currentTimeMillis
							const waitId = nodeVisitKey(id, visit)
							const deadlineAt = Math.min(nowMs + request.seconds * 1000, executionDeadline)
							const token = request.kind === "signal" ? yield* nextUuid() : undefined
							const activeWait: StoredActiveWait = {
								wait_id: waitId,
								node: id,
								kind: request.kind,
								...(visit === 1 ? {} : { visit }),
								message: request.message,
								deadline_at: deadlineAt,
								...(token === undefined ? {} : { token }),
								started_at: waitCtx?.startedAt ?? nowMs,
								...(waitCtx?.guard === undefined ? {} : { guard: waitCtx.guard }),
							}
							yield* patchPosition((cur) => ({
								...cur,
								public_status: "waiting",
								active_wait: activeWait,
							}))
							yield* runStub.openWait({
								waitId,
								nodeId: id,
								kind: request.kind,
								deadlineAt,
							})
							if (!params.isInlineBranch) {
								yield* syncRunListing(
									params.workspaceId,
									params.runId,
									params.automationId,
									params.createdAt,
									params.trigger.trigger_type,
									"waiting",
									false,
								)
								yield* publishWebhookEvent({
									event_id: `evt_${params.runId}_waiting_${waitId}`,
									event_type: "automation_run.waiting",
									resource_type: "automation_run",
									resource_id: params.runId,
									workspace_id: params.workspaceId,
									automation_id: params.automationId,
								})
							}
							parkedForWait = true
							return { [WORKFLOW_PARKED]: true } satisfies WorkflowParked
						}),
					child: (id, request, _position, mode, childCtx) =>
						Effect.gen(function* () {
							const nodeName = childCtx?.node ?? id
							const visitNum = childCtx?.visit ?? 1
							if (
								mode === undefined &&
								!consumedResumedChild &&
								params.resumedChild !== undefined &&
								params.resumedChild.node === nodeName &&
								params.resumedChild.visit === visitNum
							) {
								consumedResumedChild = true
								return { join: Effect.fromResult(params.resumedChild.result) }
							}
							const ancestors = [...(params.trigger.ancestors ?? []), params.automationId]
							if (
								ancestors.length > MAX_AUTOMATION_CHILD_DEPTH ||
								ancestors.includes(request.automation_id)
							) {
								return yield* Effect.fail({
									error_type: "workflow_child_cycle_or_depth",
									message:
										"The child automation would repeat an ancestor or exceed the nesting limit.",
									unrecoverable: false,
								})
							}
							const nowMs = yield* Clock.currentTimeMillis
							const startedAt = childCtx?.startedAt ?? nowMs
							const childDeadlineAt = Math.min(nowMs + request.timeout * 1000, executionDeadline)
							const joinKind = mode === "iterate" ? ("each_child" as const) : ("child" as const)
							const waitId =
								mode === "iterate"
									? `${nodeVisitKey(nodeName, visitNum)}/${childCtx?.itemIndex ?? 0}`
									: nodeVisitKey(nodeName, visitNum)
							const prepared = yield* prepareAndStartRun(
								{
									automation_id: request.automation_id,
									workspace_id: params.workspaceId,
									trigger_type: "manual",
									delivery: { source: "manual", body: request.body },
								},
								{
									parent_run_id: params.runId,
									parent_wait_id: waitId,
									parent_join_kind: joinKind,
									ancestors,
								},
							)
							if (prepared.status !== "started") {
								return yield* Effect.fail({
									error_type: "workflow_child_unavailable",
									message: "The child automation could not be started.",
									unrecoverable: false,
								})
							}
							const childRunId = prepared.run_id
							const pendingJoin: StoredPendingJoin =
								joinKind === "each_child"
									? {
											kind: "each_child",
											wait_id: waitId,
											node: nodeName,
											visit: visitNum,
											started_at: startedAt,
											item_index: childCtx?.itemIndex ?? 0,
											child_run_id: childRunId,
											deadline_at: childDeadlineAt,
											prior_items: (childCtx?.priorItems ?? []).map(
												(item): StoredEachChildPriorItem =>
													Result.isSuccess(item)
														? { ok: true, output: item.success.output }
														: {
																ok: false,
																error_type: item.failure.error_type,
																message: item.failure.message,
																unrecoverable: item.failure.unrecoverable,
															},
											),
										}
									: {
											kind: "child",
											wait_id: waitId,
											node: nodeName,
											visit: visitNum,
											started_at: startedAt,
											child_run_id: childRunId,
											deadline_at: childDeadlineAt,
										}
							yield* patchPosition((cur) => ({
								...cur,
								public_status: "running",
								pending_join: pendingJoin,
							}))
							yield* runStub.openWait({
								waitId,
								nodeId: nodeName,
								kind: joinKind,
								deadlineAt: childDeadlineAt,
							})
							yield* prepared.forkWork()
							parkedForWait = true
							return { join: Effect.succeed({ [WORKFLOW_PARKED]: true } satisfies WorkflowParked) }
						}),
					parallelFork: (forkInput) =>
						Effect.gen(function* () {
							if (
								!consumedResumedParallel &&
								params.resumedParallel !== undefined &&
								params.resumedParallel.node === forkInput.node &&
								params.resumedParallel.visit === forkInput.visit
							) {
								consumedResumedParallel = true
								return params.resumedParallel.branches
							}
							const nowMs = yield* Clock.currentTimeMillis
							const forkWaitId = nodeVisitKey(forkInput.node, forkInput.visit)
							const storedBranches: Array<StoredPendingParallelBranch> = []
							const inlineBranchIds: Array<string> = []
							const deferredForks: Array<() => Effect.Effect<void>> = []
							const immediateResults: Array<{
								readonly name: string
								readonly result: Result.Result<
									Schema.Json,
									{
										readonly error_type: string
										readonly message: string
										readonly unrecoverable: boolean
									}
								>
								readonly branch_id?: string
							}> = []

							for (const branch of forkInput.branches) {
								if (branch.reused !== undefined) {
									storedBranches.push({
										name: branch.name,
										kind: "reused",
										reused_output: branch.reused,
									})
									immediateResults.push({
										name: branch.name,
										result: Result.succeed(branch.reused),
									})
									continue
								}
								if ("start" in branch.spec) {
									let branchStart = branch.spec.start
									let branchPriorSteps: ReadonlyArray<AutomationRunStep> | undefined
									let childRecoverySourceRunId: string | undefined
									let childRecoveryBranchLeaf:
										| NonNullable<StoredRunRecoverySource["branch"]>
										| undefined
									let reusedFromRecovery:
										| { readonly branchRunId: string; readonly output: Schema.Json }
										| undefined
									if (params.recoverySourceRunId !== undefined) {
										const sourceForkId = workflowForkId(
											params.recoverySourceRunId,
											forkInput.position,
										)
										const sourceHash = yield* Effect.promise(() =>
											sha256Hex(workflowForkBranchId(sourceForkId, branch.index)),
										)
										const sourceBranchRunId = inlineWorkflowRunId(sourceHash)
										const sourceBranchStub = automations.forRun(sourceBranchRunId)
										const sourceBranchMeta = yield* sourceBranchStub.getRun()
										if (sourceBranchMeta !== null && sourceBranchMeta.status === "completed") {
											const sourceOutcome = parseRunOutcome(sourceBranchMeta.outputsJson)
											const sourceDetails = yield* sourceBranchStub.getDetails()
											const sourceProgress = parseRunProgress(sourceDetails.progress_json)
											recordedBranchSteps.set(sourceBranchRunId, sourceProgress.steps)
											reusedFromRecovery = {
												branchRunId: sourceBranchRunId,
												output:
													sourceOutcome?.public_status === "succeeded"
														? { status: "succeeded", result: sourceOutcome.result ?? null }
														: { status: sourceOutcome?.public_status ?? "succeeded" },
											}
										} else if (sourceBranchMeta !== null && sourceBranchMeta.status === "failed") {
											const sourceDetails = yield* sourceBranchStub.getDetails()
											const sourceProgress = parseRunProgress(sourceDetails.progress_json)
											if (params.recoveryBranchLeaf?.branch_id === sourceBranchRunId) {
												branchStart = params.recoveryBranchLeaf.node
												branchPriorSteps = sourceProgress.steps.slice(
													0,
													Math.max(0, params.recoveryBranchLeaf.position - 1),
												)
											} else {
												childRecoverySourceRunId = sourceBranchRunId
												childRecoveryBranchLeaf = params.recoveryBranchLeaf
											}
										}
									}
									if (reusedFromRecovery !== undefined) {
										storedBranches.push({
											name: branch.name,
											kind: "reused",
											run_id: reusedFromRecovery.branchRunId,
											reused_output: reusedFromRecovery.output,
										})
										immediateResults.push({
											name: branch.name,
											branch_id: reusedFromRecovery.branchRunId,
											result: Result.succeed(reusedFromRecovery.output),
										})
										continue
									}
									const forkId = workflowForkId(params.runId, forkInput.position)
									const hash = yield* Effect.promise(() =>
										sha256Hex(workflowForkBranchId(forkId, branch.index)),
									)
									const branchRunId = inlineWorkflowRunId(hash)
									yield* runStub.openForkBranch(branchRunId, forkWaitId)
									inlineBranchIds.push(branchRunId)
									const branchStub = automations.forRun(branchRunId)
									const branchNow = yield* Clock.currentTimeMillis
									const branchTrigger: StoredRunTrigger = {
										...params.trigger,
										parent_run_id: params.runId,
										parent_wait_id: forkWaitId,
										parent_fork_node: forkWaitId,
										parent_branch_name: branch.name,
										parent_join_kind: "parallel",
										is_inline_branch: true,
										root_run_id: params.rootRunId,
										start_node: branchStart,
									}
									const branchInputs = [...(persistedInheritedSteps ?? []), ...recordedSteps]
									yield* branchStub.initRun({
										runId: branchRunId,
										automationId: params.automationId,
										tenantId: params.workspaceId,
										triggerJson: JSON.stringify(branchTrigger),
										graphJson: params.graphJson,
									})
									yield* branchStub.patchDetails({
										automation_version: params.details.revision,
										trigger_type: params.trigger.trigger_type,
										delivery_body: existingDetails.delivery_body,
										delivery_sealed: false,
										delivery_erased: false,
										cancel_requested: false,
										position_json: JSON.stringify({
											public_status: "running",
											execution_deadline: executionDeadline,
										} satisfies StoredRunPosition),
										progress_json: JSON.stringify({
											steps: branchPriorSteps ?? [],
											...(branchInputs.length === 0 ? {} : { inherited_steps: branchInputs }),
										} satisfies StoredRunProgress),
									})
									const branchWork = executeGraphRun({
										runId: branchRunId,
										rootRunId: params.rootRunId,
										automationId: params.automationId,
										workspaceId: params.workspaceId,
										config: params.config,
										details: params.details,
										trigger: branchTrigger,
										graphJson: params.graphJson,
										createdAt: branchNow,
										isInlineBranch: true,
										branchStart,
										inheritedInputs: branchInputs,
										...(branchPriorSteps === undefined ? {} : { priorSteps: branchPriorSteps }),
										...(childRecoverySourceRunId === undefined
											? {}
											: { recoverySourceRunId: childRecoverySourceRunId }),
										...(childRecoveryBranchLeaf === undefined
											? {}
											: { recoveryBranchLeaf: childRecoveryBranchLeaf }),
									}).pipe(
										Effect.ensuring(
											Effect.sync(() => {
												activeRunFibers.delete(branchRunId)
											}),
										),
									)
									deferredForks.push(() =>
										forkBackground(branchWork, scope).pipe(
											Effect.tap((fiber) =>
												Effect.sync(() => {
													activeRunFibers.set(branchRunId, fiber)
												}),
											),
											Effect.asVoid,
										),
									)
									storedBranches.push({
										name: branch.name,
										kind: "inline",
										run_id: branchRunId,
										deadline_at: executionDeadline,
									})
									continue
								}
								if (branch.childError !== undefined) {
									storedBranches.push({
										name: branch.name,
										kind: "child",
										start_error: branch.childError,
									})
									immediateResults.push({
										name: branch.name,
										result: Result.fail(branch.childError),
									})
									continue
								}
								const childRequest = branch.childRequest
								if (childRequest === undefined) {
									const unavailable = {
										error_type: "workflow_child_unavailable",
										message: "The child automation could not be started.",
										unrecoverable: false,
									}
									storedBranches.push({
										name: branch.name,
										kind: "child",
										start_error: unavailable,
									})
									immediateResults.push({
										name: branch.name,
										result: Result.fail(unavailable),
									})
									continue
								}
								const ancestors = [...(params.trigger.ancestors ?? []), params.automationId]
								if (
									ancestors.length > MAX_AUTOMATION_CHILD_DEPTH ||
									ancestors.includes(childRequest.automation_id)
								) {
									const cycleErr = {
										error_type: "workflow_child_cycle_or_depth",
										message:
											"The child automation would repeat an ancestor or exceed the nesting limit.",
										unrecoverable: false,
									}
									storedBranches.push({
										name: branch.name,
										kind: "child",
										start_error: cycleErr,
									})
									immediateResults.push({
										name: branch.name,
										result: Result.fail(cycleErr),
									})
									continue
								}
								const prepared = yield* prepareAndStartRun(
									{
										automation_id: childRequest.automation_id,
										workspace_id: params.workspaceId,
										trigger_type: "manual",
										delivery: { source: "manual", body: childRequest.body },
									},
									{
										parent_run_id: params.runId,
										parent_wait_id: forkWaitId,
										parent_fork_node: forkWaitId,
										parent_branch_name: branch.name,
										parent_join_kind: "parallel",
										ancestors,
									},
								)
								if (prepared.status !== "started") {
									const startErr = {
										error_type: "workflow_child_unavailable",
										message: "The child automation could not be started.",
										unrecoverable: false,
									}
									storedBranches.push({
										name: branch.name,
										kind: "child",
										start_error: startErr,
									})
									immediateResults.push({
										name: branch.name,
										result: Result.fail(startErr),
									})
									continue
								}
								yield* runStub.openForkBranch(prepared.run_id, forkWaitId)
								deferredForks.push(prepared.forkWork)
								storedBranches.push({
									name: branch.name,
									kind: "child",
									run_id: prepared.run_id,
									deadline_at: Math.min(nowMs + childRequest.timeout * 1000, executionDeadline),
								})
							}

							if (deferredForks.length === 0) {
								return immediateResults
							}

							const earliestDeadline = storedBranches.reduce(
								(min, b) =>
									b.deadline_at !== undefined && b.run_id !== undefined && b.kind !== "reused"
										? Math.min(min, b.deadline_at)
										: min,
								executionDeadline,
							)
							const pendingJoin: StoredPendingJoin = {
								kind: "parallel",
								wait_id: forkWaitId,
								fork_node_id: forkWaitId,
								node: forkInput.node,
								visit: forkInput.visit,
								started_at: forkInput.startedAt,
								timeout_round: 0,
								branches: storedBranches,
							}
							yield* patchPosition((cur) => ({
								...cur,
								public_status: "running",
								pending_join: pendingJoin,
								...(inlineBranchIds.length === 0
									? {}
									: { branch_ids: [...new Set([...(cur.branch_ids ?? []), ...inlineBranchIds])] }),
							}))
							yield* runStub.openWait({
								waitId: forkWaitId,
								nodeId: forkInput.node,
								kind: "parallel",
								deadlineAt: earliestDeadline,
							})
							for (const startBranch of deferredForks) {
								yield* startBranch()
							}
							parkedForWait = true
							return { [WORKFLOW_PARKED]: true } satisfies WorkflowParked
						}),
				},
				params.isInlineBranch || params.trigger.parent_run_id !== undefined,
				undefined,
				hydratedInheritedSteps === undefined ? undefined : { inputs: hydratedInheritedSteps },
			)

			if (parkedForWait && outcome.kind === "waiting") {
				return
			}

			const joinedBranchSteps = yield* readInlineBranchSteps(recordedSteps, recordedBranchSteps)
			if (joinedBranchSteps.some((step) => step.stored_output !== undefined)) {
				anyStoredOutputs = true
			}
			const meteredSteps = [...recordedSteps, ...joinedBranchSteps]
			const latestDetails = yield* runStub.getDetails()
			if (latestDetails.cancel_requested || outcome.kind === "cancelled") {
				yield* settleRunOutcome(
					params,
					"cancelled",
					"cancelled",
					{
						public_status: "cancelled",
						...(anyStoredOutputs ? { stored_outputs: true } : {}),
					},
					null,
					{ details: latestDetails },
				)
				return
			}

			if (outcome.kind === "agent") {
				const lastNodeId = outcome.steps.at(-1)?.node ?? graph.start
				const rawNode = graph.nodes[lastNodeId]
				const agentNode = rawNode?.type === "agent" ? rawNode : undefined
				const opened = yield* openAgentSession({
					workspaceId: params.workspaceId,
					automationId: params.automationId,
					runId: params.runId,
					rootRunId: params.rootRunId,
					...(params.isInlineBranch ? { branchId: params.runId } : {}),
					automationName: params.config.name,
					config: params.config,
					details: params.details,
					trigger: params.trigger,
					nodeId: lastNodeId,
					node: agentNode,
					steps: [...(hydratedInheritedSteps ?? []), ...recordedSteps],
					candidateSessionId: SessionId.make(params.trigger.session_id),
				})
				if (!opened.opened) {
					yield* settleRunOutcome(
						params,
						"failed",
						"failed",
						{
							public_status: "failed",
							error: { type: opened.error_type, message: opened.message },
							...(anyStoredOutputs ? { stored_outputs: true } : {}),
						},
						opened.message,
						{
							steps: meteredSteps,
							...(opened.unrecoverable ? { unrecoverableErrorType: opened.error_type } : {}),
						},
					)
					return
				}
				yield* settleRunOutcome(
					params,
					"completed",
					"started",
					{
						public_status: "started",
						session_id: opened.session_id,
						agent: opened.agent,
						...(anyStoredOutputs ? { stored_outputs: true } : {}),
					},
					null,
					{ steps: meteredSteps },
				)
				return
			}

			if (outcome.kind === "completed") {
				yield* settleRunOutcome(
					params,
					"completed",
					"succeeded",
					{
						public_status: "succeeded",
						...(outcome.result === undefined ? {} : { result: outcome.result }),
						...(anyStoredOutputs ? { stored_outputs: true } : {}),
					},
					null,
					{ steps: meteredSteps, details: latestDetails },
				)
				return
			}

			if (outcome.kind === "ended") {
				yield* settleRunOutcome(
					params,
					"completed",
					"skipped",
					{
						public_status: "skipped",
						...(anyStoredOutputs ? { stored_outputs: true } : {}),
					},
					null,
					{ steps: meteredSteps },
				)
				return
			}

			const failureError =
				outcome.kind === "failed"
					? { type: outcome.error_type, message: outcome.message }
					: {
							type: "workflow_runtime_unavailable",
							message: "The workflow could not schedule its wait.",
						}
			yield* settleRunOutcome(
				params,
				"failed",
				"failed",
				{
					public_status: "failed",
					error: failureError,
					...(anyStoredOutputs ? { stored_outputs: true } : {}),
				},
				failureError.message,
				{
					steps: meteredSteps,
					details: latestDetails,
					...(outcome.kind === "failed" && outcome.unrecoverable
						? { unrecoverableErrorType: outcome.error_type }
						: {}),
				},
			)
		}).pipe(
			Effect.catchDefect((defect) =>
				Effect.gen(function* () {
					// The run object's recovery alarm resumes from the last recorded step with bounded retries.
					if (
						isRetryableRpcFailure(defect) &&
						(yield* LocalAutomationRun)?.runId === params.runId
					) {
						yield* Effect.logWarning(
							"Automation run interrupted by a retryable RPC failure",
							params.runId,
						)
						return
					}
					const message = defect instanceof Error ? defect.message : String(defect)
					yield* Effect.logError("AutomationRunExecutor defect", params.runId, defect)
					yield* settleRunOutcome(
						params,
						"failed",
						"failed",
						{
							public_status: "failed",
							error: { type: "workflow_internal_error", message },
						},
						message,
					)
				}),
			),
			Effect.raceFirst(keepRunAlive(params.runId)),
		)

	const executeLightweightGraph = (
		params: ExecuteGraphRunParams,
		rawGraph: LightweightGraph,
		executionDeadline: number,
	): Effect.Effect<void> =>
		Effect.gen(function* () {
			const runStub = automations.forRun(params.runId)
			const autoStub = automations.forAutomation(params.automationId)
			let current: string | null = params.trigger.start_node ?? rawGraph.start
			let stepsCount = 0
			let consumedLightweightWait = false
			while (current !== null && stepsCount < MAX_AUTOMATION_RUN_STEPS) {
				stepsCount += 1
				const details = yield* runStub.getDetails()
				if (details.cancel_requested) {
					yield* settleRunOutcome(
						params,
						"cancelled",
						"cancelled",
						{ public_status: "cancelled" },
						null,
					)
					return
				}
				const node: LightweightNode | undefined = rawGraph.nodes[current]
				if (node === undefined) {
					break
				}
				if (node.type === "end") {
					const result = node.result
					yield* runStub.recordStep({
						nodeId: current,
						status: "completed",
						inputJson: "{}",
						outputJson: JSON.stringify({ node: current, type: "end", exit: null }),
					})
					yield* settleRunOutcome(
						params,
						"completed",
						"succeeded",
						{ public_status: "succeeded", ...(result === undefined ? {} : { result }) },
						null,
					)
					return
				}
				if (node.type === "set_state") {
					const key = node.key ?? ""
					const value = node.value ?? null
					if (key !== "" && !key.startsWith("$checkfu:")) {
						yield* autoStub.setStateValue(key, JSON.stringify(value))
					}
					yield* runStub.recordStep({
						nodeId: current,
						status: "completed",
						inputJson: JSON.stringify({ key, value }),
						outputJson: JSON.stringify({ ok: true }),
					})
					current = node.then?.out ?? null
					continue
				}
				if (node.type === "fork" && node.branches !== undefined) {
					const entries = Object.entries(node.branches)
					for (const [name, branchVal] of entries) {
						const branchId = `${params.runId}:fork:${current}:${name}`
						yield* runStub.openForkBranch(branchId, current)
						yield* runStub.settleForkBranch(branchId, "completed", JSON.stringify(branchVal))
					}
					yield* runStub.recordStep({
						nodeId: current,
						status: "completed",
						inputJson: "{}",
						outputJson: JSON.stringify({ branches: entries.map(([n]) => n) }),
					})
					current = node.then?.out ?? null
					continue
				}
				if (node.type === "wait") {
					if (
						!consumedLightweightWait &&
						params.resumedWait !== undefined &&
						params.resumedWait.node === current
					) {
						consumedLightweightWait = true
						if (params.resumedWait.resolution === "cancelled") {
							yield* settleRunOutcome(
								params,
								"cancelled",
								"cancelled",
								{ public_status: "cancelled" },
								null,
							)
							return
						}
						yield* runStub.recordStep({
							nodeId: current,
							status: "completed",
							inputJson: "{}",
							outputJson: JSON.stringify({ node: current, type: "wait", exit: "out" }),
						})
						current = node.then?.out ?? null
						continue
					}
					const waitId = current
					const seconds = node.for ?? 60
					const nowMs = yield* Clock.currentTimeMillis
					const deadlineAt = Math.min(nowMs + seconds * 1000, executionDeadline)
					const kind: StoredActiveWait["kind"] = node.for !== undefined ? "delay" : "signal"
					const curPos = parseRunPosition(details.position_json)
					yield* runStub.patchDetails({
						position_json: JSON.stringify({
							...curPos,
							public_status: "waiting",
							active_wait: {
								wait_id: waitId,
								node: current,
								kind,
								message: null,
								deadline_at: deadlineAt,
								started_at: nowMs,
							},
						} satisfies StoredRunPosition),
					})
					yield* runStub.openWait({ waitId, nodeId: current, kind, deadlineAt })
					if (!params.isInlineBranch) {
						yield* syncRunListing(
							params.workspaceId,
							params.runId,
							params.automationId,
							params.createdAt,
							params.trigger.trigger_type,
							"waiting",
							false,
						)
						yield* publishWebhookEvent({
							event_id: `evt_${params.runId}_waiting_${waitId}`,
							event_type: "automation_run.waiting",
							resource_type: "automation_run",
							resource_id: params.runId,
							workspace_id: params.workspaceId,
							automation_id: params.automationId,
						})
					}
					return
				}
				break
			}
			yield* settleRunOutcome(
				params,
				"completed",
				"succeeded",
				{ public_status: "succeeded" },
				null,
			)
		})

	const settleRunOutcome = (
		params: {
			readonly runId: string
			readonly automationId: AutomationId
			readonly workspaceId: WorkspaceId
			readonly trigger: StoredRunTrigger
			readonly createdAt: number
			readonly isInlineBranch: boolean
		},
		doStatus: AutomationRunFinish["status"],
		publicStatus: AutomationRunSettlement["public_status"],
		outcome: StoredRunOutcome,
		error: string | null,
		metaOptions?: {
			readonly steps?: ReadonlyArray<AutomationRunStep>
			readonly unrecoverableErrorType?: string
			/** the run's details, when its drive has just read them */
			readonly details?: AutomationRunDetailsRecord
		},
	) =>
		Effect.gen(function* () {
			const runStub = automations.forRun(params.runId)
			const details = metaOptions?.details ?? (yield* runStub.getDetails())
			const pos = parseRunPosition(details.position_json)
			if (!params.isInlineBranch && doStatus === "completed" && pos.session_cursors !== undefined) {
				const autoStub = automations.forAutomation(params.automationId)
				for (const [cursorKey, position] of Object.entries(pos.session_cursors)) {
					yield* autoStub.setSessionCursor(cursorKey, JSON.stringify(position))
				}
			}
			const meteredSteps = metaOptions?.steps
			const settlement: AutomationRunSettlement = {
				public_status: publicStatus,
				...(meteredSteps === undefined
					? {}
					: {
							usage: {
								steps: Math.max(1, meteredSteps.length),
								tool_calls: meteredSteps.reduce((total, step) => total + (step.tool_calls ?? 0), 0),
							},
						}),
				...(metaOptions?.unrecoverableErrorType === undefined
					? {}
					: { pause_reason: metaOptions.unrecoverableErrorType }),
			}
			const { session_cursors: _settled, ...settledPos } = pos
			const ended = yield* runStub.endRun({
				status: doStatus,
				outputsJson: JSON.stringify(outcome),
				error,
				positionJson: JSON.stringify({
					...settledPos,
					active_wait: null,
					pending_join: null,
					active_session: null,
					active_batch: null,
					public_status: publicStatus,
				} satisfies StoredRunPosition),
				settlement,
			})
			if (ended) {
				yield* settleNow({ ...params, status: doStatus, outcome }, settlement)
			}
			return ended
		})

	interface EndedRun {
		readonly runId: string
		readonly automationId: AutomationId
		readonly workspaceId: WorkspaceId
		readonly trigger: StoredRunTrigger
		readonly createdAt: number
		readonly isInlineBranch: boolean
		readonly status: AutomationRunFinish["status"]
		readonly outcome: StoredRunOutcome
	}

	// The run has ended whatever becomes of its settlement, which the run object's alarm delivers
	// again when this does not get through.
	const settleNow = (run: EndedRun, settlement: AutomationRunSettlement) =>
		deliverSettlement(run, settlement).pipe(
			Effect.andThen(automations.forRun(run.runId).settled()),
			Effect.catchDefect((defect) =>
				Effect.logWarning("Automation run not settled yet", run.runId, defect),
			),
		)

	// Each step can be repeated: a slot is released once, and events and joins are named by the run.
	const deliverSettlement = (run: EndedRun, settlement: AutomationRunSettlement) =>
		Effect.gen(function* () {
			const { public_status: publicStatus, pause_reason: pauseReason, usage } = settlement
			const { outcome } = run
			if (!run.isInlineBranch) {
				const autoStub = automations.forAutomation(run.automationId)
				// An object still on the release before this one answers nothing. A run that pauses it is
				// settled again until it is new, so its steps are left out instead of counted each time.
				const released: boolean | undefined = yield* autoStub.releaseRun(run.runId, run.status)
				const counts = publicStatus === "started" || publicStatus === "skipped"
				if ((released ?? pauseReason === undefined) && (usage !== undefined || counts)) {
					yield* patchAutomationStats(autoStub, (cur) => ({
						...cur,
						started_count: cur.started_count + (publicStatus === "started" ? 1 : 0),
						skipped_count: cur.skipped_count + (publicStatus === "skipped" ? 1 : 0),
						...(usage === undefined
							? {}
							: { workflow_usage: addRunUsage(cur.workflow_usage, usage) }),
					}))
				}
				yield* recordRunListing(
					run.workspaceId,
					run.runId,
					run.automationId,
					run.createdAt,
					run.trigger.trigger_type,
					publicStatus,
					publicStatus === "failed",
				)
				const eventType =
					publicStatus === "started"
						? "automation_run.succeeded"
						: (`automation_run.${publicStatus}` as const)
				yield* publishWebhook({
					event_id: `evt_${run.runId}_${eventType.slice("automation_run.".length)}`,
					event_type: eventType,
					resource_type: "automation_run",
					resource_id: run.runId,
					workspace_id: run.workspaceId,
					automation_id: run.automationId,
				})
				const occurredAt = yield* Clock.currentTimeMillis
				// Other Automations that follow this run's outcome start in the background.
				yield* forkBackground(
					dispatchPlatformEvent({
						workspaceId: run.workspaceId,
						eventId: `evt_${run.runId}_${eventType}`,
						eventType,
						resourceId: run.runId,
						resourceType: "automation_run",
						occurredAt,
						automationId: run.automationId,
					}).pipe(Effect.catchCause((cause) => Effect.logError("Run event not dispatched", cause))),
					scope,
				)
			}
			yield* notifyParentOfSettlement(run.runId, run.trigger, {
				status: publicStatus,
				...(outcome.result === undefined ? {} : { result: outcome.result }),
				...(outcome.error?.message === undefined ? {} : { error: outcome.error.message }),
				// An inline path fails its join with its own error, as a step of the parent would.
				...(run.isInlineBranch && outcome.error?.type !== undefined
					? { error_type: outcome.error.type }
					: {}),
				...(run.isInlineBranch && pauseReason !== undefined ? { unrecoverable: true } : {}),
			})
			// Last, so that an Automation object still on the release before this one, which cannot pause
			// itself, holds back neither the parent nor the webhooks. The run object's alarm asks again.
			if (
				!run.isInlineBranch &&
				pauseReason !== undefined &&
				(yield* automations.forAutomation(run.automationId).pauseAfterRun(run.runId, pauseReason))
			) {
				yield* publishWebhook({
					event_id: `evt_automation_${run.automationId}_paused_${run.runId}`,
					event_type: "automation.paused",
					resource_type: "automation",
					resource_id: run.automationId,
					workspace_id: run.workspaceId,
					automation_id: run.automationId,
				})
			}
		})

	const settleRun: AutomationRunExecutorService["settleRun"] = ({ runId, settlement }) =>
		Effect.gen(function* () {
			const meta = yield* automations.forRun(runId).getRun()
			const trigger = meta === null ? null : parseRunTrigger(meta.triggerJson)
			const outcome = meta === null ? null : parseRunOutcome(meta.outputsJson)
			if (
				meta === null ||
				trigger === null ||
				outcome === null ||
				(meta.status !== "completed" && meta.status !== "failed" && meta.status !== "cancelled")
			) {
				return
			}
			yield* deliverSettlement(
				{
					runId,
					automationId: AutomationId.make(meta.automationId),
					workspaceId: WorkspaceId.make(meta.tenantId),
					trigger,
					createdAt: meta.createdAt,
					isInlineBranch: trigger.is_inline_branch === true || runId.startsWith("wfbranch_"),
					status: meta.status,
					outcome,
				},
				settlement,
			)
		})

	interface StartRunInternalExtra {
		readonly rerun_of?: number
		readonly parent_run_id?: string
		readonly parent_wait_id?: string
		readonly parent_fork_node?: string
		readonly parent_branch_name?: string
		readonly parent_join_kind?: "child" | "parallel" | "each_child"
		readonly ancestors?: ReadonlyArray<string>
		readonly recovery?: StoredRunRecoverySource
		readonly priorSteps?: ReadonlyArray<AutomationRunStep>
		readonly overrideGraphJson?: string
		readonly overrideRevision?: number
		readonly scheduled_at?: number | null
	}

	type PreparedStartRunResult =
		| Exclude<StartAutomationRunResult, { readonly status: "started" }>
		| {
				readonly status: "started"
				readonly run_id: string
				readonly run_number: number
				readonly forkWork: () => Effect.Effect<void>
		  }

	// A start cut between its admission and its run object leaves a slot that nothing gives back. An
	// automation object still on the release before this one names no runs to check.
	const releaseEndedRuns = (
		autoStub: AutomationStub,
		runIds: ReadonlyArray<string> | undefined = [],
	) =>
		Effect.map(
			Effect.forEach(
				runIds,
				(runId) =>
					Effect.gen(function* () {
						const meta = yield* automations.forRun(runId).getRun()
						return meta === null
							? yield* autoStub.releaseRun(runId, "unstarted")
							: meta.status === "running" || meta.status === "waiting"
								? false
								: yield* autoStub.releaseRun(runId, meta.status)
					}),
				{ concurrency: 8 },
			),
			(released) => released.includes(true),
		)

	const prepareAndStartRun = (
		input: StartAutomationRunInput,
		extra?: StartRunInternalExtra,
	): Effect.Effect<PreparedStartRunResult> => {
		const autoStub = automations.forAutomation(input.automation_id)
		// the admitted run, until its run object holds it: nothing else would give its slot back
		let unheldRunId: string | undefined
		return Effect.gen(function* () {
			const config = yield* autoStub.getConfig()
			if (config === null || config.tenantId !== input.workspace_id) {
				return { status: "not_found" as const }
			}
			if (config.status === "archived") {
				return { status: "archived" as const }
			}
			const allowPaused = input.trigger_type === "manual" || input.trigger_type === "replay"
			if (config.status === "paused" && !allowPaused) {
				return { status: "paused" as const }
			}
			if (yield* tenants.workspacePaused(input.workspace_id)) {
				return { status: "workspace_paused" as const }
			}
			const saved = yield* autoStub.getDetails()
			const pin = saved.agent_profile
				? (yield* tenants
						.forTenant(input.workspace_id)
						.agentProfiles(input.workspace_id, saved.agent_id, saved.agent_profile))[0]
				: undefined
			const details = saved.agent_profile ? { ...saved, agent_version: pin?.version ?? 0 } : saved
			const nowMs = yield* Clock.currentTimeMillis
			if (input.run_id !== undefined) {
				const existingRun = yield* automations.forRun(input.run_id).getRun()
				if (existingRun !== null) {
					return { status: "duplicate" as const, run_id: input.run_id }
				}
			}
			const scheduledAt = input.scheduled_at
			const attempt =
				input.trigger_type === "platform" && input.slot_id !== null && input.slot_id !== undefined
					? (input.platformAttempt ?? (yield* nextUuid()))
					: undefined
			const request = {
				...(attempt === undefined ? {} : { platformAttempt: attempt }),
				...(input.run_id === undefined ? {} : { runId: input.run_id }),
				slotId:
					scheduledAt === undefined
						? (input.slot_id ?? null)
						: deterministicScheduleSlotId(input.automation_id, scheduledAt),
				...(allowPaused ? { allowPaused: true } : {}),
			}
			const admit = autoStub.admitRun(request)
			// A lost response can only reclaim this attempt’s own admission.
			const admitOnce = attempt === undefined ? admit : admit.pipe(Effect.catchDefect(() => admit))
			let admission = yield* admitOnce
			if (
				!admission.admitted &&
				admission.reason === "at_capacity" &&
				(yield* releaseEndedRuns(autoStub, admission.unchecked))
			) {
				admission = yield* admitOnce
			}
			// The run that holds the slot may not exist: its start is still making it, or was cut.
			if (
				!admission.admitted &&
				admission.reason === "duplicate" &&
				admission.admittedAt !== undefined &&
				(yield* automations.forRun(admission.runId).getRun()) === null
			) {
				if (nowMs - admission.admittedAt >= ADMISSION_CHECK_INTERVAL_MS) {
					admission = yield* autoStub.admitRun({ ...request, cutAdmittedAt: admission.admittedAt })
				}
				if (!admission.admitted && admission.reason === "duplicate") {
					return { status: "starting" as const, retry_at_ms: nowMs + 5000 }
				}
			}
			if (!admission.admitted) {
				if (admission.reason === "paused") {
					return { status: "paused" as const }
				}
				if (admission.reason === "duplicate") {
					return { status: "duplicate" as const, run_id: admission.runId }
				}
				return { status: "at_capacity" as const, retry_at_ms: nowMs + 5000 }
			}
			const runId = admission.runId
			if (
				(input.platformAttempt !== undefined || admission.restarted === true) &&
				(yield* automations.forRun(runId).getRun()) !== null
			) {
				return { status: "duplicate" as const, run_id: runId }
			}
			unheldRunId = runId
			const runNumber = admission.runNumber ?? details.runs_count + 1

			let sourceDelivery = runDeliveryFromInput(input)
			let priorSteps = extra?.priorSteps
			let rerunOf = extra?.rerun_of
			let graphJson = extra?.overrideGraphJson ?? config.graphJson
			let revision = extra?.overrideRevision ?? details.revision

			if (input.resume_from_run_id !== undefined) {
				const sourceStub = automations.forRun(input.resume_from_run_id)
				const sourceMeta = yield* sourceStub.getRun()
				const sourceDetails = yield* sourceStub.getDetails()
				if (sourceMeta !== null) {
					const sourceTrigger = parseRunTrigger(sourceMeta.triggerJson)
					if (sourceTrigger !== null) {
						if (extra?.recovery === undefined) {
							rerunOf ??= sourceTrigger.run
						}
						if (
							sourceDelivery === undefined &&
							!sourceDetails.delivery_erased &&
							sourceTrigger.delivery !== undefined
						) {
							sourceDelivery = sourceTrigger.delivery
						}
					}
					if (extra?.recovery !== undefined && priorSteps === undefined) {
						const srcProgress = parseRunProgress(sourceDetails.progress_json)
						priorSteps = srcProgress.steps.slice(0, Math.max(0, extra.recovery.position - 1))
						graphJson = sourceMeta.graphJson
						revision = sourceDetails.automation_version
					}
				}
			}

			if (admission.runNumber === undefined) {
				yield* autoStub.patchDetails({ runs_count: runNumber })
			}
			yield* patchAutomationStats(autoStub, (cur) => ({ ...cur, last_run_at: nowMs }))

			const sessionId = sessionIdOfNextRun(input.automation_id, runNumber - 1)
			const storedTrigger: StoredRunTrigger = {
				run: runNumber,
				automation_name: config.name,
				automation_revision: revision,
				trigger_type: input.trigger_type,
				scheduled_at:
					extra?.scheduled_at ?? scheduledAt ?? (input.trigger_type === "schedule" ? nowMs : null),
				...(sourceDelivery === undefined ? {} : { delivery: sourceDelivery }),
				...(input.trigger_payload === undefined ? {} : { trigger_payload: input.trigger_payload }),
				session_id: sessionId,
				agent_id: details.agent_id === "" ? null : details.agent_id,
				agent_version: details.agent_version > 0 ? details.agent_version : null,
				environment_id: details.environment_id === "" ? null : details.environment_id,
				text: details.text === "" ? null : details.text,
				...(details.session_inputs_json !== "" && details.session_inputs_json !== "{}"
					? { session_inputs: details.session_inputs_json }
					: {}),
				...(rerunOf === undefined ? {} : { rerun_of: rerunOf }),
				...(extra?.parent_run_id === undefined ? {} : { parent_run_id: extra.parent_run_id }),
				...(extra?.parent_wait_id === undefined ? {} : { parent_wait_id: extra.parent_wait_id }),
				...(extra?.parent_fork_node === undefined
					? {}
					: { parent_fork_node: extra.parent_fork_node }),
				...(extra?.parent_branch_name === undefined
					? {}
					: { parent_branch_name: extra.parent_branch_name }),
				...(extra?.parent_join_kind === undefined
					? {}
					: { parent_join_kind: extra.parent_join_kind }),
				...(extra?.ancestors === undefined ? {} : { ancestors: extra.ancestors }),
				...(input.start_node === undefined ? {} : { start_node: input.start_node }),
				...(extra?.recovery === undefined ? {} : { recovery: extra.recovery }),
				...(input.platform_origin === undefined ? {} : { platform_origin: input.platform_origin }),
			}

			const runStub = automations.forRun(runId)
			const normalDeadline = yield* AutomationRunDeadline
			const deadlineSeconds = workflowRunDeadlineSeconds(graphJson || undefined, normalDeadline)
			const meta = yield* runStub.initRun({
				runId,
				automationId: input.automation_id,
				tenantId: input.workspace_id,
				triggerJson: JSON.stringify(storedTrigger),
				graphJson,
			})
			unheldRunId = undefined
			yield* runStub.patchDetails({
				automation_version: revision,
				trigger_type: input.trigger_type,
				delivery_body: sourceDelivery === undefined ? null : JSON.stringify(sourceDelivery),
				delivery_sealed: false,
				delivery_erased: false,
				cancel_requested: false,
				position_json: JSON.stringify({
					public_status: "queued",
					execution_deadline: nowMs + deadlineSeconds * 1000,
				} satisfies StoredRunPosition),
				progress_json: JSON.stringify({
					steps: [],
					...(priorSteps === undefined || priorSteps.length === 0
						? {}
						: { inherited_steps: priorSteps }),
				} satisfies StoredRunProgress),
				...(input.resume_from_run_id === undefined
					? {}
					: {
							recovery_json: JSON.stringify({
								source_run_id: input.resume_from_run_id,
							} satisfies StoredRunRecoveryMeta),
						}),
			})
			yield* syncRunListing(
				input.workspace_id,
				runId,
				input.automation_id,
				meta.createdAt,
				input.trigger_type,
				"queued",
				false,
			)

			const work = executeGraphRun({
				runId,
				rootRunId: runId,
				automationId: input.automation_id,
				workspaceId: input.workspace_id,
				config,
				details,
				trigger: storedTrigger,
				graphJson,
				createdAt: meta.createdAt,
				isInlineBranch: false,
				...(priorSteps === undefined ? {} : { priorSteps }),
				...(extra?.recovery?.branch === undefined
					? {}
					: {
							recoverySourceRunId: extra.recovery.run_id,
							recoveryBranchLeaf: extra.recovery.branch,
						}),
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						activeRunFibers.delete(runId)
					}),
				),
			)

			// A plain start rings its run object's alarm, which drives the run in pieces; a run its
			// object cannot drive so is driven here.
			const forkWork = () =>
				Effect.gen(function* () {
					if (
						priorSteps === undefined &&
						extra?.recovery === undefined &&
						(yield* automations.forRun(runId).armDrive(0))
					) {
						return
					}
					activeRunFibers.set(runId, yield* forkBackground(work, scope))
				})

			return { status: "started" as const, run_id: runId, run_number: runNumber, forkWork }
		}).pipe(
			Effect.onError(() =>
				unheldRunId === undefined
					? Effect.void
					: Effect.ignoreCause(autoStub.releaseRun(unheldRunId, "unstarted")),
			),
		)
	}

	const startRunInternal = (
		input: StartAutomationRunInput,
		extra?: StartRunInternalExtra,
	): Effect.Effect<StartAutomationRunResult> =>
		Effect.gen(function* () {
			const prepared = yield* prepareAndStartRun(input, extra)
			if (prepared.status !== "started") {
				return prepared
			}
			yield* prepared.forkWork()
			return {
				status: "started" as const,
				run_id: prepared.run_id,
				run_number: prepared.run_number,
			}
		})

	const startRun: AutomationRunExecutorService["startRun"] = (input) => startRunInternal(input)

	const fireMcpEvent: AutomationRunExecutorService["fireMcpEvent"] = (input) =>
		Effect.gen(function* () {
			const autoStub = automations.forAutomation(input.automation_id)
			const config = yield* autoStub.getConfig()
			if (
				config === null ||
				config.tenantId !== input.workspace_id ||
				config.status === "archived"
			) {
				return { status: "not_found" as const }
			}
			if (config.status === "paused") {
				return { status: "conflict" as const }
			}
			const existingFirings = yield* autoStub.listMcpEventFirings(input.subscription_id, 500)
			const duplicate = existingFirings.find((f) => f.firing_id === input.receipt_id)
			if (duplicate !== undefined) {
				return { status: "fired" as const, run_id: duplicate.run_id }
			}
			const started = yield* startRunInternal({
				automation_id: input.automation_id,
				workspace_id: input.workspace_id,
				trigger_type: "mcp",
				delivery: input.delivery,
			})
			if (started.status === "not_found" || started.status === "archived") {
				return { status: "not_found" as const }
			}
			if (started.status === "paused" || started.status === "workspace_paused") {
				return { status: "conflict" as const }
			}
			if (started.status === "at_capacity" || started.status === "starting") {
				return { status: "rate_limited" as const, retry_at_ms: started.retry_at_ms }
			}
			yield* autoStub.recordMcpEventFiring({
				firing_id: input.receipt_id,
				subscription_id: input.subscription_id,
				event_id: input.delivery_digest,
				run_id: started.run_id,
				payload_json: JSON.stringify(input.delivery),
				status: "fired",
			})
			return { status: "fired" as const, run_id: started.run_id }
		})

	const resumeAfterWaitInternal = (input: {
		readonly runId: string
		readonly waitId: string
		readonly resolution: string
		readonly timedOut: boolean
		readonly awaitCancellation?: boolean
	}): Effect.Effect<void> =>
		Effect.gen(function* () {
			const runStub = automations.forRun(input.runId)
			const meta = yield* runStub.getRun()
			if (
				meta === null ||
				meta.status === "completed" ||
				meta.status === "failed" ||
				meta.status === "cancelled"
			) {
				return
			}
			const details = yield* runStub.getDetails()
			const position = parseRunPosition(details.position_json)
			const progress = parseRunProgress(details.progress_json)
			const trigger = parseRunTrigger(meta.triggerJson)
			const autoStub = automations.forAutomation(meta.automationId)
			const config = yield* autoStub.getConfig()
			const autoDetails = runDefaults(yield* autoStub.getDetails(), trigger)
			if (trigger === null || config === null) {
				return
			}
			const isInlineBranch =
				trigger.is_inline_branch === true || input.runId.startsWith("wfbranch_")
			const rootRunId = trigger.root_run_id ?? input.runId

			const activeWait = position.active_wait
			if (activeWait !== undefined && activeWait !== null && activeWait.wait_id === input.waitId) {
				const resolution: WaitResolution = isWaitResolution(input.resolution)
					? input.resolution
					: input.timedOut
						? activeWait.kind === "delay"
							? "elapsed"
							: "timed_out"
						: "received"
				const resumeWork = executeGraphRun({
					runId: input.runId,
					rootRunId,
					automationId: AutomationId.make(meta.automationId),
					workspaceId: WorkspaceId.make(meta.tenantId),
					config,
					details: autoDetails,
					trigger: { ...trigger, start_node: activeWait.node },
					graphJson: meta.graphJson,
					createdAt: meta.createdAt,
					isInlineBranch,
					...(progress.inherited_steps === undefined
						? {}
						: { inheritedInputs: progress.inherited_steps }),
					resumedWait: {
						waitId: activeWait.wait_id,
						node: activeWait.node,
						visit: activeWait.visit ?? 1,
						resolution,
						...(activeWait.started_at === undefined ? {} : { startedAt: activeWait.started_at }),
						...(activeWait.guard === undefined ? {} : { guard: activeWait.guard }),
					},
				}).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							activeRunFibers.delete(input.runId)
						}),
					),
				)
				const fiber = yield* forkBackground(resumeWork, scope)
				activeRunFibers.set(input.runId, fiber)
				if (input.awaitCancellation === true) {
					yield* Fiber.await(fiber).pipe(Effect.ignore)
				}
				return
			}

			const pendingJoin = position.pending_join
			if (
				pendingJoin === undefined ||
				pendingJoin === null ||
				pendingJoin.wait_id !== input.waitId ||
				input.resolution === "cancelled"
			) {
				return
			}

			if (pendingJoin.kind === "child") {
				if (input.timedOut) {
					yield* requestCancel(pendingJoin.child_run_id).pipe(Effect.ignore)
				}
				const childOutcome = input.timedOut
					? ({ status: "cancelled" } satisfies ChildRunOutcome)
					: yield* readChildRunOutcome(pendingJoin.child_run_id)
				const result = childOutcomeToResult(pendingJoin.child_run_id, childOutcome, input.timedOut)
				yield* runStub.patchDetails({
					position_json: JSON.stringify({
						...position,
						pending_join: null,
						public_status: "running",
					} satisfies StoredRunPosition),
				})
				const resumeWork = executeGraphRun({
					runId: input.runId,
					rootRunId,
					automationId: AutomationId.make(meta.automationId),
					workspaceId: WorkspaceId.make(meta.tenantId),
					config,
					details: autoDetails,
					trigger: { ...trigger, start_node: pendingJoin.node },
					graphJson: meta.graphJson,
					createdAt: meta.createdAt,
					isInlineBranch,
					...(progress.inherited_steps === undefined
						? {}
						: { inheritedInputs: progress.inherited_steps }),
					resumedChild: {
						node: pendingJoin.node,
						visit: pendingJoin.visit,
						startedAt: pendingJoin.started_at,
						result,
					},
				}).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							activeRunFibers.delete(input.runId)
						}),
					),
				)
				const fiber = yield* forkBackground(resumeWork, scope)
				activeRunFibers.set(input.runId, fiber)
				return
			}

			if (pendingJoin.kind === "each_child") {
				if (input.timedOut) {
					yield* requestCancel(pendingJoin.child_run_id).pipe(Effect.ignore)
				}
				const childOutcome = input.timedOut
					? ({ status: "cancelled" } satisfies ChildRunOutcome)
					: yield* readChildRunOutcome(pendingJoin.child_run_id)
				const currentChildRes = childOutcomeToResult(
					pendingJoin.child_run_id,
					childOutcome,
					input.timedOut,
				)
				const currentResult = Result.isSuccess(currentChildRes)
					? Result.succeed({ output: currentChildRes.success })
					: Result.fail(currentChildRes.failure)
				const priorItems = pendingJoin.prior_items.map((item) =>
					item.ok
						? Result.succeed({ output: item.output })
						: Result.fail({
								error_type: item.error_type,
								message: item.message,
								unrecoverable: item.unrecoverable,
							}),
				)
				yield* runStub.patchDetails({
					position_json: JSON.stringify({
						...position,
						pending_join: null,
						public_status: "running",
					} satisfies StoredRunPosition),
				})
				const resumeWork = executeGraphRun({
					runId: input.runId,
					rootRunId,
					automationId: AutomationId.make(meta.automationId),
					workspaceId: WorkspaceId.make(meta.tenantId),
					config,
					details: autoDetails,
					trigger: { ...trigger, start_node: pendingJoin.node },
					graphJson: meta.graphJson,
					createdAt: meta.createdAt,
					isInlineBranch,
					...(progress.inherited_steps === undefined
						? {}
						: { inheritedInputs: progress.inherited_steps }),
					resumedEachChild: {
						node: pendingJoin.node,
						visit: pendingJoin.visit,
						startedAt: pendingJoin.started_at,
						itemIndex: pendingJoin.item_index,
						priorItems,
						currentResult,
					},
				}).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							activeRunFibers.delete(input.runId)
						}),
					),
				)
				const fiber = yield* forkBackground(resumeWork, scope)
				activeRunFibers.set(input.runId, fiber)
				return
			}

			// Parallel fork join resumption (and per-branch timeout handling).
			const nowMs = yield* Clock.currentTimeMillis
			const executionDeadline = position.execution_deadline
			let forkRows = yield* runStub.listForkBranches(pendingJoin.fork_node_id)
			let rowByBranchId = new Map(forkRows.map((r) => [r.branchId, r] as const))

			if (input.timedOut) {
				for (const branch of pendingJoin.branches) {
					if (branch.kind === "reused" || branch.run_id === undefined) {
						continue
					}
					const row = rowByBranchId.get(branch.run_id)
					if (row === undefined || row.status !== "running") {
						continue
					}
					const runExpired = executionDeadline !== undefined && nowMs >= executionDeadline
					const branchExpired = branch.deadline_at !== undefined && nowMs >= branch.deadline_at
					if (runExpired || branchExpired) {
						yield* requestCancel(branch.run_id).pipe(Effect.ignore)
						yield* runStub
							.settleForkBranch(
								branch.run_id,
								"failed",
								JSON.stringify({
									status: "failed",
									error_type:
										branch.kind === "child"
											? "workflow_child_timeout"
											: "workflow_branch_incomplete",
									error:
										branch.kind === "child"
											? `Child run ${branch.run_id} did not finish before the deadline.`
											: "The branch did not finish.",
									unrecoverable: false,
								} satisfies ChildRunOutcome),
							)
							.pipe(Effect.ignore)
					}
				}
				forkRows = yield* runStub.listForkBranches(pendingJoin.fork_node_id)
				rowByBranchId = new Map(forkRows.map((r) => [r.branchId, r] as const))
				const stillRunning = pendingJoin.branches.filter((b) => {
					if (b.kind === "reused" || b.run_id === undefined) {
						return false
					}
					return rowByBranchId.get(b.run_id)?.status === "running"
				})
				if (stillRunning.length > 0) {
					const nextRound = pendingJoin.timeout_round + 1
					const nextWaitId = `${pendingJoin.fork_node_id}:t${nextRound}`
					const nextDeadline = stillRunning.reduce(
						(min, b) => (b.deadline_at !== undefined ? Math.min(min, b.deadline_at) : min),
						executionDeadline ?? nowMs + 60_000,
					)
					yield* runStub.patchDetails({
						position_json: JSON.stringify({
							...position,
							pending_join: {
								...pendingJoin,
								wait_id: nextWaitId,
								timeout_round: nextRound,
							},
						} satisfies StoredRunPosition),
					})
					yield* runStub.openWait({
						waitId: nextWaitId,
						nodeId: pendingJoin.node,
						kind: "parallel",
						deadlineAt: nextDeadline,
					})
					const rechecked = yield* runStub.listForkBranches(pendingJoin.fork_node_id)
					if (rechecked.some((r) => r.status === "running")) {
						return
					}
					const won = yield* runStub.resolveWait(
						nextWaitId,
						JSON.stringify({ resolution: "settled" }),
					)
					if (!won) {
						return
					}
					forkRows = rechecked
					rowByBranchId = new Map(forkRows.map((r) => [r.branchId, r] as const))
				}
			}

			const refreshedPosition = parseRunPosition((yield* runStub.getDetails()).position_json)
			yield* runStub.patchDetails({
				position_json: JSON.stringify({
					...refreshedPosition,
					pending_join: null,
					public_status: "running",
				} satisfies StoredRunPosition),
			})

			const branchStepsMap: Record<string, ReadonlyArray<AutomationRunStep>> = {}
			const reusedBranchesMap: Record<string, Schema.Json> = {}
			const resumedBranches: Array<{
				readonly name: string
				readonly result: Result.Result<
					Schema.Json,
					{ readonly error_type: string; readonly message: string; readonly unrecoverable: boolean }
				>
				readonly branch_id?: string
			}> = []

			for (const branch of pendingJoin.branches) {
				if (branch.kind === "reused") {
					const reusedOutput = branch.reused_output ?? null
					reusedBranchesMap[branch.name] = reusedOutput
					resumedBranches.push({
						name: branch.name,
						...(branch.run_id === undefined ? {} : { branch_id: branch.run_id }),
						result: Result.succeed(reusedOutput),
					})
					continue
				}
				if (branch.start_error !== undefined || branch.run_id === undefined) {
					resumedBranches.push({
						name: branch.name,
						result: Result.fail(
							branch.start_error ?? {
								error_type: "workflow_child_unavailable",
								message: "The child automation could not be started.",
								unrecoverable: false,
							},
						),
					})
					continue
				}
				const row = rowByBranchId.get(branch.run_id)
				const parsedOutcome =
					row?.outputJson === undefined || row.outputJson === null
						? undefined
						: Option.getOrUndefined(decodeChildRunOutcomeJson(row.outputJson))
				const outcome = parsedOutcome ?? (yield* readChildRunOutcome(branch.run_id))
				if (branch.kind === "inline") {
					const branchDetails = yield* automations.forRun(branch.run_id).getDetails()
					const branchProgress = parseRunProgress(branchDetails.progress_json)
					branchStepsMap[branch.run_id] = branchProgress.steps
					resumedBranches.push({
						name: branch.name,
						branch_id: branch.run_id,
						result: inlineOutcomeToResult(outcome),
					})
				} else {
					resumedBranches.push({
						name: branch.name,
						result: childOutcomeToResult(branch.run_id, outcome, false),
					})
				}
			}

			const resumeWork = executeGraphRun({
				runId: input.runId,
				rootRunId,
				automationId: AutomationId.make(meta.automationId),
				workspaceId: WorkspaceId.make(meta.tenantId),
				config,
				details: autoDetails,
				trigger: { ...trigger, start_node: pendingJoin.node },
				graphJson: meta.graphJson,
				createdAt: meta.createdAt,
				isInlineBranch,
				...(progress.inherited_steps === undefined
					? {}
					: { inheritedInputs: progress.inherited_steps }),
				resumedParallel: {
					node: pendingJoin.node,
					visit: pendingJoin.visit,
					startedAt: pendingJoin.started_at,
					...(Object.keys(reusedBranchesMap).length === 0
						? {}
						: { reusedBranches: reusedBranchesMap }),
					branches: resumedBranches,
				},
				...(Object.keys(branchStepsMap).length === 0 ? {} : { resumedBranchSteps: branchStepsMap }),
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						activeRunFibers.delete(input.runId)
					}),
				),
			)
			const fiber = yield* forkBackground(resumeWork, scope)
			activeRunFibers.set(input.runId, fiber)
		})

	const resumeAfterWait: AutomationRunExecutorService["resumeAfterWait"] = (input) =>
		resumeAfterWaitInternal(input)

	// The run's recovery alarm calls this when the executor fell silent while an action was in
	// flight, as after a Worker crash. The run resumes at that node with its recorded steps.
	const resumeInterruptedRun: AutomationRunExecutorService["resumeInterruptedRun"] = ({ runId }) =>
		Effect.gen(function* () {
			// driven here only while its drive keeps beating; a silent one (its request's time ran
			// out) is left as it is, and the run is driven again
			const beat = runBeats.get(runId)
			if (
				beat !== undefined &&
				(yield* Clock.currentTimeMillis) - beat.at < RECOVERY_TICK_INTERVAL_MS
			) {
				return
			}
			const resume = yield* continueRun(runId, { fresh: false, recovering: true })
			if (resume !== undefined) {
				const work = executeGraphRun(resume.params).pipe(
					Effect.ensuring(Effect.sync(() => activeRunFibers.delete(runId))),
				)
				activeRunFibers.set(runId, yield* forkBackground(work, scope))
			}
		})

	// The run's recovery alarm calls this once its strikes have failed the run, which no drive is
	// left to settle.
	const settleExhaustedRun: AutomationRunExecutorService["settleExhaustedRun"] = ({ runId }) =>
		Effect.gen(function* () {
			const meta = yield* automations.forRun(runId).getRun()
			if (
				meta === null ||
				meta.status !== "failed" ||
				meta.error !== RECOVERY_STRIKE_EXHAUSTED_MESSAGE
			) {
				return
			}
			const trigger = parseRunTrigger(meta.triggerJson)
			if (trigger === null) {
				return
			}
			yield* settleRunOutcome(
				{
					runId,
					automationId: AutomationId.make(meta.automationId),
					workspaceId: WorkspaceId.make(meta.tenantId),
					trigger,
					createdAt: meta.createdAt,
					isInlineBranch: trigger.is_inline_branch === true || runId.startsWith("wfbranch_"),
				},
				"failed",
				"failed",
				{
					public_status: "failed",
					error: { type: "recovery_exhausted", message: RECOVERY_STRIKE_EXHAUSTED_MESSAGE },
				},
				RECOVERY_STRIKE_EXHAUSTED_MESSAGE,
			)
		})

	// One piece of a run, driven inside its run object's alarm: the run goes on until it ends, parks
	// on a wait, or parks on an agent's turn, which rings the alarm again.
	const drivePiece: AutomationRunExecutorService["drivePiece"] = ({ runId, meta, recovering }) =>
		Effect.flatMap(continueRun(runId, { fresh: true, recovering, meta }), (resume) =>
			resume === undefined
				? Effect.void
				: executeGraphRun({ ...resume.params, runDetails: resume.details }),
		)

	// What drives a running run on from the node it had in flight, or from its start when `fresh`
	// allows one not yet begun. A node in flight is taken up when it waits on an agent's turn, which
	// any drive can ask after; an action a cut drive left in flight is taken up only when
	// `recovering`, by the recovery tick, as a run silent for its interval. Undefined when the run
	// is parked, ended or between nodes.
	const continueRun = (
		runId: string,
		how: {
			readonly fresh: boolean
			readonly recovering: boolean
			readonly meta?: AutomationRunMeta
		},
	) =>
		Effect.gen(function* () {
			const runStub = automations.forRun(runId)
			const meta = how.meta ?? (yield* runStub.getRun())
			if (meta === null || meta.status !== "running") {
				return undefined
			}
			const trigger = parseRunTrigger(meta.triggerJson)
			const autoStub = automations.forAutomation(meta.automationId)
			const config = yield* autoStub.getConfig()
			if (config === null) {
				// The run was admitted just before its automation was erased, after the runs were walked.
				yield* eraseRun(runId)
				return undefined
			}
			if (trigger === null) {
				return undefined
			}
			const autoDetails = runDefaults(yield* autoStub.getDetails(), trigger)
			// read last: a piece starts from these details without reading them again
			const details = yield* runStub.getDetails()
			const position = parseRunPosition(details.position_json)
			const inFlight = position.in_flight
			const sent = position.active_session
			const progress = parseRunProgress(details.progress_json)
			const begun = inFlight !== undefined || progress.steps.length > 0
			if (
				details.cancel_requested ||
				(inFlight === undefined
					? begun || !how.fresh
					: !how.recovering &&
						!(sent?.node === inFlight.node && sent.visit === inFlight.visit) &&
						!(
							position.active_batch?.node === inFlight.node &&
							position.active_batch.visit === inFlight.visit
						)) ||
				(position.active_wait !== undefined && position.active_wait !== null) ||
				(position.pending_join !== undefined && position.pending_join !== null) ||
				progress.steps.some(
					(step) => step.node === inFlight?.node && (step.visit ?? 1) === inFlight.visit,
				)
			) {
				return undefined
			}
			const params: ExecuteGraphRunParams = {
				runId,
				rootRunId: trigger.root_run_id ?? runId,
				automationId: AutomationId.make(meta.automationId),
				workspaceId: WorkspaceId.make(meta.tenantId),
				config,
				details: autoDetails,
				trigger: inFlight === undefined ? trigger : { ...trigger, start_node: inFlight.node },
				graphJson: meta.graphJson,
				createdAt: meta.createdAt,
				isInlineBranch: trigger.is_inline_branch === true || runId.startsWith("wfbranch_"),
				...(progress.inherited_steps === undefined
					? {}
					: { inheritedInputs: progress.inherited_steps }),
			}
			return { params, details }
		})

	const resolveWait: AutomationRunExecutorService["resolveWait"] = (input) =>
		Effect.gen(function* () {
			const runStub = automations.forRun(input.run_id)
			const meta = yield* runStub.getRun()
			if (meta === null) {
				return { resolved: false }
			}
			const details = yield* runStub.getDetails()
			const position = parseRunPosition(details.position_json)
			const activeWait = position.active_wait
			const waitId = input.wait_id ?? activeWait?.wait_id
			if (waitId === undefined) {
				return { resolved: false }
			}
			const payloadObj = Option.getOrUndefined(decodeResolveWaitPayload(input.payload))
			const rawResolution = payloadObj?.resolution
			const resolution: WaitResolution = isWaitResolution(rawResolution)
				? rawResolution
				: "received"
			if (
				resolution === "received" &&
				activeWait?.token !== undefined &&
				payloadObj?.token !== undefined &&
				payloadObj.token !== activeWait.token
			) {
				return { resolved: false }
			}
			const resolvedInStore = yield* runStub.resolveWait(
				waitId,
				JSON.stringify({ ...(payloadObj ?? {}), resolution }),
			)
			if (!resolvedInStore) {
				return { resolved: false }
			}
			yield* resumeAfterWaitInternal({
				runId: input.run_id,
				waitId,
				resolution,
				timedOut: false,
				awaitCancellation: resolution === "cancelled",
			})
			return { resolved: true }
		})

	const eraseAutomation: AutomationRunExecutorService["eraseAutomation"] = Effect.fnUntraced(
		function* (automationId, workspaceId) {
			const outputs = Option.getOrUndefined(outputsOpt)
			if (outputs !== undefined) {
				yield* Effect.orDie(
					withRuntime(
						outputs.eraseAutomation({
							workspace_id: workspaceId,
							automation_id: AutomationId.make(automationId),
						}),
					),
				)
			}
			yield* automations.forAutomation(automationId).erase()
		},
	)

	const eraseRun: AutomationRunExecutorService["eraseRun"] = Effect.fnUntraced(function* (runId) {
		yield* Effect.forEach(yield* automations.forRun(runId).eraseWithBranches(), eraseRun, {
			discard: true,
		})
	})

	const requestCancel: AutomationRunExecutorService["requestCancel"] = (runId) =>
		Effect.gen(function* () {
			const runStub = automations.forRun(runId)
			const meta = yield* runStub.getRun()
			if (
				meta === null ||
				meta.status === "completed" ||
				meta.status === "failed" ||
				meta.status === "cancelled"
			) {
				return { cancelled: false }
			}
			yield* runStub.patchDetails({ cancel_requested: true })
			const details = yield* runStub.getDetails()
			const pos = parseRunPosition(details.position_json)
			if (pos.active_wait !== undefined && pos.active_wait !== null) {
				yield* runStub.resolveWait(
					pos.active_wait.wait_id,
					JSON.stringify({ resolution: "cancelled" }),
				)
			}
			if (pos.pending_join !== undefined && pos.pending_join !== null) {
				yield* runStub.resolveWait(
					pos.pending_join.wait_id,
					JSON.stringify({ resolution: "cancelled" }),
				)
			}
			if (pos.active_session !== undefined && pos.active_session !== null) {
				yield* sessionRunner
					.sendUserInterrupt({
						session_id: SessionId.make(pos.active_session.session_id),
						workspace_id: WorkspaceId.make(meta.tenantId),
					})
					.pipe(Effect.ignore)
			}
			if (pos.active_batch !== undefined && pos.active_batch !== null) {
				const items = yield* runStub.listBatchItems({
					node: pos.active_batch.node,
					visit: pos.active_batch.visit,
					status: "running",
					limit: MAX_AUTOMATION_BATCH_CONCURRENCY,
				})
				yield* Effect.forEach(
					items,
					({ state }) =>
						state.type === "running"
							? sessionRunner
									.sendUserInterrupt({
										session_id: SessionId.make(state.sessionId),
										workspace_id: WorkspaceId.make(meta.tenantId),
									})
									.pipe(Effect.ignore)
							: Effect.void,
					{ discard: true },
				)
			}
			const childIds = new Set<string>(pos.branch_ids ?? [])
			if (pos.pending_join !== undefined && pos.pending_join !== null) {
				if (pos.pending_join.kind === "child" || pos.pending_join.kind === "each_child") {
					childIds.add(pos.pending_join.child_run_id)
				} else {
					for (const branch of pos.pending_join.branches) {
						if (branch.kind !== "reused" && branch.run_id !== undefined) {
							childIds.add(branch.run_id)
						}
					}
				}
			}
			const fiber = activeRunFibers.get(runId)
			if (fiber !== undefined) {
				activeRunFibers.delete(runId)
				yield* Fiber.interrupt(fiber).pipe(Effect.ignore)
			}
			const trigger = parseRunTrigger(meta.triggerJson)
			if (trigger === null) {
				return { cancelled: false }
			}
			const cancelled = yield* settleRunOutcome(
				{
					runId,
					automationId: AutomationId.make(meta.automationId),
					workspaceId: WorkspaceId.make(meta.tenantId),
					trigger,
					createdAt: meta.createdAt,
					isInlineBranch: trigger.is_inline_branch === true || runId.startsWith("wfbranch_"),
				},
				"cancelled",
				"cancelled",
				{ public_status: "cancelled" },
				null,
			)
			if (!cancelled) {
				return { cancelled: false }
			}
			for (const childId of childIds) {
				yield* requestCancel(childId).pipe(Effect.ignore)
			}
			return { cancelled: true }
		})

	const findFailedInlineLeaf = (
		runId: string,
		graph: AutomationGraph,
		steps: ReadonlyArray<AutomationRunStep>,
		depth = 0,
	): Effect.Effect<NonNullable<RecoverableStepCandidate["branch"]> | undefined> =>
		Effect.gen(function* () {
			if (depth > 8) {
				return undefined
			}
			const last = steps.at(-1)
			if (last === undefined || last.type !== "parallel" || last.exit !== "error") {
				return undefined
			}
			const node = graph.nodes[last.node]
			if (node === undefined || node.type !== "parallel") {
				return undefined
			}
			const forkId = workflowForkId(runId, steps.length)
			const failedInline: Array<{
				readonly branchRunId: string
				readonly steps: ReadonlyArray<AutomationRunStep>
			}> = []
			const declared = Object.entries(node.branches)
			for (const [index, [branchName, spec]] of declared.entries()) {
				if (spec === undefined || !("type" in spec) || spec.type !== "inline") {
					const branchExit = last.branch_exits?.[branchName]
					if (branchExit !== undefined && branchExit !== "out") {
						return undefined
					}
					continue
				}
				const branchRunId =
					last.branch_runs?.[branchName] ??
					inlineWorkflowRunId(
						yield* Effect.promise(() => sha256Hex(workflowForkBranchId(forkId, index + 1))),
					)
				const branchStub = automations.forRun(branchRunId)
				const branchMeta = yield* branchStub.getRun()
				if (branchMeta === null || branchMeta.status !== "failed") {
					continue
				}
				const branchDetails = yield* branchStub.getDetails()
				const branchProgress = parseRunProgress(branchDetails.progress_json)
				failedInline.push({ branchRunId, steps: branchProgress.steps })
			}
			if (failedInline.length !== 1) {
				return undefined
			}
			const failed = failedInline[0]
			if (failed === undefined) {
				return undefined
			}
			const direct = workflowRecoveryPoint(graph, failed.steps)
			if (direct !== undefined) {
				return {
					branch_id: failed.branchRunId,
					node: direct.node,
					position: direct.position,
				}
			}
			return yield* findFailedInlineLeaf(failed.branchRunId, graph, failed.steps, depth + 1)
		})

	const findRecoverableStep: AutomationRunExecutorService["findRecoverableStep"] = ({ run_id }) =>
		Effect.gen(function* () {
			const stub = automations.forRun(run_id)
			const meta = yield* stub.getRun()
			if (meta === null || meta.status !== "failed") {
				return undefined
			}
			const details = yield* stub.getDetails()
			const decodedGraph = decodeGraph(meta.graphJson || undefined)
			if (Option.isNone(decodedGraph)) {
				return undefined
			}
			const progress = parseRunProgress(details.progress_json)
			const direct = workflowRecoveryPoint(decodedGraph.value, progress.steps)
			if (direct !== undefined) {
				return { node: direct.node, position: direct.position }
			}
			const last = progress.steps.at(-1)
			if (last === undefined || last.type !== "parallel" || last.exit !== "error") {
				return undefined
			}
			const leaf = yield* findFailedInlineLeaf(run_id, decodedGraph.value, progress.steps)
			if (leaf === undefined) {
				return undefined
			}
			return {
				node: last.node,
				position: progress.steps.length,
				branch: leaf,
			}
		})

	const recoverRun: AutomationRunExecutorService["recoverRun"] = (input) =>
		Effect.gen(function* () {
			const sourceStub = automations.forRun(input.run_id)
			const sourceMeta = yield* sourceStub.getRun()
			if (
				sourceMeta === null ||
				sourceMeta.automationId !== input.automation_id ||
				sourceMeta.tenantId !== input.workspace_id
			) {
				return { status: "not_found" as const }
			}
			const sourceDetails = yield* sourceStub.getDetails()
			const sourceTrigger = parseRunTrigger(sourceMeta.triggerJson)
			if (
				sourceDetails.delivery_erased ||
				sourceDetails.delivery_sealed ||
				sourceTrigger === null
			) {
				return { status: "paused" as const }
			}
			const existingRecovery = parseRunRecovery(sourceDetails.recovery_json)
			if (existingRecovery.recovery_run_id !== undefined) {
				return { status: "duplicate" as const, run_id: existingRecovery.recovery_run_id }
			}
			const progress = parseRunProgress(sourceDetails.progress_json)
			const candidate = yield* findRecoverableStep({ run_id: input.run_id })
			if (candidate === undefined) {
				return { status: "not_found" as const }
			}
			const recoveryNode = candidate.node
			const recoveryPosition = candidate.position
			const recoveryBranch = candidate.branch
			const started = yield* startRunInternal(
				{
					automation_id: input.automation_id,
					workspace_id: input.workspace_id,
					trigger_type: "replay",
					slot_id: `recover:${input.run_id}`,
					resume_from_run_id: input.run_id,
					start_node: recoveryNode,
					...(sourceTrigger.delivery === undefined ? {} : { delivery: sourceTrigger.delivery }),
				},
				{
					recovery: {
						run_id: input.run_id,
						run: sourceTrigger.run,
						node: recoveryNode,
						position: recoveryPosition,
						...(recoveryBranch === undefined ? {} : { branch: recoveryBranch }),
					},
					priorSteps: progress.steps.slice(0, Math.max(0, recoveryPosition - 1)),
					overrideGraphJson: sourceMeta.graphJson,
					overrideRevision: sourceDetails.automation_version,
				},
			)
			// A resume cut before it was recorded answers here as a duplicate of the run it started.
			if (started.status === "started" || started.status === "duplicate") {
				const recovery = automationRunPosition(started.run_id)
				yield* sourceStub.patchDetails({
					recovery_json: JSON.stringify({
						...existingRecovery,
						recovery_run_id: started.run_id,
						...(recovery === undefined ? {} : { recovery_run: recovery.run }),
					} satisfies StoredRunRecoveryMeta),
				})
			}
			return started
		})

	const isPlatformEvent = Schema.is(AutomationPlatformTrigger.fields.event)

	const pageSize = 8
	const dispatchPlatformPage: AutomationRunExecutorService["dispatchPlatformPage"] = (page) =>
		Effect.gen(function* () {
			const { event } = page
			if (!isPlatformEvent(event.eventType)) {
				return []
			}
			let producer: { readonly automation_id: AutomationId; readonly run_id: string } | undefined
			const sessionId =
				event.originSessionId ?? (event.resourceType === "session" ? event.resourceId : undefined)
			if (sessionId !== undefined) {
				const snapshot = yield* sessions
					.forSession(sessionId)
					.getSnapshot()
					.pipe(Effect.catchDefect(unavailableSource))
				// A missing Session has no recoverable context. Its default details would look producerless.
				if (!snapshot || snapshot.meta.tenantId !== event.workspaceId) {
					return []
				}
				const context = Option.liftThrowable(decodeSessionExtendedContext)(
					snapshot.details.system_context_json,
				)
				if (Option.isNone(context)) {
					return []
				}
				const run = context.value.automation_run
				if (run) {
					producer = { automation_id: AutomationId.make(run.automation_id), run_id: run.run_id }
				}
			} else if (event.resourceType === "automation_run") {
				if (event.automationId === undefined) {
					return []
				}
				producer = {
					automation_id: AutomationId.make(event.automationId),
					run_id: event.resourceId,
				}
			}

			let sourceTrigger: StoredRunTrigger | null = null
			if (producer !== undefined) {
				const sourceMeta = yield* automations
					.forRun(producer.run_id)
					.getRun()
					.pipe(Effect.catchDefect(unavailableSource))
				if (
					!sourceMeta ||
					sourceMeta.automationId !== producer.automation_id ||
					sourceMeta.tenantId !== event.workspaceId
				) {
					return []
				}
				sourceTrigger = parseRunTrigger(sourceMeta.triggerJson)
				if (
					!sourceTrigger ||
					(sourceTrigger.trigger_type === "platform" && !sourceTrigger.platform_origin)
				) {
					return []
				}
			}

			const body = {
				id: event.eventId,
				type: event.eventType,
				occurred_at: DateTime.formatIso(DateTime.makeUnsafe(event.occurredAt)),
				resource: { id: event.resourceId, type: event.resourceType },
				...(producer === undefined ? {} : { automation_id: producer.automation_id }),
			}
			const delivery: AutomationDelivery = {
				source: "platform",
				event: event.eventType,
				body: JSON.stringify(body),
			}

			const tenant = tenants.forTenant(event.workspaceId)
			const rows =
				page.retry === undefined
					? (page.first ??
						(yield* tenant.platformPage(event.workspaceId, event.eventType, page.after, pageSize)))
					: [{ id: page.retry, epoch: null }]
			const work: Array<PlatformPage> = []
			for (const row of rows) {
				const retry = yield* Effect.gen(function* () {
					const targetId = AutomationId.make(row.id)
					const autoStub = automations.forAutomation(targetId)
					const config = yield* autoStub.getConfig()
					if (
						config === null ||
						config.status === "archived" ||
						config.tenantId !== event.workspaceId
					) {
						return false
					}
					const details = yield* autoStub.getDetails()
					const triggers = decodePlatformAutomationConfig(details.platform_config_json ?? undefined)
					if (row.epoch !== null && !details.platformEditing) {
						yield* tenant.indexPlatform({
							id: row.id,
							workspace: event.workspaceId,
							epoch: row.epoch,
							events: triggers.map((trigger) => trigger.event),
						})
					}
					const matched = triggers.find((candidate) => candidate.event === event.eventType)
					if (matched === undefined || config.status !== "active") {
						return false
					}
					const nextOrigin = nextPlatformAutomationOrigin(
						targetId,
						producer?.automation_id,
						sourceTrigger?.platform_origin,
						sourceTrigger?.ancestors?.map((a) => AutomationId.make(a)),
					)
					if (nextOrigin === null) {
						return false
					}
					const dedupe = triggerDedupeKey(matched.dedupe, body)
					const receiptKey =
						dedupe === undefined
							? `$internal:platform_event:${event.eventType}:delivery:${event.eventId}`
							: `$internal:platform_event:${event.eventType}:dedupe:${dedupe}`
					const already = yield* autoStub.getPollingCursor(receiptKey)
					if (already !== null && already !== page.attempt) {
						return false
					}
					const started = yield* startRunInternal({
						slot_id: receiptKey,
						platformAttempt: page.attempt,
						automation_id: targetId,
						workspace_id: event.workspaceId,
						trigger_type: "platform",
						delivery,
						platform_origin: nextOrigin,
					})
					return started.status === "at_capacity" || started.status === "starting"
				}).pipe(Effect.catchDefect(() => Effect.succeed(true)))
				if (retry) {
					work.push({ event, attempt: page.attempt, after: page.after, retry: row.id })
				}
			}
			const last = rows.at(-1)
			if (last && rows.length === pageSize) {
				work.push({ event, attempt: page.attempt, after: last.id })
			}
			return work
		})

	const inlinePage = (page: PlatformPage): Effect.Effect<void> =>
		Effect.gen(function* () {
			const work = yield* dispatchPlatformPage(page).pipe(
				Effect.catchDefect((defect) =>
					defect === sourceUnavailable
						? Effect.as(
								Effect.forkIn(Effect.andThen(Effect.sleep(5000), inlinePage(page)), scope),
								[],
							)
						: Effect.die(defect),
				),
			)
			for (const next of work) {
				yield* Effect.forkIn(
					next.retry === undefined
						? inlinePage(next)
						: Effect.andThen(Effect.sleep(5000), inlinePage(next)),
					scope,
				)
			}
		})
	const dispatchPlatformEvent: AutomationRunExecutorService["dispatchPlatformEvent"] = (event) =>
		Effect.gen(function* () {
			if (!isPlatformEvent(event.eventType)) {
				return
			}
			const first = yield* tenants
				.forTenant(event.workspaceId)
				.platformPage(event.workspaceId, event.eventType, "", pageSize)
			if (first.length === 0) {
				return
			}
			const page = { event, attempt: yield* nextUuid(), after: "", first }
			yield* (remoteAutomations.dispatchPlatform ?? inlinePage)(page)
		}).pipe(Effect.catchDefect((defect) => Effect.logError("dispatchPlatformEvent defect", defect)))

	return {
		startRun,
		fireMcpEvent,
		resolveWait,
		resumeAfterWait,
		resumeInterruptedRun,
		settleExhaustedRun,
		settleRun,
		drivePiece,
		requestCancel,
		eraseAutomation,
		eraseRun,
		recoverRun,
		findRecoverableStep,
		dispatchPlatformPage,
		dispatchPlatformEvent,
		pollAutomation: makePoll(automations, startRun),
	} satisfies AutomationRunExecutorService
})

export const AutomationRunExecutorLive = Layer.effect(
	AutomationRunExecutor,
	makeAutomationRunExecutor,
)
