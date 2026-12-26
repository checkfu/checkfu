import {
	AutomationId,
	UPCOMING_FIRINGS,
	automationRunId,
	automationWaitDeadline,
	decodeAutomationPolling,
	decodePlatformAutomationConfig,
	firingsAhead,
	publicSchedule,
	upcomingOccurrences,
} from "@checkfu/domain/Automation"
import { resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import { InboundBindingType } from "@checkfu/sdk/InboundSources"
import { SessionId, WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { Inbound } from "../Incoming/Inbound.ts"
import {
	parseAutomationScheduleJson,
	parseRunOutcome,
	openWaitOf,
	parseRunPosition,
	parseRunProgress,
	parseRunTrigger,
	toDomainTrigger,
	storedTriggerContext,
	withOpeningError,
} from "../Workflow/AutomationRunRecords.ts"
import type { AutomationInternalStats, StoredActiveWait } from "../Workflow/AutomationRunRecords.ts"
import type {
	AutomationConfigRecord,
	AutomationDetailsRecord,
	AutomationRunDetailsRecord,
	AutomationRunMeta,
	AutomationVersionRecord,
} from "../Workflow/AutomationStore.ts"
import type {
	Automation as AutomationResource,
	AutomationRun,
	AutomationRunFirstTurn,
	AutomationRunQueued,
	AutomationVersion,
} from "./Api.ts"
import { graphOfSnapshot } from "./AutomationGraphValidation.ts"
import { sessionInputsOfSnapshot } from "./AutomationSessionInputs.ts"

type IncomingTriggers = NonNullable<AutomationResource["triggers"]>["incoming"]

export interface AutomationRecordData {
	readonly config: AutomationConfigRecord
	readonly details: AutomationDetailsRecord
	readonly stats: AutomationInternalStats
}

const agentResource = (id: string | null, version: number | null, profile?: string | null) =>
	id === null || id === "" || version === null || version <= 0
		? null
		: { id, version, ...(profile ? { profile } : {}) }

const automationResource = (
	{ config, details, stats }: AutomationRecordData,
	now: number,
	incoming: IncomingTriggers = [],
): AutomationResource => {
	const domainSchedule = parseAutomationScheduleJson(details.schedule_json)
	const schedule = publicSchedule(domainSchedule)
	const poll = decodeAutomationPolling(details.polling_json ?? undefined)
	const platform = decodePlatformAutomationConfig(details.platform_config_json ?? undefined)
	const upcoming =
		domainSchedule?.type === "cron"
			? upcomingOccurrences(
					domainSchedule.expression,
					domainSchedule.timezone,
					now,
					UPCOMING_FIRINGS,
				)
			: domainSchedule?.type === "once"
				? [details.schedule_retry_at ?? domainSchedule.at].filter((at) => at > now)
				: []
	const sessionInputsText =
		details.session_inputs_json === "" || details.session_inputs_json === "{}"
			? undefined
			: details.session_inputs_json
	const text = details.text === "" ? null : details.text
	return {
		id: AutomationId.make(config.automationId),
		type: "automation",
		...(details.parent_session_id === null
			? {}
			: { creator_session_id: SessionId.make(details.parent_session_id) }),
		name: config.name,
		description: details.description,
		environment_id: details.environment_id === "" ? null : details.environment_id,
		schedule,
		status: config.status,
		pause_reason: config.status === "paused" ? details.pause_reason : null,
		revision: details.revision,
		last_run_at: stats.last_run_at === null ? null : DateTime.makeUnsafe(stats.last_run_at),
		created_at: DateTime.makeUnsafe(config.createdAt),
		updated_at: DateTime.makeUnsafe(config.updatedAt),
		archived_at: details.archived_at === null ? null : DateTime.makeUnsafe(details.archived_at),
		...resourceMetadataFields(details.metadata_json),
		...sessionInputsOfSnapshot(sessionInputsText),
		...graphOfSnapshot(config.graphJson === "" ? undefined : config.graphJson),
		...(details.platform_config_json === null ? {} : { platform_triggers: platform }),
		...(poll === undefined ? {} : { polling: poll }),
		triggers: {
			manual: true,
			schedule,
			platform,
			polling: poll !== undefined,
			incoming,
		},
		agent: agentResource(
			details.agent_id || null,
			details.agent_version || null,
			details.agent_profile,
		),
		initial_events:
			text === null ? null : [{ type: "user.message", content: [{ type: "text", text }] }],
		...(stats.last_run === undefined
			? {}
			: {
					last_run: {
						id: automationRunId(config.automationId, stats.last_run.run),
						run: stats.last_run.run,
						outcome: stats.last_run.outcome,
						ended_at: DateTime.makeUnsafe(stats.last_run.ended_at),
					},
				}),
		run_count: details.runs_count,
		started_count: stats.started_count,
		skipped_count: stats.skipped_count,
		...(stats.workflow_usage === undefined ? {} : { workflow_usage: stats.workflow_usage }),
		...(stats.last_poll === undefined || stats.last_poll.polling !== details.polling_json
			? {}
			: {
					last_poll: {
						at: DateTime.makeUnsafe(stats.last_poll.at),
						problem: stats.last_poll.problem,
					},
				}),
		upcoming_runs_at:
			config.status === "active"
				? firingsAhead(upcoming, now).map((at) => DateTime.makeUnsafe(at))
				: [],
	}
}

export const automationVersionResource = (
	automation_id: AutomationId,
	record: AutomationVersionRecord,
): AutomationVersion => {
	const poll = decodeAutomationPolling(record.polling_json ?? undefined)
	const sessionInputsText =
		record.session_inputs_json === "" || record.session_inputs_json === "{}"
			? undefined
			: record.session_inputs_json
	const text = record.text === "" ? null : record.text
	return {
		type: "automation_version",
		automation_id,
		revision: record.version,
		created_at: DateTime.makeUnsafe(record.created_at),
		name: record.name,
		description: record.description,
		agent: agentResource(
			record.agent_id || null,
			record.agent_version || null,
			record.agent_profile,
		),
		environment_id: record.environment_id === "" ? null : record.environment_id,
		initial_events:
			text === null ? null : [{ type: "user.message", content: [{ type: "text", text }] }],
		schedule: publicSchedule(parseAutomationScheduleJson(record.schedule_json)),
		...sessionInputsOfSnapshot(sessionInputsText),
		...graphOfSnapshot(record.graph_json === "" ? undefined : record.graph_json),
		...(record.platform_config_json === null
			? {}
			: { platform_triggers: decodePlatformAutomationConfig(record.platform_config_json) }),
		...(poll === undefined ? {} : { polling: poll }),
	}
}

export const queuedRun = (
	id: AutomationId,
	run: number,
	session_id: string | null,
): AutomationRunQueued => ({
	type: "automation_run",
	id: automationRunId(id, run),
	automation_id: id,
	run,
	status: "queued",
	trigger: { type: "manual" },
	session_id: session_id === null ? null : SessionId.make(session_id),
})

const isInboundBindingType = Schema.is(InboundBindingType)

export const retainedRunDelivery = (
	meta: AutomationRunMeta,
	details: AutomationRunDetailsRecord,
) => {
	if (details.delivery_erased) {
		return undefined
	}
	const trigger = parseRunTrigger(meta.triggerJson)
	if (trigger?.delivery === undefined) {
		return undefined
	}
	const { body, event } = storedTriggerContext(trigger)
	return { body, source: trigger.delivery.source, event }
}

export const runWait = (
	wait: StoredActiveWait,
	executionDeadline: number | undefined,
): NonNullable<AutomationRun["wait"]> => ({
	node: wait.node,
	...(wait.visit === undefined ? {} : { visit: wait.visit }),
	kind: wait.kind,
	message: wait.message,
	...(wait.absent_references === undefined ? {} : { absent_references: wait.absent_references }),
	expires_at: DateTime.makeUnsafe(automationWaitDeadline(wait.deadline_at, executionDeadline)),
})

export const presentAutomationRun = (
	meta: AutomationRunMeta,
	details: AutomationRunDetailsRecord,
	options?: {
		readonly firstTurn?: AutomationRunFirstTurn
		readonly branchWaits?: NonNullable<AutomationRun["branch_waits"]>
	},
): AutomationRun => {
	const trigger = parseRunTrigger(meta.triggerJson)
	const outcome = parseRunOutcome(meta.outputsJson)
	const position = parseRunPosition(details.position_json)
	const progress = parseRunProgress(details.progress_json)
	const automationId = AutomationId.make(meta.automationId)
	const runNumber = trigger?.run ?? 1
	const isTerminal =
		meta.status === "completed" || meta.status === "failed" || meta.status === "cancelled"
	const activeWait = details.cancel_requested ? null : openWaitOf(meta, position)
	const branchWaits = options?.branchWaits ?? []

	const status: AutomationRun["status"] = isTerminal
		? (outcome?.public_status ??
			(meta.status === "completed"
				? "succeeded"
				: meta.status === "cancelled"
					? "cancelled"
					: "failed"))
		: activeWait !== null || branchWaits.length > 0
			? "waiting"
			: position.public_status === "queued"
				? "queued"
				: "running"

	const agent =
		outcome?.agent ?? agentResource(trigger?.agent_id ?? null, trigger?.agent_version ?? null)
	const sessionId =
		status === "started" ? (outcome?.session_id ?? trigger?.session_id ?? null) : null

	let steps = withOpeningError(progress.steps, outcome?.error)
	if (activeWait !== null) {
		const graph = graphOfSnapshot(meta.graphJson === "" ? undefined : meta.graphJson)
		steps = [
			...steps,
			{
				node: activeWait.node,
				...(activeWait.visit === undefined ? {} : { visit: activeWait.visit }),
				type:
					graph.nodes[activeWait.node]?.type ??
					(activeWait.kind === "approval" ? ("approve" as const) : ("wait" as const)),
				exit: null,
			},
		]
	} else if (status === "started" && sessionId !== null && agent !== null) {
		const terminal = steps.at(-1)
		if (terminal?.type === "agent" && terminal.exit === null) {
			steps = [
				...steps.slice(0, -1),
				{
					...terminal,
					session_id: sessionId,
					agent,
				},
			]
		}
	}

	const domainTrigger = toDomainTrigger(trigger?.trigger_type ?? details.trigger_type)
	const publicTrigger: AutomationRun["trigger"] =
		trigger?.scheduled_at !== undefined && trigger.scheduled_at !== null
			? { type: "schedule", scheduled_at: DateTime.makeUnsafe(trigger.scheduled_at) }
			: { type: domainTrigger === "schedule" ? "manual" : domainTrigger }

	const delivery = trigger?.delivery
	let incoming: AutomationRun["incoming"]
	if (
		domainTrigger === "manual" &&
		!details.delivery_erased &&
		trigger?.rerun_of === undefined &&
		delivery !== undefined
	) {
		const { source, event } = delivery
		const metadata = event === undefined ? {} : { event }
		if (isInboundBindingType(source)) {
			incoming = { source, ...metadata }
		} else if (trigger?.trigger_type === "webhook") {
			incoming = { source: "webhook", catalog_source: source, ...metadata }
		}
	}

	const error: AutomationRun["error"] =
		status === "failed"
			? (outcome?.error ??
				(meta.error === null ? null : { type: "workflow_error", message: meta.error }))
			: null

	return {
		id: meta.runId,
		type: "automation_run",
		automation_id: automationId,
		...(trigger?.automation_name !== undefined && trigger.automation_name !== ""
			? { automation_name: trigger.automation_name }
			: {}),
		automation_revision: details.automation_version,
		...(trigger?.recovery === undefined ? {} : { recovered_from: trigger.recovery }),
		run: runNumber,
		status,
		steps,
		...(trigger?.rerun_of === undefined
			? {}
			: { rerun_of: automationRunId(automationId, trigger.rerun_of) }),
		...(trigger?.parent_run_id === undefined ? {} : { parent_run_id: trigger.parent_run_id }),
		...(status === "succeeded" && outcome?.result !== undefined ? { result: outcome.result } : {}),
		trigger: publicTrigger,
		...(incoming === undefined ? {} : { incoming }),
		agent,
		session_id: sessionId,
		error,
		...(options?.firstTurn === undefined ? {} : { first_turn: options.firstTurn }),
		...(branchWaits.length === 0 ? {} : { branch_waits: branchWaits }),
		...(activeWait === null
			? {}
			: {
					wait: runWait(activeWait, position.execution_deadline),
				}),
		created_at: DateTime.makeUnsafe(meta.createdAt),
	}
}

export function* runNumbers(
	runs: number,
	after: number | undefined,
	order: "asc" | "desc",
): IterableIterator<number> {
	if (order === "asc") {
		for (let run = after === undefined ? 1 : Math.floor(after) + 1; run <= runs; run += 1) {
			yield run
		}
		return
	}
	for (let run = after === undefined ? runs : Math.ceil(after) - 1; run >= 1; run -= 1) {
		yield run
	}
}

export const RUN_HISTORY_BATCH_SIZE = 50
export const RUN_HISTORY_MAX_BATCHES = 4

export const present = (data: AutomationRecordData) =>
	Effect.map(Clock.currentTimeMillis, (now) => automationResource(data, now))

export const presentWithIncoming = Effect.fnUntraced(function* (data: AutomationRecordData) {
	const inbound = yield* Inbound
	const incoming: Array<IncomingTriggers[number]> = []
	if (inbound !== null) {
		let cursor: string | undefined
		for (;;) {
			const page = yield* inbound.list(cursor, WorkspaceId.make(data.config.tenantId))
			for (const { automation_id, id, type, event } of page.data) {
				if (automation_id === data.config.automationId) {
					incoming.push({ id, type, ...(event === undefined ? {} : { event }) })
				}
			}
			if (page.next_page === null) {
				break
			}
			cursor = page.next_page
		}
	}
	return automationResource(data, yield* Clock.currentTimeMillis, incoming)
})
