import type { AutomationId } from "@checkfu/domain/Automation/Automation.id"
import { automationRunId } from "@checkfu/domain/Automation/Automation.id"
import type { AutomationSnapshot } from "@checkfu/domain/Automation/AutomationView.view"
import type { AutomationVersionSnapshot } from "@checkfu/domain/Automation/AutomationVersionView.view"
import { decodeAutomationPolling } from "@checkfu/domain/Automation/Polling"
import { decodePlatformAutomationConfig } from "@checkfu/domain/Automation/PlatformAutomationTrigger"
import { decodeRunSteps, triggerContext } from "@checkfu/domain/Automation/Graph"
import type { AutomationRunFailed } from "@checkfu/domain/Automation/RecordAutomationRunFailed.command"
import type { AutomationRunStarted } from "@checkfu/domain/Automation/RecordAutomationRunStarted.command"
import type {
	AutomationRunCancelled,
	AutomationRunCompleted,
	AutomationRunSkipped,
} from "@checkfu/domain/Automation/RouteAutomationRun.command"
import { decodeAutomationBranchRecovery } from "@checkfu/domain/Automation/RunAutomation.command"
import type { AutomationFired } from "@checkfu/domain/Automation/RunAutomation.command"
import { InboundBindingType } from "@checkfu/sdk/InboundSources"
import { firingsAhead, publicSchedule } from "@checkfu/domain/Automation/Schedule"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import type { Automation as AutomationResource, AutomationRun, AutomationVersion } from "./Api.ts"
import { Inbound } from "../Incoming/Inbound.ts"
import { retryAfterCommit } from "./HttpHelpers.ts"
import { sessionInputsOfSnapshot } from "./AutomationSessionInputs.ts"
import { graphOfSnapshot } from "./AutomationGraphValidation.ts"

export const notReadable = (id: AutomationId) =>
	retryAfterCommit(`Automation ${id} is not readable yet.`)

type IncomingTriggers = NonNullable<AutomationResource["triggers"]>["incoming"]

export const agentResource = (id: string | null, version: number | null) =>
	id === null || version === null ? null : { id, version }

const automationResource = (
	snapshot: AutomationSnapshot,
	now: number,
	incoming: IncomingTriggers = [],
): AutomationResource => {
	const {
		workspace_id: _workspaceId,
		agent_id,
		agent_version,
		text,
		runs,
		activation: _activation,
		delivery_erasure_revision: _deliveryErasureRevision,
		replaced_firing: _replacedFiring,
		last_scheduled_run_at: _lastScheduledRunAt,
		upcoming,
		session_inputs,
		metadata,
		graph,
		platform_triggers,
		polling,
		polling_started_at: _pollingStartedAt,
		schedule: domainSchedule,
		...rest
	} = snapshot
	const schedule = publicSchedule(domainSchedule)
	const poll = decodeAutomationPolling(polling)
	const platform = decodePlatformAutomationConfig(platform_triggers)
	return {
		...rest,
		schedule,
		...resourceMetadataFields(metadata),
		...sessionInputsOfSnapshot(session_inputs),
		...graphOfSnapshot(graph),
		...(platform_triggers === undefined ? {} : { platform_triggers: platform }),
		...(poll === undefined ? {} : { polling: poll }),
		triggers: {
			manual: true,
			schedule,
			platform,
			polling: poll !== undefined,
			incoming,
		},
		agent: agentResource(agent_id, agent_version),
		initial_events:
			text === null ? null : [{ type: "user.message", content: [{ type: "text", text }] }],
		run_count: runs,
		upcoming_runs_at:
			snapshot.status === "active"
				? firingsAhead(upcoming, now).map((at) => DateTime.makeUnsafe(at))
				: [],
	}
}

export const automationVersionResource = (
	snapshot: AutomationVersionSnapshot,
): AutomationVersion => {
	const poll = decodeAutomationPolling(snapshot.polling)
	return {
		type: "automation_version",
		automation_id: snapshot.automation_id,
		revision: snapshot.revision,
		created_at: snapshot.created_at,
		name: snapshot.name,
		description: snapshot.description,
		agent: agentResource(snapshot.agent_id, snapshot.agent_version),
		environment_id: snapshot.environment_id,
		initial_events:
			snapshot.text === null
				? null
				: [{ type: "user.message", content: [{ type: "text", text: snapshot.text }] }],
		schedule: publicSchedule(snapshot.schedule),
		...sessionInputsOfSnapshot(snapshot.session_inputs),
		...graphOfSnapshot(snapshot.graph),
		...(snapshot.platform_triggers === undefined
			? {}
			: { platform_triggers: decodePlatformAutomationConfig(snapshot.platform_triggers) }),
		...(poll === undefined ? {} : { polling: poll }),
	}
}

export const runTriggerOf = ({
	trigger,
	scheduled_at,
}: Pick<AutomationFired, "trigger" | "scheduled_at">): AutomationRun["trigger"] =>
	scheduled_at === null
		? { type: trigger === "schedule" ? "manual" : trigger }
		: { type: "schedule", scheduled_at: DateTime.makeUnsafe(scheduled_at) }

const isInboundBindingType = Schema.is(InboundBindingType)
const incomingOf = (fired: AutomationFired | undefined): Pick<AutomationRun, "incoming"> => {
	if (fired?.trigger !== "manual" || fired.delivery_erased === true || fired.replay !== undefined) {
		return {}
	}
	const source = fired.delivery?.source ?? fired.incoming_event?.source
	const event = fired.delivery?.event ?? fired.incoming_event?.event
	return source !== undefined && isInboundBindingType(source)
		? { incoming: { source, ...(event === undefined ? {} : { event }) } }
		: {}
}

export type RunFiring = Pick<
	AutomationRun,
	"automation_name" | "automation_revision" | "incoming" | "created_at" | "recovered_from"
>
const summarizeRecovery = (
	id: AutomationId,
	recovery: NonNullable<AutomationFired["recovery"]>,
) => {
	const branch = decodeAutomationBranchRecovery(recovery.branch)
	return {
		run_id: automationRunId(id, recovery.from),
		run: recovery.from,
		node: recovery.node,
		position: recovery.position,
		...(branch === undefined ? {} : { branch }),
	}
}

export const summarizeFiring = (
	id: AutomationId,
	event: AutomationFired,
	created_at: DateTime.Utc,
	snapshot: Pick<AutomationSnapshot, "name" | "revision"> | null,
): RunFiring => ({
	created_at,
	...(snapshot === null
		? {}
		: {
				automation_name: snapshot.name,
				automation_revision: event.recovery?.revision ?? snapshot.revision,
			}),
	...(event.recovery === undefined
		? {}
		: { recovered_from: summarizeRecovery(id, event.recovery) }),
	...incomingOf(event),
})

export const queuedRun = (id: AutomationId, fired: AutomationFired) => ({
	type: "automation_run" as const,
	id: automationRunId(id, fired.run),
	automation_id: id,
	run: fired.run,
	status: "queued" as const,
	trigger: { type: "manual" as const },
	session_id: fired.session_id,
})

export const runLineage = (
	id: AutomationId,
	replayedRun: number | undefined,
	parent: AutomationFired["parent"],
) => ({
	...(replayedRun === undefined ? {} : { rerun_of: automationRunId(id, replayedRun) }),
	...(parent === undefined ? {} : { parent_run_id: parent.run_id }),
})

type AutomationRunEvent =
	| AutomationRunStarted
	| AutomationRunFailed
	| AutomationRunSkipped
	| AutomationRunCompleted
	| AutomationRunCancelled

export const withTerminalAgent = (
	steps: AutomationRun["steps"],
	event: AutomationRunEvent,
): AutomationRun["steps"] => {
	const terminal = steps.at(-1)
	if (
		event._tag !== "automation.run_started" ||
		terminal?.type !== "agent" ||
		terminal.exit !== null
	) {
		return steps
	}
	return [
		...steps.slice(0, -1),
		{
			...terminal,
			session_id: event.session_id,
			agent: { id: event.agent_id, version: event.agent_version },
		},
	]
}

export const automationRunResource = (
	automation_id: AutomationId,
	entry: {
		readonly event: AutomationRunEvent
		readonly envelope: { readonly at: DateTime.Utc }
	},
): AutomationRun => ({
	type: "automation_run" as const,
	id: automationRunId(automation_id, entry.event.run),
	automation_id,
	run: entry.event.run,
	status:
		entry.event._tag === "automation.run_started"
			? ("started" as const)
			: entry.event._tag === "automation.run_skipped"
				? ("skipped" as const)
				: entry.event._tag === "automation.run_cancelled"
					? ("cancelled" as const)
					: entry.event._tag === "automation.run_completed"
						? ("succeeded" as const)
						: ("failed" as const),
	steps: withTerminalAgent(decodeRunSteps(entry.event.steps), entry.event),
	...runLineage(automation_id, entry.event.rerun_of, entry.event.parent),
	...(entry.event._tag === "automation.run_completed" && entry.event.result !== undefined
		? { result: entry.event.result }
		: {}),
	trigger: runTriggerOf(entry.event),
	agent: agentResource(entry.event.agent_id, entry.event.agent_version),
	session_id: entry.event._tag === "automation.run_started" ? entry.event.session_id : null,
	error: entry.event._tag === "automation.run_failed" ? entry.event.error : null,
	created_at: entry.envelope.at,
})

export const retainedDelivery = (fired: AutomationFired) => {
	if (fired.delivery_erased === true) {
		return undefined
	}
	if (fired.delivery !== undefined) {
		const { body, event } = triggerContext(fired)
		return { body, source: fired.delivery.source, event }
	}
	const incoming = fired.incoming_event
	return incoming === undefined
		? undefined
		: { body: incoming, source: incoming.source, event: incoming.event }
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

export type ActiveRunStatus = "queued" | "running" | "waiting"

export const runEvent = {
	started: { _tag: "automation.run_started" },
	failed: { _tag: "automation.run_failed" },
	skipped: { _tag: "automation.run_skipped" },
	succeeded: { _tag: "automation.run_completed" },
	cancelled: { _tag: "automation.run_cancelled" },
} as const

export const present = (snapshot: AutomationSnapshot) =>
	Effect.map(Clock.currentTimeMillis, (now) => automationResource(snapshot, now))

export const presentWithIncoming = Effect.fnUntraced(function* (snapshot: AutomationSnapshot) {
	const inbound = yield* Inbound
	const incoming: Array<IncomingTriggers[number]> = []
	if (inbound !== null) {
		let cursor: string | undefined
		for (;;) {
			const page = yield* inbound.list(cursor, snapshot.workspace_id)
			for (const { automation_id, id, type, event } of page.data) {
				if (automation_id === snapshot.id) {
					incoming.push({ id, type, ...(event === undefined ? {} : { event }) })
				}
			}
			if (page.next_page === null) {
				break
			}
			cursor = page.next_page
		}
	}
	return automationResource(snapshot, yield* Clock.currentTimeMillis, incoming)
})
