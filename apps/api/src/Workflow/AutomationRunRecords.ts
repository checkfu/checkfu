import {
	AutomationDelivery,
	AutomationId,
	PlatformAutomationOrigin,
	WorkflowStateWrites,
	addRunUsage,
	triggerContext,
} from "@checkfu/domain/Automation"
import type {
	AutomationSessionPosition,
	AutomationTriggerContext,
} from "@checkfu/domain/Automation"
import {
	AutomationLastRunOutcome,
	AutomationRunStep,
	AutomationWorkflowUsage,
	MAX_ERROR_MESSAGE_LENGTH,
	NonNegativeInt,
	WorkspaceId,
	truncateText,
} from "@checkfu/sdk/Schemas"
import type { AutomationSchedule } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import * as Struct from "effect/Struct"
import { POLL_STATE_KEY, decodePollState } from "./AutomationPolling.ts"
import type { PollState } from "./AutomationPolling.ts"
import { stateRevision } from "./AutomationRuntimeStore.ts"
import type {
	AutomationDetailsRecord,
	AutomationRunDetailsRecord,
} from "./AutomationRuntimeStore.ts"
import type { AutomationStub } from "./AutomationClient.ts"
import type { StartAutomationRunInput } from "./AutomationRunExecutorService.ts"
import { sha256Hex } from "../Sha256Hex.ts"
import { decodeStoredOrThrow } from "../Sqlite/StoredValue.ts"
import type {
	AutomationRunMeta,
	AutomationRunSettlement,
	RunWaitRecord,
} from "./AutomationStore.ts"

const utf8 = new TextEncoder()
const MAX_STATE_KEYS = 32
const MAX_STATE_BYTES = 64 * 1024
const MAX_STATE_KEY_LENGTH = 128
export const INTERNAL_STATS_CURSOR_KEY = "$internal:stats"
export const LAST_RUN_KEY = "$internal:last_run"
export const CREATE_CMD_KEY = "$internal:create_cmd"
export const AWAITING_RECEIPT_KEY = "$internal:awaiting_receipt"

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

/** The items of a batch step that an earlier run finished, which a rerun of the others leaves out. */
export const BatchDoneItems = Schema.Struct({
	node: Schema.String,
	indexes: Schema.Array(Schema.Int),
})
export type BatchDoneItems = typeof BatchDoneItems.Type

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
	parent_budget_run_id: Schema.optionalKey(Schema.String),
	start_node: Schema.optionalKey(Schema.String),
	done_items: Schema.optionalKey(BatchDoneItems),
	recovery: Schema.optionalKey(StoredRunRecoverySourceSchema),
	fork_source_run_id: Schema.optionalKey(Schema.String),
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
	absent_references: Schema.optionalKey(Schema.Array(Schema.String)),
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

/** What a script answered, kept before its state writes are applied. */
const StoredScriptResultSchema = Schema.Struct({
	call_id: Schema.String,
	/** the revision of the state the script read */
	revision: Schema.Finite,
	result: Schema.Struct({
		output: Schema.optionalKey(Schema.Json),
		stored_output: AutomationRunStep.fields.stored_output,
		attempts: AutomationRunStep.fields.attempts,
		script_calls: AutomationRunStep.fields.script_calls,
		state_writes: Schema.optionalKey(WorkflowStateWrites),
	}),
})

const ConsolidationCheckpoint = Schema.Struct({
	step: Schema.String,
	requests: Schema.Int,
	unpriced: Schema.optionalKey(Schema.Boolean),
	chunks: Schema.Int,
	sessions: Schema.Array(Schema.String),
	cost_micro_usd: Schema.Int,
	input_tokens: Schema.Int,
	output_tokens: Schema.Int,
	pending: Schema.optionalKey(
		Schema.Struct({
			commit_id: Schema.NullOr(Schema.String),
			content_sha256: Schema.String,
			version: Schema.Int,
		}),
	),
})
export type ConsolidationCheckpoint = typeof ConsolidationCheckpoint.Type

export const StoredRunPositionSchema = Schema.Struct({
	consolidation: Schema.optionalKey(ConsolidationCheckpoint),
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
				criteria: AutomationRunStep.fields.criteria,
			}),
		),
	),
	active_batch: Schema.optionalKey(
		Schema.NullOr(Schema.Struct({ node: Schema.String, visit: Schema.Finite })),
	),
	script_result: Schema.optionalKey(StoredScriptResultSchema),
	decision: Schema.optionalKey(
		Schema.Struct({
			key: Schema.String,
			probabilities: Schema.Record(Schema.String, Schema.Array(Schema.Finite)),
			input_tokens: Schema.optionalKey(Schema.Finite),
		}),
	),
	session_cursor_bases: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
	),
	session_cursors: Schema.optionalKey(
		Schema.Record(Schema.String, AutomationSessionPositionSchema),
	),
	session_cursor_starts: Schema.optionalKey(
		Schema.Record(
			Schema.String,
			Schema.Struct({
				step: Schema.String,
				position: Schema.NullOr(AutomationSessionPositionSchema),
			}),
		),
	),
	unread_output: Schema.optionalKey(Schema.String),
	in_flight: Schema.optionalKey(
		Schema.Struct({
			node: Schema.String,
			visit: Schema.Finite,
			since: Schema.optionalKey(Schema.Finite),
		}),
	),
})

/** An error as a step's record can hold it: a longer or an empty text would make the record unreadable. */
export const recordedError = ({ type, message }: NonNullable<AutomationRunStep["error"]>) => ({
	type,
	message: truncateText(message, MAX_ERROR_MESSAGE_LENGTH) || "The step failed.",
})

const StoredErrorSchema = Schema.Struct({ type: Schema.String, message: Schema.String })

/** Releases up to v0.0.9 stored a step's error at any length. */
const StoredStepSchema = AutomationRunStep.mapFields(
	Struct.assign({
		error: Schema.optionalKey(
			StoredErrorSchema.pipe(
				Schema.decodeTo(StoredErrorSchema, {
					decode: SchemaGetter.transform(recordedError),
					encode: SchemaGetter.passthrough(),
				}),
			),
		),
	}),
	{ unsafePreserveChecks: true },
)

const StoredRunProgressSchema = Schema.Struct({
	steps: Schema.optionalKey(Schema.Array(StoredStepSchema)),
	branch_steps: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(StoredStepSchema))),
	inherited_steps: Schema.optionalKey(Schema.Array(StoredStepSchema)),
	next: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const StoredRunRecoveryMetaSchema = Schema.Struct({
	recovery_run_id: Schema.optionalKey(Schema.String),
	recovery_run: Schema.optionalKey(Schema.Finite),
	source_run_id: Schema.optionalKey(Schema.String),
})

/** How the Automation's last ended run ended. */
const StoredLastRun = Schema.Struct({
	run: Schema.Int,
	outcome: AutomationLastRunOutcome,
	ended_at: Schema.Int,
})
export const decodeStoredLastRun = Schema.decodeUnknownOption(Schema.fromJsonString(StoredLastRun))

const AutomationInternalStatsSchema = Schema.Struct({
	last_run_at: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
	started_count: Schema.optionalKey(Schema.Finite),
	skipped_count: Schema.optionalKey(Schema.Finite),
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
export const decodeSessionPositionJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(AutomationSessionPositionSchema),
)
const decodeWaitAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(ResolveWaitPayloadSchema))

export const waitAnswer = (payload: string) =>
	Option.getOrUndefined(decodeWaitAnswer(payload))?.resolution

/** An alarm may still be queued after a wait has stopped accepting answers. */
export const answerExpired = (wait: RunWaitRecord, now: number) =>
	wait.status === "open" &&
	(wait.kind === "approval" || wait.kind === "signal") &&
	wait.deadlineAt !== null &&
	now >= wait.deadlineAt

export const decodeResolveWaitPayload = Schema.decodeUnknownOption(ResolveWaitPayloadSchema)
export const decodeChildRunOutcomeJson = Schema.decodeUnknownOption(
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

/** What a run's templates and conditions read of the trigger that started it. */
export const storedTriggerContext = (
	trigger: Pick<StoredRunTrigger, "trigger_type" | "scheduled_at" | "delivery">,
): AutomationTriggerContext =>
	triggerContext({
		trigger: toDomainTrigger(trigger.trigger_type),
		scheduled_at: trigger.scheduled_at,
		delivery: trigger.delivery,
	})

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
	/** The nearest run above this one that has a budget, which this run's spend also counts toward. */
	readonly parent_budget_run_id?: string
	readonly start_node?: string
	readonly done_items?: BatchDoneItems
	readonly recovery?: StoredRunRecoverySource
	/** On a branch of a resumed run: the source run's branch whose own fork failed, which it repeats. */
	readonly fork_source_run_id?: string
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

export interface StoredDecision {
	readonly key: string
	readonly probabilities: Readonly<Record<string, ReadonlyArray<number>>>
	readonly input_tokens?: number
}

export interface StoredRunPosition {
	readonly consolidation?: ConsolidationCheckpoint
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
		/** How the turns before this one met the step's criteria; this one revises the last. */
		readonly criteria?: AutomationRunStep["criteria"]
	} | null
	/** The batch step whose items' Sessions run; any drive takes it up from its kept items. */
	readonly active_batch?: { readonly node: string; readonly visit: number } | null
	/** A script that wrote state and whose step may not be recorded yet: a drive that takes the step up again applies this, and runs no script. */
	readonly script_result?: typeof StoredScriptResultSchema.Type
	/** The last decision answered, kept until its step is recorded: a step taken up again asks nothing. */
	readonly decision?: StoredDecision
	/** The shared cursor before this run's first read, across all visits and inline paths. */
	readonly session_cursor_bases?: Readonly<Record<string, string | null>>
	readonly session_cursors?: Readonly<Record<string, AutomationSessionPosition>>
	/** The step that last moved each cursor and where it began: taken up again, it reads from there. */
	readonly session_cursor_starts?: Readonly<
		Record<string, { readonly step: string; readonly position: AutomationSessionPosition | null }>
	>
	/**
	 * The node whose action was last sent; a run re-driven after a Worker crash resumes here.
	 * `since` is when the node was first marked, which is when its step began.
	 */
	readonly in_flight?: { readonly node: string; readonly visit: number; readonly since?: number }
	/** The step whose stored output the last drive could not read; the next drive tries again. */
	readonly unread_output?: string
}

export interface StoredRunProgress {
	readonly steps: ReadonlyArray<AutomationRunStep>
	readonly branch_steps?: Readonly<Record<string, ReadonlyArray<AutomationRunStep>>>
	readonly inherited_steps?: ReadonlyArray<AutomationRunStep>
	/** The node after the last step, or null when that step was the run's last. */
	readonly next?: string | null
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
	readonly workflow_usage?: AutomationWorkflowUsage
	/** The last poll, kept apart from these counters and written only by the poll alarm. */
	readonly last_poll?: PollState
	/** How the newest ended run ended, written only by the Automation's object. */
	readonly last_run?: typeof StoredLastRun.Type
}

export const parseAutomationStats = (
	raw: string | null | undefined,
	rawPoll?: string | null,
	rawLastRun?: string | null,
): AutomationInternalStats => {
	const lastRun = Option.getOrUndefined(decodeStoredLastRun(rawLastRun))
	const parsed = raw ? Option.getOrUndefined(decodeAutomationStatsJson(raw)) : undefined
	const lastPoll = rawPoll ? Option.getOrUndefined(decodePollState(rawPoll)) : undefined
	return {
		last_run_at: parsed?.last_run_at ?? null,
		started_count: parsed?.started_count ?? 0,
		skipped_count: parsed?.skipped_count ?? 0,
		...(parsed?.workflow_usage === undefined ? {} : { workflow_usage: parsed.workflow_usage }),
		...(lastPoll === undefined ? {} : { last_poll: lastPoll }),
		...(lastRun === undefined ? {} : { last_run: lastRun }),
	}
}

export const withEndedRun = (
	stats: AutomationInternalStats,
	{ public_status, usage }: Pick<AutomationRunSettlement, "public_status" | "usage">,
): AutomationInternalStats => ({
	...stats,
	started_count: stats.started_count + (public_status === "started" ? 1 : 0),
	skipped_count: stats.skipped_count + (public_status === "skipped" ? 1 : 0),
	...(usage === undefined ? {} : { workflow_usage: addRunUsage(stats.workflow_usage, usage) }),
})

export const readAutomationStats = (stub: AutomationStub): Effect.Effect<AutomationInternalStats> =>
	Effect.map(
		Effect.all([
			stub.getPollingCursor(INTERNAL_STATS_CURSOR_KEY),
			stub.getPollingCursor(POLL_STATE_KEY),
		]),
		([raw, rawPoll]) => parseAutomationStats(raw, rawPoll),
	)

/** All a list row needs, in one call to the Automation's object. */
export const readAutomationRecord = (stub: AutomationStub) =>
	Effect.map(
		stub.getRecord([INTERNAL_STATS_CURSOR_KEY, POLL_STATE_KEY, AWAITING_RECEIPT_KEY, LAST_RUN_KEY]),
		({ config, details, cursors: [raw, rawPoll, awaitingReceipt, rawLastRun] }) => ({
			config,
			details,
			stats: parseAutomationStats(raw, rawPoll, rawLastRun),
			awaitingReceipt: awaitingReceipt === "1",
		}),
	)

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
		...(parsed.parent_budget_run_id === undefined
			? {}
			: { parent_budget_run_id: parsed.parent_budget_run_id }),
		...(parsed.start_node === undefined ? {} : { start_node: parsed.start_node }),
		...(parsed.done_items === undefined ? {} : { done_items: parsed.done_items }),
		...(parsed.recovery === undefined ? {} : { recovery: parsed.recovery }),
		...(parsed.fork_source_run_id === undefined
			? {}
			: { fork_source_run_id: parsed.fork_source_run_id }),
		...(parsed.platform_origin === undefined ? {} : { platform_origin: parsed.platform_origin }),
	}
}

export const parseRunOutcome = (raw: string): StoredRunOutcome | null => {
	if (raw === "") {
		return null
	}
	return Option.getOrNull(decodeRunOutcomeJson(raw))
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
		...(parsed.next === undefined ? {} : { next: parsed.next }),
	}
}

/**
 * An agent step that ends its path is recorded before its Session opens, so an error after it is
 * only in the outcome. It belongs to that step.
 */
export const withOpeningError = (
	steps: ReadonlyArray<AutomationRunStep>,
	error: StoredRunOutcome["error"],
): ReadonlyArray<AutomationRunStep> => {
	const last = steps.at(-1)
	return last?.type === "agent" && last.exit === null && error !== undefined && error !== null
		? [...steps.slice(0, -1), { ...last, exit: "error", error: recordedError(error) }]
		: steps
}

export const ERASED_MESSAGE = "The message was deleted with the run's delivery."

/** A step as a deleted run keeps it: where it went, when, how large its output was, and what kind of error it met. */
export const withoutStepContents = ({
	output: _output,
	stored_output,
	error,
	...step
}: AutomationRunStep): AutomationRunStep => ({
	...step,
	...(stored_output === undefined
		? {}
		: { stored_output: { size_bytes: stored_output.size_bytes, sha256: stored_output.sha256 } }),
	...(error === undefined ? {} : { error: { type: error.type, message: ERASED_MESSAGE } }),
})

const withoutWaitContents = ({
	absent_references: _absent,
	...wait
}: StoredActiveWait): StoredActiveWait => ({ ...wait, message: null })

const withoutJoinContents = (join: StoredPendingJoin): StoredPendingJoin => {
	if (join.kind === "parallel") {
		return {
			...join,
			branches: join.branches.map(({ reused_output: _output, start_error, ...branch }) => ({
				...branch,
				...(start_error === undefined
					? {}
					: { start_error: { ...start_error, message: ERASED_MESSAGE } }),
			})),
		}
	}
	return join.kind === "child"
		? join
		: {
				...join,
				prior_items: join.prior_items.map((item) =>
					item.ok ? { ok: true, output: null } : { ...item, message: ERASED_MESSAGE },
				),
			}
}

/** Each run started with an Idempotency-Key has a row under this key on its automation. */
export const RUN_IDEM_KEY = "$internal:run_idem"
export const RUN_WITH_INPUT_SCOPE = "run-automation-with-input"

const INPUT_DIGEST = "sha256:"

/** What such a row keeps of the input, to tell a repeated request from another one. */
export const runInputFingerprint = async (body: string): Promise<string> =>
	`${INPUT_DIGEST}${await sha256Hex(body)}`

/** v0.0.9 kept the input itself, which is JSON and so never starts this way. */
export const isRunInputFingerprint = (fingerprint: string): boolean =>
	fingerprint.startsWith(INPUT_DIGEST)

/** The Automation as the run's start read it, whatever was edited since. */
export const detailsAtStart = (
	current: AutomationDetailsRecord,
	trigger: StoredRunTrigger,
): AutomationDetailsRecord => ({
	...current,
	revision: trigger.automation_revision,
	agent_id: trigger.agent_id ?? "",
	agent_version: trigger.agent_version ?? 0,
	agent_profile: null,
	environment_id: trigger.environment_id ?? "",
	text: trigger.text ?? "",
	session_inputs_json: trigger.session_inputs ?? "{}",
})

/** A run as its deletion leaves it: no trigger body, output, result, answer or error message. */
export const withoutRunContents = (
	meta: Pick<AutomationRunMeta, "triggerJson" | "outputsJson" | "error">,
	details: Pick<AutomationRunDetailsRecord, "position_json" | "progress_json">,
) => {
	const trigger = parseRunTrigger(meta.triggerJson)
	const outcome = parseRunOutcome(meta.outputsJson)
	const progress = parseRunProgress(details.progress_json)
	const {
		script_result: _script,
		consolidation: _checkpoint,
		active_wait,
		pending_join,
		...position
	} = parseRunPosition(details.position_json)
	return {
		meta: {
			triggerJson: JSON.stringify(
				trigger === null ? {} : { ...trigger, delivery: undefined, trigger_payload: undefined },
			),
			outputsJson: JSON.stringify(
				outcome === null
					? {}
					: {
							...outcome,
							result: undefined,
							...(outcome.error === undefined || outcome.error === null
								? {}
								: { error: { type: outcome.error.type, message: ERASED_MESSAGE } }),
						},
			),
			// a run without an outcome has a fixed text here, which its settlement goes by
			error: meta.error === null || outcome === null ? meta.error : ERASED_MESSAGE,
		},
		details: {
			delivery_body: null,
			progress_json: JSON.stringify({
				...progress,
				steps: progress.steps.map(withoutStepContents),
				...(progress.inherited_steps === undefined
					? {}
					: { inherited_steps: progress.inherited_steps.map(withoutStepContents) }),
				...(progress.branch_steps === undefined
					? {}
					: {
							branch_steps: Object.fromEntries(
								Object.entries(progress.branch_steps).map(([id, steps]) => [
									id,
									steps.map(withoutStepContents),
								]),
							),
						}),
			} satisfies StoredRunProgress),
			position_json: JSON.stringify({
				...position,
				...(active_wait === undefined || active_wait === null
					? {}
					: { active_wait: withoutWaitContents(active_wait) }),
				...(pending_join === undefined || pending_join === null
					? {}
					: { pending_join: withoutJoinContents(pending_join) }),
			} satisfies StoredRunPosition),
		},
	}
}

/** What a stored run says of itself: whose it is, what started it, and whether it is a branch of another. */
export interface StoredRun {
	readonly runId: string
	readonly automationId: AutomationId
	readonly workspaceId: WorkspaceId
	readonly trigger: StoredRunTrigger
	readonly createdAt: number
	readonly isInlineBranch: boolean
}

export const storedRun = (
	runId: string,
	meta: AutomationRunMeta,
	trigger: StoredRunTrigger,
): StoredRun => ({
	runId,
	automationId: AutomationId.make(meta.automationId),
	workspaceId: WorkspaceId.make(meta.tenantId),
	trigger,
	createdAt: meta.createdAt,
	isInlineBranch: trigger.is_inline_branch === true || runId.startsWith("wfbranch_"),
})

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

const fitsAutomationStateValues = (values: Schema.JsonObject): boolean => {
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
	Effect.map(stub.getStateValues(), (stored) => ({
		revision: stateRevision(stored),
		values: Object.fromEntries(
			Object.entries(stored)
				.filter(([key]) => !key.startsWith("$checkfu:"))
				.map(([key, raw]) => [key, Option.getOrElse(decodeJsonValue(raw), () => raw)] as const),
		),
	}))

/** Replaces the state once for each `callId`, whether or not an earlier try got its answer. */
export const commitAutomationUserState = (
	stub: AutomationStub,
	callId: string,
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
		const { replaced, revision } = yield* stub.replaceState({
			call_id: callId,
			expected_revision: expectedRevision,
			values: Object.fromEntries(
				Object.entries(nextValues).map(([key, value]) => [key, JSON.stringify(value)] as const),
			),
		})
		return replaced
			? { ok: true as const, revision }
			: { ok: false as const, reason: "conflict" as const }
	})

export const resetAutomationUserState = (stub: AutomationStub): Effect.Effect<number> =>
	Effect.map(stub.replaceState({ values: {} }), ({ revision }) => revision)

/** The inline paths that recorded steps joined, without those an earlier run did. */
export const branchesOf = (steps: ReadonlyArray<AutomationRunStep>): ReadonlyArray<string> =>
	steps.flatMap(({ branch_runs, reused_branches }) =>
		Object.entries(branch_runs ?? {}).flatMap(([name, id]) =>
			id.startsWith("wfbranch_") && reused_branches?.includes(name) !== true ? [id] : [],
		),
	)

/** The id of the run an inline branch of a `parallel` step is stored under. */
export const inlineWorkflowRunId = (hash: string): string => `wfbranch_${hash}`

/** The key a run stores one visit of a node under. */
export { nodeVisitKey } from "@checkfu/domain/Automation"

/** How a run ended, as its parent hears it. */
export interface ChildRunOutcome {
	readonly status: "started" | "skipped" | "succeeded" | "failed" | "cancelled"
	readonly result?: string
	readonly error?: string
	readonly error_type?: string
	readonly unrecoverable?: boolean
}
