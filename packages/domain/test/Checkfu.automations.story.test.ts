import { NO_AGENT_TOOLS, NO_MCP_SERVERS, NO_MCP_SERVER_CREDENTIALS } from "../src/Mcp/McpServers.ts"
import { Story } from "@alchemy.run/domain/Story"
import { ArtifactBytesKept } from "../src/Artifact/ArtifactBytes.external.ts"
import { FileBytesKept } from "../src/File/FileBytes.external.ts"
import { OutputsSaver, OutputsUnsaved } from "../src/Session/OutputsSaver.external.ts"
import { SessionInputs, SessionInputsRefused } from "../src/Automation/SessionInputs.external.ts"
import { encodeSessionInputs } from "../src/Automation/AutomationTypes.ts"
import { encodeAgentSkills, NO_AGENT_SKILLS } from "../src/Agent/AgentSkills.ts"
import type { AutomationSessionInputs } from "../src/Automation/AutomationTypes.ts"
import { MemoryStoreCreated } from "../src/Memory/CreateMemoryStore.command.ts"
import { MemoryStore } from "../src/Memory/MemoryStore.aggregate.ts"
import { MemoryStoreId } from "../src/Memory/MemoryStore.id.ts"
import { SessionResourceId, memoryMountPath } from "../src/Session/SessionResource.ts"
import type { SessionResources } from "../src/Session/SessionResource.ts"
import { MAX_MESSAGE_TEXT_LENGTH } from "../src/Session/SessionTypes.ts"
import { describe, it } from "@effect/vitest"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Agent } from "../src/Agent/Agent.aggregate.ts"
import { AgentId } from "../src/Agent/Agent.id.ts"
import { AgentVersionId } from "../src/Agent/AgentVersion.id.ts"
import { AgentArchived, ArchiveAgent } from "../src/Agent/ArchiveAgent.command.ts"
import { AgentCreated } from "../src/Agent/CreateAgent.command.ts"
import { AgentUpdated } from "../src/Agent/UpdateAgent.command.ts"
import { Automation } from "../src/Automation/Automation.aggregate.ts"
import { automationRunId } from "../src/Automation/Automation.id.ts"
import { AutomationRunControl } from "../src/Automation/AutomationRunControl.aggregate.ts"
import { AutomationRunView } from "../src/Automation/AutomationRunView.view.ts"
import { AutomationView } from "../src/Automation/AutomationView.view.ts"
import {
	AdmitAutomation,
	AutomationLimitReached,
	AutomationScheduleUnusable,
} from "../src/Automation/AdmitAutomation.command.ts"
import {
	ArchiveAutomation,
	AutomationArchived,
} from "../src/Automation/ArchiveAutomation.command.ts"
import {
	AutomationCapacity,
	AutomationSlotReserved,
	MAX_LIVE_AUTOMATIONS,
} from "../src/Automation/AutomationCapacity.aggregate.ts"
import { AUTOMATION_CAPACITY } from "../src/Automation/AutomationCapacity.id.ts"
import {
	AutomationAlreadyExists,
	AutomationCreated,
} from "../src/Automation/CreateAutomation.command.ts"
import { AutomationSlotReleased } from "../src/Automation/ReleaseAutomationSlot.command.ts"
import { AgentArchivedError } from "../src/Agent/AgentArchived.rejection.ts"
import { AgentNotFound } from "../src/Agent/AgentNotFound.rejection.ts"
import {
	ArchiveEnvironment,
	EnvironmentArchived,
} from "../src/Environment/ArchiveEnvironment.command.ts"
import { EnvironmentArchivedError } from "../src/Environment/EnvironmentArchived.rejection.ts"
import { EnvironmentNotFound } from "../src/Environment/EnvironmentNotFound.rejection.ts"
import {
	AgentVersionNotFound,
	BoundedAgentId,
	BoundedEnvironmentId,
} from "../src/Session/AdmitSession.command.ts"
import { AutomationPaused, PauseAutomation } from "../src/Automation/PauseAutomation.command.ts"
import { AutomationArchivedError } from "../src/Automation/AutomationArchived.rejection.ts"
import {
	AutomationDefaultAgentChangeNeedsAdmission,
	AutomationRevisionConflict,
	AutomationUpdated,
	UpdateAutomation,
	UpdateAutomationWithAgent,
	UpdateAutomationWithEnvironment,
	UpdateAutomationWithoutDefaults,
} from "../src/Automation/UpdateAutomation.command.ts"
import { AutomationRunFailed } from "../src/Automation/RecordAutomationRunFailed.command.ts"
import { AutomationRunStarted } from "../src/Automation/RecordAutomationRunStarted.command.ts"
import { AutomationRunReportSettled } from "../src/Automation/AutomationRunLifecycle.command.ts"
import { AutomationFired, RunAutomation } from "../src/Automation/RunAutomation.command.ts"
import { FireAutomation } from "../src/Automation/FireAutomation.command.ts"
import {
	AGENT_UNAVAILABLE,
	ENVIRONMENT_UNAVAILABLE,
	SESSION_CONFLICT,
} from "../src/Automation/StartAutomationRun.policy.ts"
import { Checkfu, CheckfuHandlersLive } from "../src/Checkfu.model.ts"
import { ListingStore } from "../src/Listing/ListingStore.ts"
import { WebhookEventsNoop } from "../src/Webhook/WebhookEvents.external.ts"
import { EnvironmentCreated } from "../src/Environment/CreateEnvironment.command.ts"
import {
	DeleteEnvironment,
	EnvironmentDeleted,
} from "../src/Environment/DeleteEnvironment.command.ts"
import { Environment } from "../src/Environment/Environment.aggregate.ts"
import { EnvironmentId } from "../src/Environment/Environment.id.ts"
import {
	AgentMessage,
	SessionStatusIdle,
	SpanModelRequestEnd,
} from "../src/Session/CommitModelReply.command.ts"
import { SessionCreated } from "../src/Session/CreateSession.command.ts"
import { Harness } from "../src/Session/Harness.external.ts"
import { SpanModelRequestStart } from "../src/Session/RecordModelRequestStart.command.ts"
import { SessionStatusRunning, UserMessage } from "../src/Session/SendUserMessage.command.ts"
import { Session } from "../src/Session/Session.aggregate.ts"
import { SessionId } from "../src/Session/Session.id.ts"
import { SessionView } from "../src/Session/SessionView.view.ts"
import { AdmitMountedSession } from "../src/Session/AdmitMountedSession.decision.ts"

const story = Story.make(Checkfu, {
	layer: CheckfuHandlersLive.pipe(
		Layer.provide([ArtifactBytesKept, FileBytesKept, OutputsUnsaved, WebhookEventsNoop]),
		Layer.provide(ListingStore.memory),
	),
	stub: [Harness, SessionInputs],
})

const at = (iso: string) => DateTime.makeUnsafe(iso)
const ms = (iso: string) => DateTime.toEpochMillis(at(iso))

const agent = Agent.ref(AgentId.make("agent_001"))
const v1 = AgentVersionId.make("aver_001")
const v2 = AgentVersionId.make("aver_002")
const environment = Environment.ref(EnvironmentId.make("env_001"))
const automation = Automation.ref("auto_001")
const settled = (run: number) =>
	Story.then(
		AutomationRunControl.ref(automationRunId(automation.id, run)),
		new AutomationRunReportSettled({}),
	)
const capacity = AutomationCapacity.ref(AUTOMATION_CAPACITY)
const sessionOf = (run: number) => Session.ref(SessionId.make(`sess_auto_001_${run}`))

const agentFields = {
	name: "Reporter",
	model: { id: "gpt-4o-mini" },
	system: "Be concise.",
	description: null,
}

const config = {
	name: "Morning report",
	description: null as string | null,
	agent_id: agent.id,
	agent_version: 1,
	environment_id: environment.id,
	text: "Write the morning report.",
	schedule: { type: "cron" as const, expression: "0 9 * * *", timezone: "UTC" },
}

const world = [
	Story.clock(at("2026-01-01T08:00:00.000Z")),
	Story.given(
		agent,
		new AgentCreated({
			harness: "pi",
			mcp_servers: NO_MCP_SERVERS,
			tools: NO_AGENT_TOOLS,
			version: 1,
			version_id: v1,
			...agentFields,
		}),
	),
	Story.given(
		environment,
		new EnvironmentCreated({
			version: 1,
			name: "Cloud",
			description: null,
			config: { type: "cloud", networking: { type: "unrestricted" } },
		}),
	),
]

const admit = (
	overrides: Partial<Omit<typeof config, "agent_version">> & {
		agent_version?: number | null
		session_inputs?: string
	} = {},
	id = automation.id,
) =>
	new AdmitAutomation({
		automation_id: id,
		capacity_id: AUTOMATION_CAPACITY,
		...config,
		...overrides,
		agent_id: BoundedAgentId.make(overrides.agent_id ?? config.agent_id),
		environment_id: BoundedEnvironmentId.make(overrides.environment_id ?? config.environment_id),
	})

const update = (changes: Partial<typeof config>, expected_revision = 1, base = config) => {
	const { agent_id, agent_version, environment_id, ...next } = { ...base, ...changes }
	const updateFields = {
		automation_id: automation.id,
		expected_revision,
		...next,
		content_changed:
			next.name !== base.name || next.description !== base.description || next.text !== base.text,
	}
	const agent =
		agent_id !== base.agent_id || agent_version !== base.agent_version
			? { agent_id: BoundedAgentId.make(agent_id), agent_version }
			: undefined
	const environment =
		environment_id !== base.environment_id
			? { environment_id: BoundedEnvironmentId.make(environment_id) }
			: undefined
	if (agent !== undefined && environment !== undefined) {
		return new UpdateAutomation({ ...updateFields, ...agent, ...environment })
	}
	if (agent !== undefined) {
		return new UpdateAutomationWithAgent({ ...updateFields, ...agent, clear_environment: false })
	}
	if (environment !== undefined) {
		return new UpdateAutomationWithEnvironment({
			...updateFields,
			...environment,
			agent_id,
			agent_version,
		})
	}
	return new UpdateAutomationWithoutDefaults({
		...updateFields,
		clear_agent: false,
		clear_environment: false,
	})
}

const updated = (
	changes: Partial<typeof config>,
	{ activation, rescheduled }: { readonly activation: number; readonly rescheduled: boolean },
) => new AutomationUpdated({ ...config, ...changes, revision: 2, activation, rescheduled })

const noon = {
	name: "Noon report",
	description: "Runs at noon instead.",
	text: "Write the noon report.",
	schedule: { type: "cron" as const, expression: "0 12 * * *", timezone: "UTC" },
}

const created = (agent_version: number | null = null) => [
	...world,
	Story.when(admit({ agent_version })),
	Story.then(automation, new AutomationCreated({ ...config, agent_version: agent_version ?? 1 })),
	Story.then(capacity, new AutomationSlotReserved({ automation_id: automation.id })),
]

const scheduled = (run: number, iso: string) =>
	new AutomationFired({
		stateful_scripts: true,
		stored_outputs: true,
		workflow_metering: true,
		run,
		session_id: sessionOf(run).id,
		trigger: "schedule",
		scheduled_at: ms(iso),
	})

const manual = (run: number) =>
	new AutomationFired({
		stateful_scripts: true,
		stored_outputs: true,
		workflow_metering: true,
		run,
		session_id: sessionOf(run).id,
		trigger: "manual",
		scheduled_at: null,
	})

const startedOn = (run: number, iso: string | null, agent_version = 1) =>
	new AutomationRunStarted({
		workflow_usage: { steps: 1, tool_calls: 0 },
		run,
		session_id: sessionOf(run).id,
		trigger: iso === null ? "manual" : "schedule",
		scheduled_at: iso === null ? null : ms(iso),
		agent_id: agent.id,
		agent_version,
	})

const failedOn = (run: number, iso: string | null, type: string, message: string) =>
	new AutomationRunFailed({
		workflow_usage: { steps: 1, tool_calls: 0 },
		run,
		trigger: iso === null ? "manual" : "schedule",
		scheduled_at: iso === null ? null : ms(iso),
		agent_id: agent.id,
		agent_version: 1,
		error: { type, message },
	})

const opened = (
	run: number,
	agent_version: number,
	{ name, text }: { readonly name: string; readonly text: string } = config,
	{
		resources,
		skills,
		custom_tools,
		approvals,
		incomingContext,
	}: {
		readonly resources?: SessionResources
		readonly skills?: { readonly text: string; readonly mounts: SessionResources }
		readonly custom_tools?: "refuse" | "wait"
		readonly approvals?: "wait"
		readonly incomingContext?: string
	} = {},
) => [
	Story.then(
		sessionOf(run),
		new SessionCreated({
			agent_id: agent.id,
			agent_version,
			environment_id: environment.id,
			title: name,
			automation_id: automation.id,
			automation_run: {
				run_id: `arun_${automation.id}_${run}`,
				automation_id: automation.id,
				node: "agent",
			},
			unattended: {
				custom_tools: custom_tools ?? "refuse",
				...(approvals === undefined ? {} : { approvals }),
			},
			resources: resources ?? [],
			...(resources === undefined
				? { agent_skills: skills?.text ?? NO_AGENT_SKILLS }
				: { mcp_server_credentials: NO_MCP_SERVER_CREDENTIALS }),
		}),
		...(incomingContext === undefined
			? []
			: [new UserMessage({ content: [{ type: "text", text: incomingContext }] })]),
		new UserMessage({ content: [{ type: "text", text }] }),
		new SessionStatusRunning({ turn: 1 }),
		new SpanModelRequestStart({ model_request_start_id: `${sessionOf(run).id}:turn:1:req:1` }),
	),
	Story.call(Harness.runTurn, {
		session_id: sessionOf(run).id,
		agent_id: agent.id,
		agent_version,
		environment_id: environment.id,
		turn: 1,
		resources: resources ?? skills?.mounts ?? [],
		unattended: {
			custom_tools: custom_tools ?? "refuse",
			...(approvals === undefined ? {} : { approvals }),
		},
	}),
	Story.succeed(Harness.runTurn, {
		thinking: null,
		text: "Report written.",
		input_tokens: 10,
		output_tokens: 5,
		stop_reason: { type: "end_turn" as const },
	}),
	Story.then(
		sessionOf(run),
		new AgentMessage({ content: [{ type: "text", text: "Report written." }] }),
		new SpanModelRequestEnd({
			model_request_start_id: `${sessionOf(run).id}:turn:1:req:1`,
			model_usage: { input_tokens: 10, output_tokens: 5 },
			is_error: false,
		}),
		new SessionStatusIdle({ stop_reason: { type: "end_turn" }, turn: 1, event_ids: "[]" }),
	),
	Story.call(OutputsSaver.save, { session_id: sessionOf(run).id, turn: 1 }),
	Story.returned(OutputsSaver.save, undefined),
]

describe("Checkfu automations", () => {
	const incomingCases = [
		[
			{ source: "linear", event: "Issue.update", issue_id: "f862037b-40f9-4ae2-a21e-8831092af26d" },
			"Linear webhook event: Issue.update\nLinear issue ID: f862037b-40f9-4ae2-a21e-8831092af26d",
		],
		[
			{ source: "github", event: "pull_request.opened", repository: "team/project", number: 42 },
			"GitHub webhook event: pull_request.opened\nGitHub pull request: team/project#42",
		],
		[
			{ source: "notion", event: "page.created", page_id: "59abb10e-7c88-42d5-be15-866b3368f400" },
			"Notion webhook event: page.created\nNotion page ID: 59abb10e-7c88-42d5-be15-866b3368f400",
		],
	] as const
	for (const [incoming_event, incomingContext] of incomingCases) {
		it.effect(
			`records the ${incoming_event.source} object before the full task in one turn`,
			() => {
				const longest = {
					...config,
					text: "Read the triggering issue.".padEnd(MAX_MESSAGE_TEXT_LENGTH, "x"),
				}
				return story(
					...world,
					Story.when(admit({ text: longest.text })),
					Story.then(automation, new AutomationCreated({ ...longest, agent_version: 1 })),
					Story.then(capacity, new AutomationSlotReserved({ automation_id: automation.id })),
					Story.when(new RunAutomation({ automation_id: automation.id, incoming_event })),
					Story.then(
						automation,
						new AutomationFired({
							stateful_scripts: true,
							stored_outputs: true,
							workflow_metering: true,
							run: 1,
							session_id: sessionOf(1).id,
							trigger: "manual",
							scheduled_at: null,
							incoming_event,
						}),
						startedOn(1, null),
					),
					settled(1),
					...opened(1, 1, longest, { incomingContext }),
				)
			},
		)
	}

	it.effect("opens a fresh session with the automation's message at every firing", () =>
		story(
			...created(),
			Story.clock(at("2026-01-01T09:00:00.000Z")),
			Story.then(
				automation,
				scheduled(1, "2026-01-01T09:00:00.000Z"),
				startedOn(1, "2026-01-01T09:00:00.000Z"),
			),
			settled(1),
			...opened(1, 1),
			Story.view(SessionView, sessionOf(1), {
				agent_id: agent.id,
				agent_version: 1,
				environment_id: environment.id,
				title: "Morning report",
				status: "idle",
				turn: 1,
			}),
			Story.clock(at("2026-01-02T09:00:00.000Z")),
			Story.then(
				automation,
				scheduled(2, "2026-01-02T09:00:00.000Z"),
				startedOn(2, "2026-01-02T09:00:00.000Z"),
			),
			settled(2),
			...opened(2, 1),
			Story.view(AutomationView, automation, { status: "active", runs: 2 }),
			Story.view(AutomationRunView, automation, { recorded: 2 }),
			Story.emitted(AutomationRunView, automation, [
				startedOn(1, "2026-01-01T09:00:00.000Z"),
				startedOn(2, "2026-01-02T09:00:00.000Z"),
			]),
		),
	)

	it.effect(
		"moves the next firing to an updated schedule and opens later sessions with the updated message",
		() =>
			story(
				...created(),
				Story.when(update(noon)),
				Story.then(automation, updated(noon, { activation: 1, rescheduled: true })),
				Story.view(AutomationView, automation, {
					...noon,
					status: "active",
					activation: 1,
					upcoming: [1, 2, 3, 4, 5].map((day) => ms(`2026-01-0${day}T12:00:00.000Z`)),
				}),
				Story.clock(at("2026-01-01T09:00:00.000Z")),
				Story.clock(at("2026-01-01T12:00:00.000Z")),
				Story.then(
					automation,
					scheduled(1, "2026-01-01T12:00:00.000Z"),
					startedOn(1, "2026-01-01T12:00:00.000Z"),
				),
				settled(1),
				...opened(1, 1, noon),
			),
	)

	it.effect("ignores a firing queued before an update", () =>
		story(
			...created(),
			Story.when(update(noon)),
			Story.then(automation, updated(noon, { activation: 1, rescheduled: true })),
			Story.when(
				new FireAutomation({
					automation_id: automation.id,
					activation: 0,
					scheduled_at: ms("2026-01-01T09:00:00.000Z"),
				}),
			),
			Story.then(automation),
		),
	)

	it.effect(
		"updates a paused automation without starting it, and refuses a dependency or schedule it cannot run, or an archived automation",
		() =>
			story(
				...created(),
				Story.when(new PauseAutomation({ automation_id: automation.id })),
				Story.then(automation, new AutomationPaused({ reason: "manual" })),
				Story.when(update(noon)),
				Story.then(automation, updated(noon, { activation: 0, rescheduled: false })),
				Story.view(AutomationView, automation, { ...noon, status: "paused", activation: 0 }),
				Story.clock(at("2026-01-01T12:00:00.000Z")),
				Story.when(
					update({ schedule: { type: "cron", expression: "* * * * *", timezone: "UTC" } }, 2),
				),
				Story.rejected(
					new AutomationScheduleUnusable({ expression: "* * * * *", timezone: "UTC" }),
				),
				Story.when(update({ agent_id: AgentId.make("agent_missing") }, 2)),
				Story.rejected(new AgentNotFound({ agent_id: AgentId.make("agent_missing") })),
				Story.when(update({ agent_version: 2 }, 2)),
				Story.rejected(new AgentVersionNotFound({ agent_id: agent.id, version: 2 })),
				Story.when(update({ environment_id: EnvironmentId.make("env_missing") }, 2)),
				Story.rejected(
					new EnvironmentNotFound({ environment_id: EnvironmentId.make("env_missing") }),
				),
				Story.when(new ArchiveAutomation({ automation_id: automation.id })),
				Story.then(automation, new AutomationArchived()),
				Story.then(capacity, new AutomationSlotReleased({ automation_id: automation.id })),
				Story.when(update(noon)),
				Story.rejected(new AutomationArchivedError({ automation_id: automation.id })),
			),
	)

	it.effect("keeps the armed firing when an update leaves the schedule as it was", () =>
		story(
			...created(),
			Story.when(update({ name: "Renamed", description: "Same schedule." })),
			Story.then(
				automation,
				updated(
					{ name: "Renamed", description: "Same schedule." },
					{ activation: 0, rescheduled: false },
				),
			),
			Story.clock(at("2026-01-01T09:00:00.000Z")),
			Story.then(
				automation,
				scheduled(1, "2026-01-01T09:00:00.000Z"),
				startedOn(1, "2026-01-01T09:00:00.000Z"),
			),
			settled(1),
			...opened(1, 1, { name: "Renamed", text: config.text }),
		),
	)

	it.effect(
		"renames an automation whose agent is archived, and repairs it by naming another",
		() => {
			const other = Agent.ref(AgentId.make("agent_002"))
			return story(
				...created(),
				Story.given(
					other,
					new AgentCreated({
						harness: "pi",
						mcp_servers: NO_MCP_SERVERS,
						tools: NO_AGENT_TOOLS,
						version: 1,
						version_id: v2,
						...agentFields,
					}),
				),
				Story.when(new ArchiveAgent({ agent_id: agent.id })),
				Story.then(agent, new AgentArchived()),
				Story.when(update({ name: "Renamed" })),
				Story.then(automation, updated({ name: "Renamed" }, { activation: 0, rescheduled: false })),
				Story.when(update({ name: "Renamed", agent_id: other.id }, 2)),
				Story.then(
					automation,
					new AutomationUpdated({
						...config,
						name: "Renamed",
						agent_id: other.id,
						revision: 3,
						activation: 0,
						rescheduled: false,
					}),
				),
			)
		},
	)

	it.effect(
		"requires Agent admission when replacing a pinned Agent during an Environment update",
		() => {
			const nextEnvironment = Environment.ref(EnvironmentId.make("env_replacement"))
			return story(
				...created(),
				Story.given(
					nextEnvironment,
					new EnvironmentCreated({
						version: 1,
						name: "Replacement Environment",
						description: null,
						config: { type: "cloud", networking: { type: "unrestricted" } },
					}),
				),
				Story.when(
					new UpdateAutomationWithEnvironment({
						...config,
						automation_id: automation.id,
						expected_revision: 1,
						content_changed: false,
						agent_id: "agent_unadmitted",
						environment_id: BoundedEnvironmentId.make(nextEnvironment.id),
					}),
				),
				Story.rejected(
					new AutomationDefaultAgentChangeNeedsAdmission({ automation_id: automation.id }),
				),
				Story.when(update({ environment_id: nextEnvironment.id })),
				Story.then(
					automation,
					updated({ environment_id: nextEnvironment.id }, { activation: 0, rescheduled: false }),
				),
			)
		},
	)

	it.effect("refuses an update built on a revision that is no longer current", () =>
		story(
			...created(),
			Story.when(update({ name: "Renamed" })),
			Story.then(automation, updated({ name: "Renamed" }, { activation: 0, rescheduled: false })),
			Story.when(update({ schedule: noon.schedule })),
			Story.rejected(
				new AutomationRevisionConflict({
					automation_id: automation.id,
					expected_revision: 1,
					current_revision: 2,
				}),
			),
		),
	)

	it.effect(
		"records nothing for an unchanged configuration, but still refuses a stale revision or an archived automation",
		() =>
			story(
				...created(),
				Story.when(update({ name: config.name })),
				Story.then(automation),
				Story.when(update({ name: "Renamed" })),
				Story.then(automation, updated({ name: "Renamed" }, { activation: 0, rescheduled: false })),
				Story.when(update({ name: "Renamed" }, 2, { ...config, name: "Renamed" })),
				Story.then(automation),
				Story.when(update({ name: config.name }, 1)),
				Story.rejected(
					new AutomationRevisionConflict({
						automation_id: automation.id,
						expected_revision: 1,
						current_revision: 2,
					}),
				),
				Story.when(new ArchiveAutomation({ automation_id: automation.id })),
				Story.then(automation, new AutomationArchived()),
				Story.then(capacity, new AutomationSlotReleased({ automation_id: automation.id })),
				Story.when(update({ name: "Renamed" }, 2)),
				Story.rejected(new AutomationArchivedError({ automation_id: automation.id })),
			),
	)

	it.effect("pins either the current agent version or the explicitly requested version", () => {
		const updated = [
			Story.given(
				agent,
				new AgentUpdated({
					harness: "pi",
					mcp_servers: NO_MCP_SERVERS,
					tools: NO_AGENT_TOOLS,
					version: 2,
					version_id: v2,
					...agentFields,
					system: "Be thorough.",
				}),
			),
		]
		return story(
			...created(),
			...updated,
			Story.when(new RunAutomation({ automation_id: automation.id })),
			Story.then(automation, manual(1), startedOn(1, null, 1)),
			settled(1),
			Story.replied({ run: 1 }),
			...opened(1, 1),
		).pipe(
			Effect.andThen(
				story(
					...world,
					...updated,
					Story.when(admit({ agent_version: 1 })),
					Story.then(automation, new AutomationCreated({ ...config, agent_version: 1 })),
					Story.then(capacity, new AutomationSlotReserved({ automation_id: automation.id })),
					Story.when(new RunAutomation({ automation_id: automation.id })),
					Story.then(automation, manual(1), startedOn(1, null)),
					settled(1),
					Story.replied({ run: 1 }),
					...opened(1, 1),
				),
			),
		)
	})

	it.effect(
		"mounts the skills of the pinned agent version in a session opened without inputs",
		() => {
			const skill = {
				artifact_id: "art_pdf",
				version: 2,
				manifest: "manifest_pdf",
				name: "pdf-forms",
				description: "Fill in PDF forms.",
			}
			const mount = {
				id: SessionResourceId.make(`sesrsc_${sessionOf(1).id}_skill_0`),
				type: "skill" as const,
				artifact_id: skill.artifact_id,
				version: skill.version,
				manifest: skill.manifest,
				name: skill.name,
				mount_path: "/mnt/skills/pdf-forms",
				description: skill.description,
			}
			return story(
				world[0]!,
				Story.given(
					agent,
					new AgentCreated({
						harness: "pi",
						mcp_servers: NO_MCP_SERVERS,
						tools: NO_AGENT_TOOLS,
						skills: encodeAgentSkills([skill])!,
						version: 1,
						version_id: v1,
						...agentFields,
					}),
					new AgentUpdated({
						harness: "pi",
						mcp_servers: NO_MCP_SERVERS,
						tools: NO_AGENT_TOOLS,
						version: 2,
						version_id: v2,
						...agentFields,
					}),
				),
				world[2]!,
				Story.when(admit({ agent_version: 1 })),
				Story.then(automation, new AutomationCreated({ ...config, agent_version: 1 })),
				Story.then(capacity, new AutomationSlotReserved({ automation_id: automation.id })),
				Story.when(new RunAutomation({ automation_id: automation.id })),
				Story.then(automation, manual(1), startedOn(1, null)),
				settled(1),
				Story.replied({ run: 1 }),
				...opened(1, 1, config, { skills: { text: encodeAgentSkills([skill])!, mounts: [mount] } }),
				Story.view(SessionView, sessionOf(1), { resources: [mount] }),
			)
		},
	)

	it.effect("reports each manual run once when the failed firing is replayed", () => {
		const run = new RunAutomation({ automation_id: automation.id })
		const failure = failedOn(
			2,
			null,
			AGENT_UNAVAILABLE,
			"The automation's agent or pinned agent version is not available.",
		)
		return story(
			...created(),
			Story.when(run),
			Story.then(automation, manual(1), startedOn(1, null)),
			settled(1),
			...opened(1, 1),
			Story.when(new ArchiveAgent({ agent_id: agent.id })),
			Story.then(agent, new AgentArchived()),
			Story.when(run, { commandId: "failed-manual-run" }),
			Story.then(
				automation,
				manual(2),
				failure,
				new AutomationPaused({ reason: AGENT_UNAVAILABLE }),
			),
			Story.replied({ run: 2 }),
			settled(2),
			Story.when(run, { commandId: "failed-manual-run" }),
			Story.replied({ run: 2 }),
			Story.then(automation),
			Story.then(sessionOf(2)),
			Story.view(AutomationView, automation, { runs: 2, status: "paused" }),
			Story.emitted(AutomationRunView, automation, [startedOn(1, null), failure]),
		)
	})

	it.effect("pauses and opens no session once its agent is archived", () =>
		story(
			...created(),
			Story.when(new ArchiveAgent({ agent_id: agent.id })),
			Story.then(agent, new AgentArchived()),
			Story.clock(at("2026-01-01T09:00:00.000Z")),
			Story.then(
				automation,
				scheduled(1, "2026-01-01T09:00:00.000Z"),
				failedOn(
					1,
					"2026-01-01T09:00:00.000Z",
					AGENT_UNAVAILABLE,
					"The automation's agent or pinned agent version is not available.",
				),
				new AutomationPaused({ reason: AGENT_UNAVAILABLE }),
			),
			settled(1),
			Story.then(sessionOf(1)),
			Story.view(AutomationView, automation, {
				status: "paused",
				pause_reason: AGENT_UNAVAILABLE,
				runs: 1,
			}),
			Story.emitted(AutomationRunView, automation, [
				failedOn(
					1,
					"2026-01-01T09:00:00.000Z",
					AGENT_UNAVAILABLE,
					"The automation's agent or pinned agent version is not available.",
				),
			]),
			Story.clock(at("2026-01-03T12:00:00.000Z")),
			Story.then(automation),
		),
	)

	it.effect("pauses and opens no session once its environment is deleted", () =>
		story(
			...created(),
			Story.when(new DeleteEnvironment({ environment_id: environment.id })),
			Story.then(environment, new EnvironmentDeleted()),
			Story.when(new RunAutomation({ automation_id: automation.id })),
			Story.then(
				automation,
				manual(1),
				failedOn(
					1,
					null,
					ENVIRONMENT_UNAVAILABLE,
					"The automation's environment is not available.",
				),
				new AutomationPaused({ reason: ENVIRONMENT_UNAVAILABLE }),
			),
			settled(1),
			Story.replied({ run: 1 }),
			Story.then(sessionOf(1)),
		),
	)

	it.effect("fails the run and sends nothing to a session that already has the run's id", () =>
		story(
			...created(),
			Story.given(
				sessionOf(1),
				new SessionCreated({
					agent_id: "agent_other",
					agent_version: 3,
					environment_id: "env_other",
					title: "Someone else's session",
				}),
			),
			Story.clock(at("2026-01-01T09:00:00.000Z")),
			Story.then(
				automation,
				scheduled(1, "2026-01-01T09:00:00.000Z"),
				failedOn(
					1,
					"2026-01-01T09:00:00.000Z",
					SESSION_CONFLICT,
					"A session this run did not create already has the run's session id.",
				),
			),
			settled(1),
			Story.then(sessionOf(1)),
			Story.state(sessionOf(1), { _tag: "Idle", turn: 0 }),
			Story.view(AutomationView, automation, { status: "active", pause_reason: null }),
			Story.clock(at("2026-01-02T09:00:00.000Z")),
			Story.then(
				automation,
				scheduled(2, "2026-01-02T09:00:00.000Z"),
				startedOn(2, "2026-01-02T09:00:00.000Z"),
			),
			settled(2),
			...opened(2, 1),
		),
	)

	it.effect(
		"admits an automation only for a usable schedule and an active agent, version and environment",
		() => {
			const missingAgent = AgentId.make("agent_missing")
			const missingEnvironment = EnvironmentId.make("env_missing")
			const unusable = [
				{ type: "cron" as const, expression: "* * * * *", timezone: "UTC" },
				{ type: "cron" as const, expression: "*/30 * * * *", timezone: "UTC" },
				{ type: "cron" as const, expression: "*/30 0 9 * * *", timezone: "UTC" },
				{ type: "cron" as const, expression: "0 24 * * *", timezone: "UTC" },
				{ type: "cron" as const, expression: "0 0 31 2 *", timezone: "UTC" },
				{ type: "cron" as const, expression: "0 9 * * *", timezone: "+02:00" },
				{ type: "cron" as const, expression: "0 9 * * *", timezone: "Mars/Olympus" },
			]
			return story(
				...world,
				...unusable.flatMap((schedule) => [
					Story.when(admit({ schedule })),
					Story.rejected(new AutomationScheduleUnusable(schedule)),
				]),
				Story.when(admit({ agent_id: missingAgent })),
				Story.rejected(new AgentNotFound({ agent_id: missingAgent })),
				Story.when(admit({ agent_version: 2 })),
				Story.rejected(new AgentVersionNotFound({ agent_id: agent.id, version: 2 })),
				Story.when(admit({ environment_id: missingEnvironment })),
				Story.rejected(new EnvironmentNotFound({ environment_id: missingEnvironment })),
				Story.when(new ArchiveEnvironment({ environment_id: environment.id })),
				Story.then(environment, new EnvironmentArchived()),
				Story.when(admit()),
				Story.rejected(new EnvironmentArchivedError({ environment_id: environment.id })),
				Story.when(new ArchiveAgent({ agent_id: agent.id })),
				Story.then(agent, new AgentArchived()),
				Story.when(admit()),
				Story.rejected(new AgentArchivedError({ agent_id: agent.id })),
				Story.then(automation),
				Story.then(capacity),
			)
		},
	)

	it.effect("admits no automation beyond the limit and frees a slot when one is archived", () => {
		const next = Automation.ref("auto_next")
		const others = Array.from(
			{ length: MAX_LIVE_AUTOMATIONS - 1 },
			(_, index) =>
				new AutomationSlotReserved({ automation_id: Automation.ref(`auto_other_${index}`).id }),
		)
		return story(
			...created(),
			Story.when(admit()),
			Story.rejected(new AutomationAlreadyExists({ automation_id: automation.id })),
			Story.given(capacity, ...others),
			Story.state(capacity, { reserved: MAX_LIVE_AUTOMATIONS }),
			Story.when(admit({}, next.id)),
			Story.rejected(new AutomationLimitReached({ limit: MAX_LIVE_AUTOMATIONS })),
			Story.then(next),
			Story.when(new ArchiveAutomation({ automation_id: automation.id })),
			Story.then(automation, new AutomationArchived()),
			Story.then(capacity, new AutomationSlotReleased({ automation_id: automation.id })),
			Story.when(new ArchiveAutomation({ automation_id: automation.id })),
			Story.then(automation),
			Story.then(capacity),
			Story.when(admit({}, next.id)),
			Story.then(next, new AutomationCreated(config)),
			Story.then(capacity, new AutomationSlotReserved({ automation_id: next.id })),
			Story.state(capacity, { reserved: MAX_LIVE_AUTOMATIONS }),
		)
	})
	describe("session inputs", () => {
		const textOf = (given: AutomationSessionInputs) => {
			const text = encodeSessionInputs(given)
			if (text === undefined) {
				throw new Error("The session inputs do not fit their text.")
			}
			return text
		}
		const store = MemoryStore.ref(MemoryStoreId.make("memstore_team"))
		const repository = "https://github.com/acme/app"
		const inputs: AutomationSessionInputs = {
			resources: [
				{ type: "memory_store", memory_store_id: store.id },
				{ type: "github_repository", url: repository },
			],
			vault_ids: [],
			mcp_server_credentials: [],
			machine_credentials: [],
			custom_tools: "wait",
			approvals: "refuse",
		}
		const memoryMount = {
			id: SessionResourceId.make("sesrsc_memory"),
			type: "memory_store" as const,
			memory_store_id: store.id,
			access: "read_write" as const,
			instructions: null,
			name: "Team",
			description: "Shared notes.",
			mount_path: memoryMountPath("Team", store.id),
		}
		const repositoryMount = {
			id: SessionResourceId.make("sesrsc_repository"),
			type: "github_repository" as const,
			url: repository,
			mount_path: "/workspace/app",
			checkout: null,
			access: "read_write" as const,
		}
		const withInputs = [
			...world,
			Story.given(store, new MemoryStoreCreated({ name: "Team", description: "Shared notes." })),
			Story.when(admit({ session_inputs: textOf(inputs) })),
			Story.then(automation, new AutomationCreated({ ...config, session_inputs: textOf(inputs) })),
			Story.then(capacity, new AutomationSlotReserved({ automation_id: automation.id })),
		]
		const opening = (run: number, given: AutomationSessionInputs) =>
			(["first", "second"] as const).map((attempt) =>
				Story.call(attempt, SessionInputs.open, {
					session_id: sessionOf(run).id,
					automation_id: automation.id,
					agent_id: agent.id,
					agent_version: 1,
					environment_id: environment.id,
					title: config.name,
					text: config.text,
					inputs: textOf(given),
				}),
			)
		const openedBy = [
			Story.succeed("second", SessionInputs.open, undefined),
			Story.succeed("first", SessionInputs.open, undefined),
		]

		it.effect("hands a run with session inputs to the session opener", () =>
			story(
				...withInputs,
				Story.view(AutomationView, automation, { session_inputs: textOf(inputs) }),
				Story.when(new RunAutomation({ automation_id: automation.id })),
				...opening(1, inputs),
				...openedBy,
				Story.then(automation, manual(1), startedOn(1, null)),
				settled(1),
			),
		)

		it.effect("opens an automation's session with its mounts and lets custom tools wait", () =>
			story(
				...withInputs,
				Story.when(
					new AdmitMountedSession({
						session_id: sessionOf(1).id,
						automation_id: automation.id,
						automation_run: {
							run_id: `arun_${automation.id}_1`,
							automation_id: automation.id,
							node: "agent",
						},
						custom_tools: "wait",
						agent_id: BoundedAgentId.make(agent.id),
						agent_version: 1,
						environment_id: BoundedEnvironmentId.make(environment.id),
						title: config.name,
						mcp_server_credentials: NO_MCP_SERVER_CREDENTIALS,
						resources: [memoryMount, repositoryMount],
						initial: { type: "start", content: [{ type: "text", text: config.text }] },
					}),
				),
				...opened(1, 1, config, {
					resources: [memoryMount, repositoryMount],
					custom_tools: "wait",
				}),
			),
		)

		it.effect("opens an automation's session whose approvals wait", () =>
			story(
				...withInputs,
				Story.when(
					new AdmitMountedSession({
						session_id: sessionOf(1).id,
						automation_id: automation.id,
						automation_run: {
							run_id: `arun_${automation.id}_1`,
							automation_id: automation.id,
							node: "agent",
						},
						approvals: "wait",
						agent_id: BoundedAgentId.make(agent.id),
						agent_version: 1,
						environment_id: BoundedEnvironmentId.make(environment.id),
						title: config.name,
						mcp_server_credentials: NO_MCP_SERVER_CREDENTIALS,
						resources: [memoryMount, repositoryMount],
						initial: { type: "start", content: [{ type: "text", text: config.text }] },
					}),
				),
				...opened(1, 1, config, {
					resources: [memoryMount, repositoryMount],
					approvals: "wait",
				}),
			),
		)

		it.effect("gives the next run, not a started one, the updated inputs", () => {
			const next: AutomationSessionInputs = {
				...inputs,
				resources: [{ type: "github_repository", url: repository }],
				custom_tools: "refuse",
			}
			return story(
				...withInputs,
				Story.when(new RunAutomation({ automation_id: automation.id })),
				...opening(1, inputs),
				...openedBy,
				Story.then(automation, manual(1), startedOn(1, null)),
				settled(1),
				Story.when(
					new UpdateAutomationWithoutDefaults({
						automation_id: automation.id,
						expected_revision: 1,
						...config,
						clear_agent: false,
						clear_environment: false,
						content_changed: true,
						session_inputs: textOf(next),
					}),
				),
				Story.then(
					automation,
					new AutomationUpdated({
						...config,
						session_inputs: textOf(next),
						revision: 2,
						activation: 0,
						rescheduled: false,
					}),
				),
				Story.when(new RunAutomation({ automation_id: automation.id })),
				...opening(2, next),
				...openedBy,
				Story.then(automation, manual(2), startedOn(2, null)),
				settled(2),
			)
		})

		it.effect("pauses without a session when the opener refuses an input", () => {
			const refusal = SessionInputsRefused.make({
				error_type: "resource_unavailable",
				message: "Memory store memstore_team not found.",
				unrecoverable: true,
			})
			return story(
				...withInputs,
				Story.when(new RunAutomation({ automation_id: automation.id })),
				...opening(1, inputs),
				Story.fail("first", SessionInputs.open, refusal),
				Story.fail("second", SessionInputs.open, refusal),
				Story.then(
					automation,
					manual(1),
					failedOn(1, null, "resource_unavailable", "Memory store memstore_team not found."),
					new AutomationPaused({ reason: "resource_unavailable" }),
				),
				settled(1),
				Story.then(sessionOf(1)),
			)
		})
	})
})
