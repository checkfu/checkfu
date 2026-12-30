import { saveAlarmJob } from "../Sqlite/AlarmJobs.ts"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { applyMigrations } from "../Sqlite/Migrations.ts"
import {
	rowNullableNumber,
	rowNullableString,
	rowNumber,
	rowString,
	sqlAll,
	sqlOne,
} from "../Sqlite/SqlStorage.ts"
import {
	automationRunId,
	automationRunPosition,
	decodeAutomationPolling,
	PAUSED_MANUALLY,
	SCHEDULE_EXHAUSTED,
} from "@checkfu/domain/Automation"
import { MAX_AUTOMATION_INFLIGHT_RUNS } from "@checkfu/sdk/Schemas"
import type { DoSql, SqlRow } from "../Sqlite/SqlStorage.ts"
import { drainSqlOutbox } from "../Sqlite/Outbox.ts"
import type { SqlOutboxDrainResult } from "../Sqlite/Outbox.ts"
import {
	RECOVERY_STRIKE_EXHAUSTED_MESSAGE,
	recordWindowedRecoveryStrike,
} from "../Sqlite/RecoveryStrikes.ts"
import { CURRENT_STEP_SCHEMA_VERSION } from "../Session/SessionState.ts"
import {
	AUTOMATION_MIGRATIONS,
	AUTOMATION_RUN_MIGRATIONS,
	INITIAL_RUN_SCHEMA,
} from "./AutomationMigrations.ts"
import * as Semaphore from "effect/Semaphore"
import { nextScheduledAt } from "./AutomationScheduleFiring.ts"
import type {
	RunStepInput,
	AutomationDetailsRecord,
	AutomationDraftRecord,
	AutomationVersionRecord,
	RunDetailsPatch,
} from "./AutomationRuntimeStore.ts"
import {
	makeAutomationRunRuntimeStore,
	makeAutomationRuntimeStore,
} from "./AutomationRuntimeStore.ts"

import type { AutomationLastRunOutcome } from "@checkfu/sdk/Schemas"
import {
	ERASED_MESSAGE,
	INTERNAL_STATS_CURSOR_KEY,
	LAST_RUN_KEY,
	RUN_IDEM_KEY,
	RUN_WITH_INPUT_SCOPE,
	decodeStoredLastRun,
	isRunInputFingerprint,
	parseAutomationStats,
	runInputFingerprint,
	withEndedRun,
	withoutRunContents,
	answerExpired,
	waitAnswer,
} from "./AutomationRunRecords.ts"
import type { AutomationInternalStats } from "./AutomationRunRecords.ts"

export * from "./AutomationRuntimeStore.ts"

/** A model request an Automation run made, kept by the run until its workspace has it. */
export const RunModelUsage = Schema.Struct({
	id: Schema.String,
	workspace_id: Schema.String,
	session_id: Schema.Literal(""),
	agent_id: Schema.Literal(""),
	automation_id: Schema.String,
	automation_run_id: Schema.String,
	model: Schema.String,
	input_tokens: Schema.Int,
	output_tokens: Schema.Int,
	total_tokens: Schema.Int,
	cost_micro_usd: Schema.Int,
	/** No price was known, so `cost_micro_usd` is 0. Absent, as in rows kept before it, means priced. */
	unpriced: Schema.optionalKey(Schema.Boolean),
	occurred_at_ms: Schema.Int,
})
export type RunModelUsage = typeof RunModelUsage.Type

const decodeRunModelUsage = Schema.decodeUnknownSync(Schema.fromJsonString(RunModelUsage))

interface RunUsageOutboxItem {
	readonly requestId: string
	readonly payloadJson: string
	readonly queuedAt: number
	readonly dueAt: number
	readonly attempts: number
}

interface ModelSpendTotals {
	readonly spent_micro_usd: number
	readonly unpriced_requests: number
}

/** The run's model totals and any unknown price still awaiting workspace delivery. */
export interface RunModelSpend extends ModelSpendTotals {
	/** Latest pending request. Null when all arrived, absent on older objects. */
	readonly pending_unpriced?: Pick<RunModelUsage, "id" | "occurred_at_ms"> | null
}

/** What counts toward a run's budget. A request of unknown cost counts at the most it was expected to cost. */
interface RunBudgetSpend extends ModelSpendTotals {
	/** That most, for all unpriced requests. Null when it is not known for one of them. */
	readonly unpriced_micro_usd: number | null
}

/** What a run has spent of its own budget, with the Sessions and runs its steps started. */
export interface RunBudgetUse extends RunBudgetSpend {
	readonly limit_micro_usd: number
}

/** `stored` is false for a request the run already had. v0.0.9 does not say. */
export interface RecordedModelRequest extends ModelSpendTotals {
	readonly stored?: boolean
	/** The original debit when the workspace has not yet acknowledged the usage row. */
	readonly pending_delivery?: Pick<
		RunModelUsage,
		"total_tokens" | "cost_micro_usd" | "occurred_at_ms" | "unpriced"
	>
	readonly previous?: Pick<
		RunModelUsage,
		"input_tokens" | "output_tokens" | "cost_micro_usd" | "unpriced"
	>
}

/**
 * Everything a payer has spent so far for a run: one turn of a Session, or a child run. The totals only grow, so a
 * report sent twice or late does no harm.
 */
export interface RunBudgetReport extends ModelSpendTotals {
	readonly payer_id: string
	/** Left out by an object on older code, which cannot say. */
	readonly unpriced_micro_usd?: number | null
	/** The first turn of a Session still counts once the run has ended, with the turns it starts in a subagent. */
	readonly turn?: number
}

/** Whether a run may send another model request: `open` when it has no budget. */
export type RunBudgetStanding = "open" | "within" | "budget_unavailable" | "budget_reached"

export interface RunBudgetAnswer {
	readonly standing: RunBudgetStanding
	/** The nearest run above this one that has a budget, and what this run now reports to it. */
	readonly above?: { readonly run_id: string; readonly report: RunBudgetReport }
}

const MAX_USAGE_FLUSH_BATCH = 50

export const deterministicScheduleSlotId = (automationId: string, scheduledForMs: number): string =>
	`slot:${automationId}:${Math.floor(scheduledForMs)}`

const decodeStrikeTimestamps: (raw: string) => ReadonlyArray<number> = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Array(Schema.Finite)),
)

/** How a run's hold on its slot ended: with the run, or before its object had it. */
export type AdmissionEnd = "completed" | "failed" | "cancelled" | "unstarted"

/** How long a run may take to start before an Automation at capacity checks that it did. */
export const ADMISSION_CHECK_INTERVAL_MS = 5 * 60_000

/** How long a finished run's slot answers a repeated start. Callers retry for days at most. */
export const ADMISSION_KEPT_MS = 30 * 24 * 60 * 60_000

export type AdmitRunResult =
	| {
			readonly admitted: true
			readonly activeCount: number
			readonly runId: string
			/** The run number taken when the run was admitted without a `runId`. */
			readonly runNumber?: number
			/** an earlier start of the same slot failed, and this one takes its run over */
			readonly restarted?: true
	  }
	| {
			readonly admitted: false
			readonly reason: "paused" | "changed"
			readonly activeCount: number
	  }
	| {
			readonly admitted: false
			readonly reason: "at_capacity"
			readonly activeCount: number
			/** runs admitted a while ago, now and then, to check that each still runs */
			readonly unchecked: ReadonlyArray<string>
	  }
	| {
			readonly admitted: false
			readonly reason: "duplicate"
			readonly runId: string
			/** when the run took the slot, while it has not ended: its object may not exist yet */
			readonly admittedAt?: number
	  }

export interface ForkBranchSettleResult {
	readonly allSettled: boolean
}

export interface RecoveryStrikeResult {
	readonly exhausted: boolean
	readonly strikesInWindow: number
}

export interface AutomationConfigRecord {
	readonly automationId: string
	readonly tenantId: string
	readonly name: string
	readonly status: "active" | "paused" | "archived"
	readonly version: number
	readonly graphJson: string
	readonly maxConcurrency: number
	readonly scheduleCron: string | null
	readonly createdAt: number
	readonly updatedAt: number
}

type RevisionGuard = { readonly workspace: string; readonly revision: number }
type DraftGuard = { readonly expected: AutomationDraftRecord | null; readonly next: string }
type Publication = RevisionGuard & {
	readonly definition: Omit<AutomationVersionRecord, "version" | "created_at">
	readonly scheduleCron: string | null
	readonly metadata?: string
	readonly allowArchived: boolean
	readonly draft?: DraftGuard
}

type Creation = {
	readonly automationId: string
	readonly workspace: string
	readonly parentSessionId: string | null
	readonly scheduleCron: string | null
	readonly metadata: string
	readonly definition: Publication["definition"]
	readonly marks: Readonly<Record<string, string>>
}

export const SCHEDULE_JOB = "automation_schedule_tick"
export const POLL_JOB = "automation_poll_tick"
const POLL_JOB_ID = "automation:poll-tick"
const SCHEDULE_JOB_ID = "automation:schedule-tick"

/** The alarm that fires the slot `scheduledAt`, which a retried job's due time no longer shows. */
export const scheduleJob = (dueAt: number, scheduledAt: number) => ({
	jobId: SCHEDULE_JOB_ID,
	kind: SCHEDULE_JOB,
	dueAt,
	payload: { scheduledAt },
	policy: "retry" as const,
})
export const pollJob = (dueAt: number) => ({
	jobId: POLL_JOB_ID,
	kind: POLL_JOB,
	dueAt,
	policy: "retry" as const,
})

const ERASED_TABLES = [
	"automation_meta",
	"automation_details",
	"automation_versions",
	"automation_draft",
	"automation_state_kv",
	"automation_sample_pin",
	"automation_decision_feedback",
	"automation_session_cursors",
	"mcp_event_firings",
	"polling_cursors",
	"admission_runs",
]

export const makeAutomationStore = (sql: DoSql, now: () => number = Date.now) => {
	// Only live calls can finish writing. After a restart the next read can safely repair the index.
	let platformWriters = 0
	const runtimeStore = makeAutomationRuntimeStore(sql, now)
	const migrationReport = applyMigrations(sql, AUTOMATION_MIGRATIONS, now())

	const upsertConfig = (input: {
		readonly automationId: string
		readonly tenantId: string
		readonly name: string
		readonly status: AutomationConfigRecord["status"]
		readonly graphJson: string
		readonly maxConcurrency?: number
		readonly scheduleCron?: string | null
	}): AutomationConfigRecord => {
		const ts = now()
		const existing = sqlOne(sql, "SELECT version, created_at FROM automation_meta WHERE id = 1")
		const version = existing === undefined ? 1 : rowNumber(existing, "version") + 1
		const createdAt = existing === undefined ? ts : rowNumber(existing, "created_at")
		const maxConcurrency = Math.max(1, input.maxConcurrency ?? MAX_AUTOMATION_INFLIGHT_RUNS)
		sql.exec(
			"INSERT INTO automation_meta (id, automation_id, tenant_id, name, status, version, graph_json, max_concurrency, schedule_cron, created_at, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, status = excluded.status, version = excluded.version, graph_json = excluded.graph_json, max_concurrency = excluded.max_concurrency, schedule_cron = excluded.schedule_cron, updated_at = excluded.updated_at",
			input.automationId,
			input.tenantId,
			input.name,
			input.status,
			version,
			input.graphJson,
			maxConcurrency,
			input.scheduleCron ?? null,
			createdAt,
			ts,
		)
		return {
			automationId: input.automationId,
			tenantId: input.tenantId,
			name: input.name,
			status: input.status,
			version,
			graphJson: input.graphJson,
			maxConcurrency,
			scheduleCron: input.scheduleCron ?? null,
			createdAt,
			updatedAt: ts,
		}
	}

	const getConfig = (): AutomationConfigRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT automation_id, tenant_id, name, status, version, graph_json, max_concurrency, schedule_cron, created_at, updated_at FROM automation_meta WHERE id = 1",
		)
		if (row === undefined) {
			return null
		}
		const status = rowString(row, "status")
		return {
			automationId: rowString(row, "automation_id"),
			tenantId: rowString(row, "tenant_id"),
			name: rowString(row, "name"),
			status: status === "paused" || status === "archived" ? status : "active",
			version: rowNumber(row, "version"),
			graphJson: rowString(row, "graph_json"),
			maxConcurrency: rowNumber(row, "max_concurrency"),
			scheduleCron: rowNullableString(row, "schedule_cron"),
			createdAt: rowNumber(row, "created_at"),
			updatedAt: rowNumber(row, "updated_at"),
		}
	}

	const currentDraft = (draft: DraftGuard) => {
		const current = runtimeStore.getDraft()
		return (
			current?.base_version === draft.expected?.base_version &&
			current?.definition_json === draft.expected?.definition_json
		)
	}
	const guarded = (input: RevisionGuard) => {
		const config = getConfig()
		return config &&
			config.tenantId === input.workspace &&
			config.status !== "archived" &&
			runtimeStore.getDetails().revision === input.revision
			? config
			: null
	}
	const changeDraft = (input: RevisionGuard & DraftGuard & { readonly base: number }) =>
		sql.transaction(() => {
			if (!guarded(input) || !currentDraft(input)) {
				return false
			}
			runtimeStore.saveDraft(input.base, input.next)
			return true
		})
	/** Arms what starts an active Automation, in the transaction of the change that needs it. */
	const armAlarms = (
		{ schedule_json, polling_json }: AutomationDetailsRecord,
		accepted: "new" | "keep" | number | undefined,
	) => {
		const nowMs = now()
		// The armed alarm of a schedule that stays may be for a due run that has not started yet.
		const armed =
			accepted === "keep" &&
			sqlOne(sql, "SELECT 1 FROM alarm_jobs WHERE job_id = ?", SCHEDULE_JOB_ID) !== undefined
		const next = armed
			? undefined
			: nextScheduledAt(schedule_json, nowMs, accepted === "keep" ? undefined : accepted)
		if (next !== undefined) {
			saveAlarmJob(sql, scheduleJob(next, next))
		}
		const polling = decodeAutomationPolling(polling_json ?? undefined)
		if (polling === undefined) {
			return
		}
		const dueAt = nowMs + polling.every_seconds * 1000
		// A poll already due may be running with the configuration it read before, so it does not count.
		const waiting = sqlOne(
			sql,
			"SELECT 1 FROM alarm_jobs WHERE job_id = ? AND due_at > ? AND due_at <= ?",
			POLL_JOB_ID,
			nowMs,
			dueAt,
		)
		if (waiting === undefined) {
			saveAlarmJob(sql, pollJob(dueAt))
		}
	}

	const create = (input: Creation) =>
		sql.transaction(() => {
			const { name, graph_json, ...fields } = input.definition
			const config = upsertConfig({
				automationId: input.automationId,
				tenantId: input.workspace,
				name,
				status: "active",
				graphJson: graph_json,
				scheduleCron: input.scheduleCron,
			})
			const details = runtimeStore.patchDetailsInTransaction({
				...fields,
				metadata_json: input.metadata,
				parent_session_id: input.parentSessionId,
				revision: 1,
			})
			runtimeStore.recordVersion({ ...input.definition, version: 1 })
			for (const [key, value] of Object.entries(input.marks)) {
				setPollingCursor(key, value)
			}
			armAlarms(details, "new")
			return { config, details }
		})

	const publishRevision = (input: Publication) =>
		sql.transaction(() => {
			const config = guarded(input)
			if (!config || (input.draft && !currentDraft(input.draft))) {
				return { kind: "conflict", revision: runtimeStore.getDetails().revision } as const
			}
			const revision = input.revision + 1
			if (runtimeStore.getVersion(revision)) {
				throw new Error("Automation version already exists")
			}
			const { name, graph_json, ...fields } = input.definition
			const next = upsertConfig({
				...config,
				name,
				graphJson: graph_json,
				scheduleCron: input.scheduleCron,
			})
			const before = runtimeStore.getDetails()
			const sameSchedule = fields.schedule_json === before.schedule_json
			const rescheduled = before.pause_reason === SCHEDULE_EXHAUSTED && !sameSchedule
			const details = runtimeStore.patchDetailsInTransaction({
				...fields,
				revision,
				...(rescheduled ? { pause_reason: PAUSED_MANUALLY } : {}),
				...(input.metadata === undefined ? {} : { metadata_json: input.metadata }),
			})
			runtimeStore.recordVersion({ ...input.definition, version: revision })
			if (input.draft) {
				runtimeStore.saveDraft(0, input.draft.next)
			}
			if (next.status === "active") {
				armAlarms(details, sameSchedule ? "keep" : "new")
			}
			return { kind: "committed", config: next, details } as const
		})

	/** Pauses the Automation for a reason, or makes it active for `null`. Archived is final. */
	const setPauseReason = (pause_reason: string | null, acceptedOnceAt?: number) =>
		sql.transaction(() => {
			const config = getConfig()
			if (config === null || config.status === "archived") {
				return null
			}
			const status = pause_reason === null ? "active" : "paused"
			const details = runtimeStore.patchDetailsInTransaction({ pause_reason })
			if (status === "active") {
				armAlarms(details, config.status === "active" ? "keep" : acceptedOnceAt)
			}
			return { config: upsertConfig({ ...config, status }), details }
		})

	const archive = (input: {
		readonly workspaceId: string
		readonly parentSessionId?: string
		readonly expectedRevision?: number | undefined
	}) =>
		sql.transaction(() => {
			const config = getConfig()
			const details = runtimeStore.getDetails()
			if (
				config === null ||
				config.tenantId !== input.workspaceId ||
				(input.parentSessionId !== undefined && details.parent_session_id !== input.parentSessionId)
			) {
				return { kind: "not_found" } as const
			}
			if (input.expectedRevision !== undefined && input.expectedRevision !== details.revision) {
				return { kind: "conflict", revision: details.revision } as const
			}
			const changed = config.status !== "archived"
			const archived = changed ? upsertConfig({ ...config, status: "archived" }) : config
			const ts = now()
			if (details.archived_at === null) {
				sql.exec(
					"INSERT INTO automation_details (id, archived_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET archived_at = excluded.archived_at",
					ts,
				)
			}
			saveAlarmJob(sql, { jobId: ARCHIVE_JOB, kind: ARCHIVE_JOB, dueAt: ts, policy: "retry" })
			return {
				kind: "archived",
				config: archived,
				details: { ...details, archived_at: details.archived_at ?? ts },
				changed,
			} as const
		})

	const getPollingCursor = (cursorKey: string): string | null => {
		const row = sqlOne(
			sql,
			"SELECT cursor_value FROM polling_cursors WHERE cursor_key = ?",
			cursorKey,
		)
		return row === undefined ? null : rowString(row, "cursor_value")
	}

	const setPollingCursor = (
		cursorKey: string,
		cursorValue: string,
		expectedRevision?: number,
	): void => {
		if (expectedRevision !== undefined && runtimeStore.getDetails().revision !== expectedRevision) {
			return
		}
		sql.exec(
			"INSERT INTO polling_cursors (cursor_key, cursor_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(cursor_key) DO UPDATE SET cursor_value = excluded.cursor_value, updated_at = excluded.updated_at",
			cursorKey,
			cursorValue,
			now(),
		)
	}

	/** Deletes what this automation holds of a run's input, beside the run itself. */
	const forgetRunInput = async (runId: string): Promise<void> => {
		const run = automationRunPosition(runId)?.run ?? null
		if (run !== null) {
			runtimeStore.forgetDecisionAnswers(run)
		}
		sql.exec("UPDATE mcp_event_firings SET payload_json = '{}' WHERE run_id = ?", runId)
		for (const row of sqlAll(
			sql,
			"SELECT cursor_key, json_extract(cursor_value, '$.fingerprint') AS fingerprint FROM polling_cursors WHERE cursor_key GLOB ? AND json_extract(cursor_value, '$.run') = ?",
			`${RUN_IDEM_KEY}:${RUN_WITH_INPUT_SCOPE}:*`,
			run,
		)) {
			const fingerprint = rowString(row, "fingerprint")
			if (!isRunInputFingerprint(fingerprint)) {
				sql.exec(
					"UPDATE polling_cursors SET cursor_value = json_set(cursor_value, '$.fingerprint', ?) WHERE cursor_key = ?",
					await runInputFingerprint(fingerprint),
					rowString(row, "cursor_key"),
				)
			}
		}
	}

	const updateStats = (
		update: (current: AutomationInternalStats) => AutomationInternalStats,
	): void =>
		setPollingCursor(
			INTERNAL_STATS_CURSOR_KEY,
			JSON.stringify(update(parseAutomationStats(getPollingCursor(INTERNAL_STATS_CURSOR_KEY)))),
		)

	const pruneAdmissions = () => {
		for (const row of sqlAll(
			sql,
			"SELECT run_id, slot_id FROM admission_runs WHERE status IN ('completed', 'failed', 'cancelled', 'unstarted') AND finished_at < ? LIMIT 100",
			now() - ADMISSION_KEPT_MS,
		)) {
			sql.exec("DELETE FROM admission_runs WHERE run_id = ?", rowString(row, "run_id"))
			sql.exec(
				"DELETE FROM polling_cursors WHERE cursor_key = ?",
				rowNullableString(row, "slot_id"),
			)
		}
	}

	let checkedAt = 0
	const atCapacity = (activeCount: number): AdmitRunResult => {
		const ts = now()
		const due = ts - checkedAt >= ADMISSION_CHECK_INTERVAL_MS
		if (due) {
			checkedAt = ts
		}
		return {
			admitted: false,
			reason: "at_capacity",
			activeCount,
			unchecked: due
				? sqlAll(
						sql,
						"SELECT run_id FROM admission_runs WHERE status = 'running' AND admitted_at <= ?",
						ts - ADMISSION_CHECK_INTERVAL_MS,
					).map((row) => rowString(row, "run_id"))
				: [],
		}
	}

	/**
	 * Admits a run. Without `runId` the run takes the next run number, so starts that arrive
	 * together never share a number. A slot, such as a webhook delivery or a scheduled instant,
	 * admits one run: a later start for it names the first, or takes it over when `cutAdmittedAt`
	 * says that the start admitted at that time never made its run.
	 */
	const admitRun = (input: {
		readonly runId?: string
		readonly slotId?: string | null
		readonly platformAttempt?: string
		readonly allowPaused?: boolean
		readonly expectedRevision?: number
		readonly cutAdmittedAt?: number
	}): AdmitRunResult =>
		sql.transaction((): AdmitRunResult => {
			const config = getConfig()
			if (
				config === null ||
				config.status === "archived" ||
				(config.status === "paused" && input.allowPaused !== true)
			) {
				return { admitted: false, reason: "paused", activeCount: activeRunCount() }
			}
			if (
				input.expectedRevision !== undefined &&
				input.expectedRevision !== runtimeStore.getDetails().revision
			) {
				return { admitted: false, reason: "changed", activeCount: activeRunCount() }
			}
			if (input.runId !== undefined) {
				const existing = sqlOne(
					sql,
					"SELECT run_id FROM admission_runs WHERE run_id = ?",
					input.runId,
				)
				if (existing !== undefined) {
					const restarted = sqlOne(
						sql,
						"UPDATE admission_runs SET status = 'running', admitted_at = ?, finished_at = NULL WHERE run_id = ? AND status = 'unstarted' RETURNING run_id",
						now(),
						input.runId,
					)
					if (restarted !== undefined) {
						updateStats((stats) => ({ ...stats, last_run_at: now() }))
					}
					return { admitted: true, activeCount: activeRunCount(), runId: input.runId }
				}
			}
			if (input.slotId !== undefined && input.slotId !== null) {
				const first = sqlOne(
					sql,
					"SELECT run_id, status, admitted_at FROM admission_runs WHERE slot_id = ? ORDER BY admitted_at ASC LIMIT 1",
					input.slotId,
				)
				if (first !== undefined) {
					const runId = rowString(first, "run_id")
					const status = rowString(first, "status")
					const admittedAt = rowNumber(first, "admitted_at")
					const cut = status === "running" && admittedAt === input.cutAdmittedAt
					if (status === "unstarted" || cut) {
						const others = activeRunCount() - (cut ? 1 : 0)
						if (others >= config.maxConcurrency) {
							return atCapacity(others)
						}
						sql.exec(
							"UPDATE admission_runs SET status = 'running', admitted_at = ?, finished_at = NULL WHERE run_id = ?",
							now(),
							runId,
						)
						updateStats((stats) => ({ ...stats, last_run_at: now() }))
						const position = automationRunPosition(runId)
						return {
							admitted: true,
							activeCount: others + 1,
							runId,
							...(position === undefined ? {} : { runNumber: position.run }),
							restarted: true,
						}
					}
					if (
						input.platformAttempt !== undefined &&
						getPollingCursor(input.slotId) === input.platformAttempt
					) {
						const position = automationRunPosition(runId)
						if (position !== undefined) {
							return {
								admitted: true,
								activeCount: activeRunCount(),
								runId,
								runNumber: position.run,
							}
						}
					}
					return {
						admitted: false,
						reason: "duplicate",
						runId,
						...(status === "running" ? { admittedAt } : {}),
					}
				}
			}
			const currentActive = activeRunCount()
			if (currentActive >= config.maxConcurrency) {
				return atCapacity(currentActive)
			}
			let runId = input.runId
			let runNumber: number | undefined
			if (runId === undefined) {
				runNumber = runtimeStore.getDetails().runs_count + 1
				runId = automationRunId(config.automationId, runNumber)
				sql.exec(
					"INSERT INTO automation_details (id, runs_count) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET runs_count = excluded.runs_count",
					runNumber,
				)
			}
			pruneAdmissions()
			sql.exec(
				"INSERT INTO admission_runs (run_id, slot_id, status, admitted_at, finished_at) VALUES (?, ?, 'running', ?, NULL)",
				runId,
				input.slotId ?? null,
				now(),
			)
			if (
				input.platformAttempt !== undefined &&
				input.slotId !== undefined &&
				input.slotId !== null
			) {
				setPollingCursor(input.slotId, input.platformAttempt)
			}
			updateStats((stats) => ({ ...stats, last_run_at: now() }))
			return {
				admitted: true,
				activeCount: currentActive + 1,
				runId,
				...(runNumber === undefined ? {} : { runNumber }),
			}
		})

	/** The run that took a slot, unless that run never started. */
	const runOfSlot = (slotId: string): string | null => {
		const row = sqlOne(
			sql,
			"SELECT run_id FROM admission_runs WHERE slot_id = ? AND status != 'unstarted' ORDER BY admitted_at ASC LIMIT 1",
			slotId,
		)
		return row === undefined ? null : rowString(row, "run_id")
	}

	/**
	 * Gives a run's slot back. False when an earlier call already did. An `unstarted` run is started
	 * by the next start of its slot.
	 */
	const releaseRun = (runId: string, status: AdmissionEnd): boolean =>
		sqlOne(
			sql,
			"UPDATE admission_runs SET status = ?, finished_at = ? WHERE run_id = ? AND status = 'running' RETURNING run_id",
			status,
			now(),
			runId,
		) !== undefined

	/** Adds an ended run to the automation's totals, once however often its settlement is repeated. */
	const countRun = (
		runId: string,
		settlement: Pick<AutomationRunSettlement, "public_status" | "usage">,
	): void =>
		sql.transaction(() => {
			const first = sqlOne(
				sql,
				"UPDATE admission_runs SET counted_at = ? WHERE run_id = ? AND counted_at IS NULL RETURNING run_id",
				now(),
				runId,
			)
			if (first === undefined) {
				return
			}
			updateStats((stats) => withEndedRun(stats, settlement))
		})

	/**
	 * Pauses the automation for a run that ended with `reason`, once per run: a settlement delivered
	 * again leaves an automation that was turned back on alone. True while the pause for `reason` stands.
	 */
	const pauseAfterRun = (runId: string, reason: string): boolean => {
		const first = sqlOne(
			sql,
			"UPDATE admission_runs SET paused_at = ? WHERE run_id = ? AND paused_at IS NULL RETURNING run_id",
			now(),
			runId,
		)
		const config = getConfig()
		if (first !== undefined && config?.status === "active") {
			setPauseReason(reason)
			return true
		}
		return config?.status === "paused" && runtimeStore.getDetails().pause_reason === reason
	}

	/** Keeps how the newest ended run ended: an older run that ends later, or the same one again, changes nothing. */
	const recordRunEnd = (runId: string, outcome: AutomationLastRunOutcome): void => {
		const run = automationRunPosition(runId)?.run
		const status = getConfig()?.status
		if (run === undefined || status === undefined || status === "archived") {
			return
		}
		const last = Option.getOrUndefined(decodeStoredLastRun(getPollingCursor(LAST_RUN_KEY)))
		if (last === undefined || run > last.run) {
			setPollingCursor(LAST_RUN_KEY, JSON.stringify({ run, outcome, ended_at: now() }))
		}
	}

	const activeRunCount = (): number => {
		const row = sqlOne(sql, "SELECT COUNT(*) AS count FROM admission_runs WHERE status = 'running'")
		return row === undefined ? 0 : rowNumber(row, "count")
	}

	const eraseAll = (): void => {
		sql.transaction(() => {
			sql.exec("DELETE FROM alarm_jobs")
			for (const table of ERASED_TABLES) {
				sql.exec(`DELETE FROM ${table}`)
				// Refuses whatever a run or a request still at work writes later.
				sql.exec(
					`CREATE TRIGGER IF NOT EXISTS erased_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'automation erased'); END`,
				)
			}
		})
	}

	return {
		...runtimeStore,
		changeDraft,
		create,
		publishRevision,
		serializeRevision: Semaphore.makeUnsafe(1).withPermits(1),
		beginPlatformEdit: () => {
			platformWriters++
			return () => {
				platformWriters--
			}
		},
		getDetails: () => ({
			...runtimeStore.getDetails(),
			...(platformWriters > 0 ? { platformEditing: true } : {}),
		}),
		archive,
		migrationReport,
		upsertConfig,
		setPauseReason,
		getConfig,
		getRecord: (cursorKeys: ReadonlyArray<string>) => ({
			config: getConfig(),
			details: runtimeStore.getDetails(),
			cursors: cursorKeys.map(getPollingCursor),
		}),
		getPollingCursor,
		setPollingCursor,
		forgetRunInput,
		admitRun,
		runOfSlot,
		releaseRun,
		countRun,
		pauseAfterRun,
		recordRunEnd,
		activeRunCount,
		eraseAll,
	}
}

export type AutomationStore = ReturnType<typeof makeAutomationStore>

type AutomationRunStatus = "running" | "waiting" | "completed" | "failed" | "cancelled"

export interface AutomationRunMeta {
	readonly runId: string
	readonly automationId: string
	readonly tenantId: string
	readonly status: AutomationRunStatus
	readonly triggerJson: string
	readonly graphJson: string
	readonly outputsJson: string
	readonly error: string | null
	readonly strikeTimestamps: ReadonlyArray<number>
	readonly createdAt: number
	readonly updatedAt: number
	readonly finishedAt: number | null
}

export interface AutomationRunInit {
	readonly runId: string
	readonly automationId: string
	readonly tenantId: string
	readonly triggerJson: string
	readonly graphJson: string
	/** Stored together with a new run. */
	readonly details?: RunDetailsPatch
}

export interface InitializedAutomationRun extends AutomationRunMeta {
	/** Set when the object took the details; one of v0.0.9 does not know them. */
	readonly detailsStored?: true
}

/** What is left to tell others once a run has ended, kept until all of them have heard. */
export const AutomationRunSettlement = Schema.Struct({
	session_cursors: Schema.optionalKey(
		Schema.Record(
			Schema.String,
			Schema.Struct({ expected: Schema.NullOr(Schema.String), next: Schema.String }),
		),
	),
	public_status: Schema.Literals(["started", "succeeded", "skipped", "failed", "cancelled"]),
	usage: Schema.optionalKey(Schema.Struct({ steps: Schema.Int, tool_calls: Schema.Int })),
	/** the error type that also pauses the Automation */
	pause_reason: Schema.optionalKey(Schema.String),
})
export type AutomationRunSettlement = typeof AutomationRunSettlement.Type

export interface AutomationRunFinish {
	readonly status: "completed" | "failed" | "cancelled"
	readonly outputsJson: string
	readonly error: string | null
	readonly positionJson: string
	readonly settlement: AutomationRunSettlement
}

export interface RunWaitRecord {
	readonly waitId: string
	readonly nodeId: string
	readonly kind: string
	readonly status: "open" | "resolved" | "timed_out"
	readonly deadlineAt: number | null
	readonly signalPayloadJson: string | null
	readonly createdAt: number
	readonly resolvedAt: number | null
}

export interface RunForkBranchRecord {
	readonly branchId: string
	readonly forkNodeId: string
	readonly status: "running" | "completed" | "failed"
	readonly outputJson: string | null
	readonly createdAt: number
	readonly finishedAt: number | null
}

/** One item of a batch step: its Session running, or the outcome it ended with. */
export type RunBatchItemState =
	| {
			readonly type: "running"
			readonly sessionId: string
			readonly turn: number
			readonly since: number
	  }
	| { readonly type: "done"; readonly sessionId: string; readonly output: string }
	| {
			readonly type: "failed"
			readonly sessionId: string | null
			readonly errorType: string
			readonly message: string
	  }

export interface RunBatchItem {
	readonly index: number
	readonly state: RunBatchItemState
}

/** How many of a batch step's items have started, and how many of those still run. */
export interface RunBatchCounts {
	readonly started: number
	readonly running: number
	readonly done: number
	readonly failed: number
}

export interface RunStepRecord {
	readonly stepSeq: number
	readonly nodeId: string
	readonly stepSchemaVersion: number
	readonly status: string
	readonly inputJson: string
	readonly outputJson: string | null
	readonly error: string | null
	readonly startedAt: number
	readonly finishedAt: number | null
}

const decodeWaitRow = (row: SqlRow): RunWaitRecord => {
	const rawStatus = rowString(row, "status")
	const status: RunWaitRecord["status"] =
		rawStatus === "resolved" || rawStatus === "timed_out" ? rawStatus : "open"
	return {
		waitId: rowString(row, "wait_id"),
		nodeId: rowString(row, "node_id"),
		kind: rowString(row, "kind"),
		status,
		deadlineAt: rowNullableNumber(row, "deadline_at"),
		signalPayloadJson: rowNullableString(row, "signal_payload_json"),
		createdAt: rowNumber(row, "created_at"),
		resolvedAt: rowNullableNumber(row, "resolved_at"),
	}
}

const batchItemRow = (row: SqlRow): RunBatchItem => {
	const index = rowNumber(row, "idx")
	const sessionId = rowNullableString(row, "session_id")
	const status = rowString(row, "status")
	if (status === "running" && sessionId !== null) {
		return {
			index,
			state: {
				type: "running",
				sessionId,
				turn: rowNumber(row, "turn"),
				since: rowNumber(row, "since"),
			},
		}
	}
	if (status === "done" && sessionId !== null) {
		return {
			index,
			state: { type: "done", sessionId, output: rowNullableString(row, "output") ?? "" },
		}
	}
	return {
		index,
		state: {
			type: "failed",
			sessionId,
			errorType: rowNullableString(row, "error_type") ?? "workflow_batch_item_unreadable",
			message: rowNullableString(row, "error_message") ?? "This item's outcome could not be read.",
		},
	}
}

/** An item of a deleted run: how it ended, without what it said. */
export const withoutItemContents = (item: RunBatchItem): RunBatchItem => {
	const { state } = item
	return state.type === "done"
		? { ...item, state: { ...state, output: "" } }
		: state.type === "failed"
			? { ...item, state: { ...state, message: ERASED_MESSAGE } }
			: item
}

export const makeAutomationRunStore = (sql: DoSql, now: () => number = Date.now) => {
	const migrationReport = applyMigrations(sql, AUTOMATION_RUN_MIGRATIONS, now(), INITIAL_RUN_SCHEMA)

	// Once read, the record is there until the run is erased: a live run's writes ask nothing more.
	let hasRecord = false
	/**
	 * An erased run keeps its cancel mark without its record. A drive still at work elsewhere stops on
	 * the mark, and nothing it writes on the way is kept.
	 */
	const isErased = (): boolean =>
		!hasRecord &&
		sqlOne(
			sql,
			"SELECT 1 FROM run_details WHERE cancel_requested = 1 AND NOT EXISTS (SELECT 1 FROM run_meta)",
		) !== undefined

	const initRun = (input: AutomationRunInit): InitializedAutomationRun => {
		const { details } = input
		const existing = getRun()
		if (existing !== null) {
			return details === undefined ? existing : { ...existing, detailsStored: true }
		}
		if (isErased()) {
			throw new Error(`Automation run ${input.runId} is erased`)
		}
		const ts = now()
		sql.transaction(() => {
			if (details !== undefined) {
				patchDetails(details)
			}
			sql.exec(
				"INSERT INTO run_meta (id, run_id, automation_id, tenant_id, status, trigger_json, graph_json, outputs_json, error, strike_timestamps_json, created_at, updated_at, finished_at) VALUES (1, ?, ?, ?, 'running', ?, ?, '{}', NULL, '[]', ?, ?, NULL)",
				input.runId,
				input.automationId,
				input.tenantId,
				input.triggerJson,
				input.graphJson,
				ts,
				ts,
			)
		})
		const created = getRun()
		if (created === null) {
			throw new Error(`Failed to initialize AutomationRunDO ${input.runId}`)
		}
		return details === undefined ? created : { ...created, detailsStored: true }
	}

	const getRun = (): AutomationRunMeta | null => {
		const row = sqlOne(
			sql,
			"SELECT run_id, automation_id, tenant_id, status, trigger_json, graph_json, outputs_json, error, strike_timestamps_json, created_at, updated_at, finished_at FROM run_meta WHERE id = 1",
		)
		if (row === undefined) {
			return null
		}
		hasRecord = true
		const rawStatus = rowString(row, "status")
		const status: AutomationRunStatus =
			rawStatus === "waiting" ||
			rawStatus === "completed" ||
			rawStatus === "failed" ||
			rawStatus === "cancelled"
				? rawStatus
				: "running"
		return {
			runId: rowString(row, "run_id"),
			automationId: rowString(row, "automation_id"),
			tenantId: rowString(row, "tenant_id"),
			status,
			triggerJson: rowString(row, "trigger_json"),
			graphJson: rowString(row, "graph_json"),
			outputsJson: rowString(row, "outputs_json"),
			error: rowNullableString(row, "error"),
			strikeTimestamps: decodeStrikeTimestamps(rowString(row, "strike_timestamps_json")),
			createdAt: rowNumber(row, "created_at"),
			updatedAt: rowNumber(row, "updated_at"),
			finishedAt: rowNullableNumber(row, "finished_at"),
		}
	}

	const recordStep = (input: RunStepInput): RunStepRecord => {
		const ts = now()
		const step = {
			nodeId: input.nodeId,
			stepSchemaVersion: input.stepSchemaVersion ?? CURRENT_STEP_SCHEMA_VERSION,
			status: input.status,
			inputJson: input.inputJson,
			outputJson: input.outputJson ?? null,
			error: input.error ?? null,
			startedAt: ts,
			finishedAt: input.status === "running" ? null : ts,
		}
		if (isErased()) {
			return { stepSeq: 0, ...step }
		}
		const row = sqlOne(
			sql,
			"INSERT INTO run_steps (node_id, step_schema_version, status, input_json, output_json, error, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING step_seq",
			step.nodeId,
			step.stepSchemaVersion,
			step.status,
			step.inputJson,
			step.outputJson,
			step.error,
			step.startedAt,
			step.finishedAt,
		)
		if (row === undefined) {
			throw new Error("Failed to read back inserted run_steps row")
		}
		return { stepSeq: rowNumber(row, "step_seq"), ...step }
	}

	const listSteps = (limit = 200): ReadonlyArray<RunStepRecord> =>
		sqlAll(
			sql,
			"SELECT step_seq, node_id, step_schema_version, status, input_json, output_json, error, started_at, finished_at FROM run_steps ORDER BY step_seq ASC LIMIT ?",
			limit,
		).map((row) => ({
			stepSeq: rowNumber(row, "step_seq"),
			nodeId: rowString(row, "node_id"),
			stepSchemaVersion: rowNumber(row, "step_schema_version"),
			status: rowString(row, "status"),
			inputJson: rowString(row, "input_json"),
			outputJson: rowNullableString(row, "output_json"),
			error: rowNullableString(row, "error"),
			startedAt: rowNumber(row, "started_at"),
			finishedAt: rowNullableNumber(row, "finished_at"),
		}))

	const getWait = (waitId: string): RunWaitRecord | null => {
		const row = sqlOne(
			sql,
			"SELECT wait_id, node_id, kind, status, deadline_at, signal_payload_json, created_at, resolved_at FROM run_waits WHERE wait_id = ?",
			waitId,
		)
		return row === undefined ? null : decodeWaitRow(row)
	}

	const openWait = (input: {
		readonly waitId: string
		readonly nodeId: string
		readonly kind: string
		readonly deadlineAt?: number | null
	}): RunWaitRecord => {
		const ts = now()
		if (!isErased()) {
			sql.transaction(() => {
				sql.exec(
					"INSERT INTO run_waits (wait_id, node_id, kind, status, deadline_at, signal_payload_json, created_at, resolved_at) VALUES (?, ?, ?, 'open', ?, NULL, ?, NULL)",
					input.waitId,
					input.nodeId,
					input.kind,
					input.deadlineAt ?? null,
					ts,
				)
				sql.exec(
					"UPDATE run_meta SET status = 'waiting', updated_at = ? WHERE id = 1 AND status NOT IN ('completed', 'failed', 'cancelled')",
					ts,
				)
			})
		}
		return {
			waitId: input.waitId,
			nodeId: input.nodeId,
			kind: input.kind,
			status: "open",
			deadlineAt: input.deadlineAt ?? null,
			signalPayloadJson: null,
			createdAt: ts,
			resolvedAt: null,
		}
	}

	const resolveWait = (waitId: string, signalPayloadJson: string, timedOut = false): boolean => {
		const meta = getRun()
		if (
			meta !== null &&
			(meta.status === "completed" || meta.status === "failed" || meta.status === "cancelled")
		) {
			return false
		}
		const existing = getWait(waitId)
		if (existing === null || existing.status !== "open") {
			return false
		}
		const ts = now()
		if (!timedOut && answerExpired(existing, ts) && waitAnswer(signalPayloadJson) !== "cancelled") {
			return false
		}
		sql.transaction(() => {
			sql.exec(
				"UPDATE run_waits SET status = ?, signal_payload_json = ?, resolved_at = ? WHERE wait_id = ?",
				timedOut ? "timed_out" : "resolved",
				signalPayloadJson,
				ts,
				waitId,
			)
			const remainingOpen = sqlOne(
				sql,
				"SELECT COUNT(*) AS count FROM run_waits WHERE status = 'open'",
			)
			if ((remainingOpen === undefined ? 0 : rowNumber(remainingOpen, "count")) === 0) {
				sql.exec(
					"UPDATE run_meta SET status = 'running', updated_at = ? WHERE id = 1 AND status = 'waiting'",
					ts,
				)
			}
		})
		return true
	}

	const openForkBranch = (branchId: string, forkNodeId: string): void => {
		// Refused rather than ignored: the caller would start a branch that no erasure reaches.
		if (isErased()) {
			throw new Error("The automation run is erased")
		}
		sql.exec(
			"INSERT OR IGNORE INTO run_branches (branch_id, fork_node_id, status, output_json, created_at, finished_at) VALUES (?, ?, 'running', NULL, ?, NULL)",
			branchId,
			forkNodeId,
			now(),
		)
	}

	const settleForkBranch = (
		branchId: string,
		status: "completed" | "failed",
		outputJson: string,
	): ForkBranchSettleResult => {
		if (isErased()) {
			return { allSettled: false }
		}
		const row = sqlOne(
			sql,
			"SELECT fork_node_id, status FROM run_branches WHERE branch_id = ?",
			branchId,
		)
		if (row === undefined) {
			throw new Error(`Unknown branch ${branchId}`)
		}
		const forkNodeId = rowString(row, "fork_node_id")
		if (rowString(row, "status") === "running") {
			sql.exec(
				"UPDATE run_branches SET status = ?, output_json = ?, finished_at = ? WHERE branch_id = ?",
				status,
				outputJson,
				now(),
				branchId,
			)
		}
		const open = sqlOne(
			sql,
			"SELECT COUNT(*) AS count FROM run_branches WHERE fork_node_id = ? AND status = 'running'",
			forkNodeId,
		)
		return { allSettled: (open === undefined ? 0 : rowNumber(open, "count")) === 0 }
	}

	const listForkBranches = (forkNodeId: string): ReadonlyArray<RunForkBranchRecord> =>
		sqlAll(
			sql,
			"SELECT branch_id, fork_node_id, status, output_json, created_at, finished_at FROM run_branches WHERE fork_node_id = ? ORDER BY created_at ASC, branch_id ASC",
			forkNodeId,
		).map((row) => {
			const rawStatus = rowString(row, "status")
			const status: RunForkBranchRecord["status"] =
				rawStatus === "completed" || rawStatus === "failed" ? rawStatus : "running"
			return {
				branchId: rowString(row, "branch_id"),
				forkNodeId: rowString(row, "fork_node_id"),
				status,
				outputJson: rowNullableString(row, "output_json"),
				createdAt: rowNumber(row, "created_at"),
				finishedAt: rowNullableNumber(row, "finished_at"),
			}
		})

	const recordRecoveryStrike = (atMs: number = now()): RecoveryStrikeResult => {
		const meta = getRun()
		if (meta === null || meta.status !== "running") {
			return { exhausted: false, strikesInWindow: 0 }
		}
		const outcome = recordWindowedRecoveryStrike(meta.strikeTimestamps, atMs)
		sql.exec(
			"UPDATE run_meta SET strike_timestamps_json = ?, status = ?, error = ?, updated_at = ?, finished_at = ? WHERE id = 1",
			JSON.stringify(outcome.strikes),
			outcome.exhausted ? "failed" : meta.status,
			outcome.exhausted ? RECOVERY_STRIKE_EXHAUSTED_MESSAGE : meta.error,
			atMs,
			outcome.exhausted ? atMs : meta.finishedAt,
		)
		return { exhausted: outcome.exhausted, strikesInWindow: outcome.strikesInWindow }
	}

	/** Ends the run. False when it had already ended; one its strikes failed has no outcome yet. */
	const finishRun = (finish: Omit<AutomationRunFinish, "settlement">): boolean => {
		const ts = now()
		const ended = sql.transaction(() => {
			const written = sqlOne(
				sql,
				"UPDATE run_meta SET status = ?, outputs_json = ?, error = ?, updated_at = ?, finished_at = ? WHERE id = 1 AND (finished_at IS NULL OR outputs_json = '{}') RETURNING id",
				finish.status,
				finish.outputsJson,
				finish.error,
				ts,
				ts,
			)
			if (written === undefined) {
				return false
			}
			sql.exec(
				"UPDATE run_waits SET status = 'resolved', resolved_at = ? WHERE status = 'open'",
				ts,
			)
			return true
		})
		if (ended) {
			runRuntimeStore.patchDetails({ position_json: finish.positionJson })
		}
		return ended
	}

	// A non-idempotent action claims its marker before it is sent. A second claim, after a Worker
	// restart, finds the marker taken and reports the outcome as unconfirmed instead of resending.
	const claimDispatch = (marker: string): boolean =>
		!isErased() &&
		sqlOne(
			sql,
			"INSERT INTO run_dispatch_claims (marker, claimed_at) VALUES (?, ?) ON CONFLICT (marker) DO NOTHING RETURNING marker",
			marker,
			now(),
		) !== undefined

	const isDispatchClaimed = (marker: string): boolean =>
		sqlOne(sql, "SELECT 1 AS claimed FROM run_dispatch_claims WHERE marker = ?", marker) !==
		undefined

	const getModelSpend = (): ModelSpendTotals => {
		const row = sqlOne(
			sql,
			"SELECT COALESCE(SUM(cost_micro_usd), 0) AS spent, COALESCE(SUM(1 - priced), 0) AS unpriced FROM run_model_requests",
		)
		return row === undefined
			? { spent_micro_usd: 0, unpriced_requests: 0 }
			: { spent_micro_usd: rowNumber(row, "spent"), unpriced_requests: rowNumber(row, "unpriced") }
	}
	const getWorkspaceModelSpend = (): RunModelSpend => {
		const totals = getModelSpend()
		if (totals.unpriced_requests === 0) {
			return totals
		}
		// Every applicable window and reset that covers an earlier unpriced request covers the latest one too.
		const pending = sqlOne(
			sql,
			"SELECT request_id, json_extract(payload_json, '$.occurred_at_ms') AS at FROM run_model_requests WHERE priced = 0 AND next_attempt_at IS NOT NULL ORDER BY at DESC LIMIT 1",
		)
		return {
			...totals,
			pending_unpriced:
				pending === undefined
					? null
					: { id: rowString(pending, "request_id"), occurred_at_ms: rowNumber(pending, "at") },
		}
	}

	const getTotalSpend = (): RunBudgetSpend => {
		const steps = getModelSpend()
		const reported = sqlOne(
			sql,
			"SELECT COALESCE(SUM(spent_micro_usd), 0) AS spent, COALESCE(SUM(unpriced_requests), 0) AS unpriced, COALESCE(SUM(unpriced_micro_usd), 0) AS unpriced_spend, COALESCE(SUM(unpriced_requests > 0 AND unpriced_micro_usd IS NULL), 0) AS unbounded FROM run_budget_spend",
		)
		// A step's request has no known maximum.
		const unbounded =
			steps.unpriced_requests + (reported === undefined ? 0 : rowNumber(reported, "unbounded"))
		return reported === undefined
			? { ...steps, unpriced_micro_usd: unbounded > 0 ? null : 0 }
			: {
					spent_micro_usd: steps.spent_micro_usd + rowNumber(reported, "spent"),
					unpriced_requests: steps.unpriced_requests + rowNumber(reported, "unpriced"),
					unpriced_micro_usd: unbounded > 0 ? null : rowNumber(reported, "unpriced_spend"),
				}
	}

	const getBudgetUse = (): RunBudgetUse | null => {
		const run = sqlOne(
			sql,
			"SELECT json_extract(NULLIF(graph_json, ''), '$.run_budget_micro_usd') AS budget FROM run_meta WHERE id = 1",
		)
		const limit = run === undefined ? null : rowNullableNumber(run, "budget")
		return limit === null ? null : { limit_micro_usd: limit, ...getTotalSpend() }
	}

	// A last agent step ends its run when its Session starts, so the budget still holds that first turn.
	// A turn someone starts after the run has ended is not the run's.
	const reportBudgetSpend = (report?: RunBudgetReport): RunBudgetAnswer =>
		sql.transaction(() => {
			const run = sqlOne(
				sql,
				"SELECT run_id, json_extract(NULLIF(graph_json, ''), '$.run_budget_micro_usd') AS budget, json_extract(NULLIF(trigger_json, ''), '$.parent_budget_run_id') AS above FROM run_meta WHERE id = 1 AND (finished_at IS NULL OR ?)",
				report?.turn === 1 ? 1 : 0,
			)
			if (run === undefined) {
				return { standing: "open" }
			}
			const budget = rowNullableNumber(run, "budget")
			const above = rowNullableString(run, "above")
			if (budget === null && above === null) {
				return { standing: "open" }
			}
			if (report !== undefined) {
				sql.exec(
					"INSERT INTO run_budget_spend (payer_id, spent_micro_usd, unpriced_requests, unpriced_micro_usd) VALUES (?, ?, ?, ?) ON CONFLICT (payer_id) DO UPDATE SET spent_micro_usd = MAX(spent_micro_usd, excluded.spent_micro_usd), unpriced_requests = MAX(unpriced_requests, excluded.unpriced_requests), unpriced_micro_usd = CASE WHEN excluded.unpriced_micro_usd IS NULL OR (unpriced_requests > 0 AND unpriced_micro_usd IS NULL) THEN NULL ELSE MAX(COALESCE(unpriced_micro_usd, 0), excluded.unpriced_micro_usd) END",
					report.payer_id,
					report.spent_micro_usd,
					report.unpriced_requests,
					report.unpriced_micro_usd ?? (report.unpriced_requests > 0 ? null : 0),
				)
			}
			const spend = getTotalSpend()
			const standing =
				budget === null
					? "open"
					: spend.spent_micro_usd + (spend.unpriced_micro_usd ?? 0) >= budget
						? "budget_reached"
						: spend.unpriced_micro_usd === null
							? "budget_unavailable"
							: "within"
			return {
				standing,
				...(above === null
					? {}
					: {
							above: {
								run_id: above,
								report: {
									payer_id: rowString(run, "run_id"),
									...spend,
									...(report?.turn === undefined ? {} : { turn: report.turn }),
								},
							},
						}),
			}
		})

	// A request is kept once, so one taken up again after a crash is neither counted nor sent twice.
	const recordModelRequest = (usage: RunModelUsage, priced: boolean): RecordedModelRequest =>
		sql.transaction(() => {
			if (isErased()) {
				return getModelSpend()
			}
			const ts = now()
			const row = sqlOne(
				sql,
				"INSERT INTO run_model_requests (request_id, payload_json, cost_micro_usd, priced, queued_at, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (request_id) DO NOTHING RETURNING 1",
				usage.id,
				JSON.stringify(priced ? usage : { ...usage, unpriced: true }),
				usage.cost_micro_usd,
				priced ? 1 : 0,
				ts,
				ts,
			)
			if (row !== undefined) {
				return { ...getModelSpend(), stored: true }
			}
			const previous = sqlOne(
				sql,
				"SELECT payload_json FROM run_model_requests WHERE request_id = ?",
				usage.id,
			)
			if (previous === undefined) {
				throw new Error("Missing conflicting model request")
			}
			const { input_tokens, output_tokens, cost_micro_usd, unpriced } = decodeRunModelUsage(
				rowString(previous, "payload_json"),
			)
			return {
				...getModelSpend(),
				stored: false,
				previous: {
					input_tokens,
					output_tokens,
					cost_micro_usd,
					unpriced: unpriced ?? false,
				},
			}
		})

	const pendingModelDebit = (id: string): RecordedModelRequest["pending_delivery"] => {
		const row = sqlOne(
			sql,
			"SELECT payload_json FROM run_model_requests WHERE request_id = ? AND next_attempt_at IS NOT NULL",
			id,
		)
		if (row === undefined) {
			return undefined
		}
		const { total_tokens, cost_micro_usd, occurred_at_ms, unpriced } = decodeRunModelUsage(
			rowString(row, "payload_json"),
		)
		return { total_tokens, cost_micro_usd, occurred_at_ms, unpriced: unpriced ?? false }
	}

	const nextUsageAttemptAt = (): number | null => {
		const row = sqlOne(sql, "SELECT MIN(next_attempt_at) AS at FROM run_model_requests")
		return row === undefined ? null : rowNullableNumber(row, "at")
	}

	const flushUsageOutbox = (
		deliver: (usage: RunModelUsage) => Promise<void>,
		nowMs: number,
		onStuck?: () => void,
	): Promise<SqlOutboxDrainResult> =>
		drainSqlOutbox<RunUsageOutboxItem>({
			sql,
			nowMs,
			batchSize: MAX_USAGE_FLUSH_BATCH,
			selectDue: (ts, limit) =>
				sqlAll(
					sql,
					"SELECT request_id, payload_json, queued_at, attempts, next_attempt_at FROM run_model_requests WHERE next_attempt_at <= ? ORDER BY queued_at ASC LIMIT ?",
					ts,
					limit,
				).map((row) => ({
					requestId: rowString(row, "request_id"),
					payloadJson: rowString(row, "payload_json"),
					queuedAt: rowNumber(row, "queued_at"),
					dueAt: rowNumber(row, "next_attempt_at"),
					attempts: rowNumber(row, "attempts"),
				})),
			claimRow: (item, claimUntilMs, claimId) => {
				sql.exec(
					"UPDATE run_model_requests SET next_attempt_at = ?, claim_id = ? WHERE request_id = ?",
					claimUntilMs,
					claimId,
					item.requestId,
				)
			},
			deliver: (item) => deliver(decodeRunModelUsage(item.payloadJson)),
			deleteRow: (item, claimId) =>
				sqlOne(
					sql,
					"UPDATE run_model_requests SET next_attempt_at = NULL, last_error = NULL, claim_id = NULL WHERE request_id = ? AND claim_id = ? RETURNING 1",
					item.requestId,
					claimId,
				) !== undefined,
			recordFailure: (item, failure, claimId) =>
				sqlOne(
					sql,
					"UPDATE run_model_requests SET attempts = ?, next_attempt_at = ?, last_error = ?, claim_id = NULL WHERE request_id = ? AND claim_id = ? RETURNING 1",
					failure.attempts,
					failure.nextAttemptAt,
					failure.lastError,
					item.requestId,
					claimId,
				) !== undefined,
			countRemaining: () => {
				const row = sqlOne(
					sql,
					"SELECT COUNT(*) AS count FROM run_model_requests WHERE next_attempt_at IS NOT NULL",
				)
				return row === undefined ? 0 : rowNumber(row, "count")
			},
			...(onStuck === undefined ? {} : { onStuck }),
		})

	const runRuntimeStore = makeAutomationRunRuntimeStore(sql, recordStep)
	const patchDetails: typeof runRuntimeStore.patchDetails = (patch) => {
		if (isErased()) {
			return runRuntimeStore.getDetails()
		}
		sealed = patch.delivery_sealed ?? sealed
		return runRuntimeStore.patchDetails(patch)
	}

	let sealed: boolean | undefined
	const isSealed = () => (sealed ??= runRuntimeStore.getDetails().delivery_sealed)

	const dropContents = (): void => {
		const run = getRun()
		if (run === null) {
			return
		}
		const { meta, details } = withoutRunContents(run, runRuntimeStore.getDetails())
		sql.exec(
			"UPDATE run_meta SET trigger_json = ?, outputs_json = ?, error = ? WHERE id = 1",
			meta.triggerJson,
			meta.outputsJson,
			meta.error,
		)
		runRuntimeStore.patchDetails(details)
		sql.exec("UPDATE run_steps SET input_json = '{}', output_json = NULL, error = NULL")
		sql.exec("UPDATE run_waits SET signal_payload_json = NULL")
		sql.exec("UPDATE run_branches SET output_json = NULL")
		sql.exec("UPDATE run_batch_items SET output = NULL, error_message = NULL")
	}

	/** A branch still at work when its run was deleted writes on, and nothing it says is kept. */
	const dropping =
		<A extends ReadonlyArray<unknown>, R>(write: (...args: A) => R) =>
		(...args: A): R => {
			const written = write(...args)
			if (isSealed()) {
				dropContents()
			}
			return written
		}

	/**
	 * Deletes what the run was given and what it made, and seals it. Returns the inline branches to do
	 * the same to; asked again, it answers the same.
	 */
	const eraseContents = (): ReadonlyArray<string> => {
		patchDetails({ delivery_sealed: true })
		dropContents()
		return inlineBranches()
	}

	const inlineBranches = (): ReadonlyArray<string> =>
		sqlAll(
			sql,
			String.raw`SELECT branch_id FROM run_branches WHERE branch_id LIKE 'wfbranch\_%' ESCAPE '\'`,
		).map((row) => rowString(row, "branch_id"))

	/** Keeps one item's state; an item that already has an outcome keeps it. */
	const putBatchItem = (node: string, visit: number, item: RunBatchItem): void => {
		if (isErased()) {
			return
		}
		const { state } = item
		sql.exec(
			"INSERT INTO run_batch_items (node_id, visit, idx, status, session_id, turn, since, output, error_type, error_message, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (node_id, visit, idx) DO UPDATE SET status = excluded.status, session_id = excluded.session_id, turn = excluded.turn, since = excluded.since, output = excluded.output, error_type = excluded.error_type, error_message = excluded.error_message, updated_at = excluded.updated_at WHERE run_batch_items.status = 'running'",
			node,
			visit,
			item.index,
			state.type,
			state.sessionId,
			state.type === "running" ? state.turn : null,
			state.type === "running" ? state.since : null,
			state.type === "done" ? state.output : null,
			state.type === "failed" ? state.errorType : null,
			state.type === "failed" ? state.message : null,
			now(),
		)
	}

	const listBatchItems = (input: {
		readonly node: string
		readonly visit: number
		readonly status?: RunBatchItemState["type"]
		readonly afterIndex?: number
		readonly limit: number
	}): ReadonlyArray<RunBatchItem> =>
		sqlAll(
			sql,
			input.status === undefined
				? "SELECT idx, status, session_id, turn, since, output, error_type, error_message FROM run_batch_items WHERE node_id = ? AND visit = ? AND idx > ? ORDER BY idx LIMIT ?"
				: "SELECT idx, status, session_id, turn, since, output, error_type, error_message FROM run_batch_items WHERE node_id = ? AND visit = ? AND idx > ? AND status = ? ORDER BY idx LIMIT ?",
			...(input.status === undefined
				? [input.node, input.visit, input.afterIndex ?? -1, input.limit]
				: [input.node, input.visit, input.afterIndex ?? -1, input.status, input.limit]),
		).map(batchItemRow)

	/** The newest visit of a batch step that has items, or null when it has none. */
	const latestBatchVisit = (node: string): number | null => {
		const row = sqlOne(
			sql,
			"SELECT MAX(visit) AS visit FROM run_batch_items WHERE node_id = ?",
			node,
		)
		return row === undefined ? null : rowNullableNumber(row, "visit")
	}

	const countBatchItems = (node: string, visit: number): RunBatchCounts => {
		const counts = { started: 0, running: 0, done: 0, failed: 0 }
		for (const row of sqlAll(
			sql,
			"SELECT status, COUNT(*) AS count FROM run_batch_items WHERE node_id = ? AND visit = ? GROUP BY status",
			node,
			visit,
		)) {
			const count = rowNumber(row, "count")
			const status = rowString(row, "status")
			counts.started += count
			if (status === "running" || status === "done" || status === "failed") {
				counts[status] += count
			}
		}
		return counts
	}

	/**
	 * Erases the run and returns the inline branches to erase with it. Their ids stay, so an erasure
	 * cut before it reached them finds them again.
	 */
	const eraseAll = (): ReadonlyArray<string> =>
		sql.transaction(() => {
			hasRecord = false
			runRuntimeStore.eraseRuntimeTables()
			sql.exec("INSERT INTO run_details (id, cancel_requested) VALUES (1, 1)")
			sql.exec("DELETE FROM run_steps")
			sql.exec("DELETE FROM run_waits")
			sql.exec(
				String.raw`DELETE FROM run_branches WHERE branch_id NOT LIKE 'wfbranch\_%' ESCAPE '\'`,
			)
			sql.exec("UPDATE run_branches SET output_json = NULL")
			sql.exec("DELETE FROM run_batch_items")
			sql.exec("DELETE FROM run_dispatch_claims")
			sql.exec("DELETE FROM run_model_requests")
			sql.exec("DELETE FROM run_budget_spend")
			sql.exec("DELETE FROM alarm_jobs")
			sql.exec("DELETE FROM run_meta")
			return inlineBranches()
		})

	return {
		...runRuntimeStore,
		patchDetails: dropping(patchDetails),
		isErased,
		migrationReport,
		initRun,
		getRun,
		recordStep: dropping(recordStep),
		listSteps,
		getWait,
		openWait,
		resolveWait: dropping(resolveWait),
		openForkBranch,
		settleForkBranch: dropping(settleForkBranch),
		listForkBranches,
		putBatchItem: dropping(putBatchItem),
		listBatchItems,
		countBatchItems,
		latestBatchVisit,
		recordRecoveryStrike,
		claimDispatch,
		isDispatchClaimed,
		getModelSpend,
		getWorkspaceModelSpend,
		reportBudgetSpend,
		getBudgetUse,
		recordModelRequest,
		pendingModelDebit,
		nextUsageAttemptAt,
		flushUsageOutbox,
		finishRun: dropping(finishRun),
		eraseContents,
		eraseAll,
	}
}

export type AutomationRunStore = ReturnType<typeof makeAutomationRunStore>

/** Durable retry for the Tenant projection of an archived Automation. */
export const ARCHIVE_JOB = "automation_archive"
