import { Effect, Schema } from "effect"
import {
	AutomationGraph,
	AutomationIncomingTrigger,
	AutomationPolling,
	DEFAULT_AUTOMATION_GRAPH,
} from "@checkfu/sdk/Schemas"
import { AutomationPlatformTriggers } from "@checkfu/sdk/AutomationTriggers"
import { AutomationMounts, Workspace } from "./WorkspaceData.ts"

const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })
const StartEvents = Schema.Array(
	Schema.Struct({
		type: Schema.Literal("user.message"),
		content: Schema.Array(TextBlock),
	}),
)
const AutomationStatus = Schema.Literals(["active", "paused", "archived"])
const PinnedAgent = Schema.Struct({ id: Schema.String, version: Schema.Finite })
const Binding = Schema.Struct({
	mcp_server_name: Schema.String,
	credential_id: Schema.String,
})
const MachineBinding = Schema.Struct({
	credential_id: Schema.String,
	env: Schema.optionalKey(Schema.String),
})
export const CustomTools = Schema.Literals(["refuse", "wait"])
const Schedule = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("cron"),
		expression: Schema.String,
		timezone: Schema.String,
	}),
	Schema.Struct({ type: Schema.Literal("once"), at: Schema.String }),
])
export const Automation = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("automation"),
	name: Schema.String,
	description: Schema.NullOr(Schema.String),
	agent: PinnedAgent,
	environment_id: Schema.String,
	schedule: Schema.NullOr(Schedule),
	status: AutomationStatus,
	pause_reason: Schema.NullOr(Schema.String),
	revision: Schema.Finite,
	last_run_at: Schema.NullOr(Schema.String),
	created_at: Schema.String,
	updated_at: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
	initial_events: StartEvents,
	resources: Schema.Array(
		Schema.Union([
			...AutomationMounts,
			Schema.Struct({
				type: Schema.Literal("file"),
				file_id: Schema.String,
				mount_path: Schema.optionalKey(Schema.String),
			}),
		]),
	),
	vault_ids: Schema.Array(Schema.String),
	mcp_server_credentials: Schema.Array(Binding),
	machine_credentials: Schema.Array(MachineBinding),
	custom_tools: CustomTools,
	run_count: Schema.Finite,
	started_count: Schema.optionalKey(Schema.Finite),
	skipped_count: Schema.optionalKey(Schema.Finite),
	start: AutomationGraph.fields.start.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_AUTOMATION_GRAPH.start)),
	),
	nodes: Schema.toEncoded(AutomationGraph.fields.nodes).pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_AUTOMATION_GRAPH.nodes)),
	),
	upcoming_runs_at: Schema.Array(Schema.String),
	platform_triggers: Schema.optionalKey(AutomationPlatformTriggers),
	triggers: Schema.optionalKey(
		Schema.Struct({ incoming: Schema.Array(AutomationIncomingTrigger) }),
	),
	polling: Schema.optionalKey(AutomationPolling),
	last_poll: Schema.optionalKey(
		Schema.Struct({ at: Schema.String, problem: Schema.NullOr(Schema.String) }),
	),
})
export type Automation = typeof Automation.Type

export const Draft = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	agentId: Schema.String,
	environmentId: Schema.String,
	message: Schema.String,
	expression: Schema.String,
	timezone: Schema.String,
	onceAt: Schema.optional(Schema.String),
	agentPin: Schema.optional(PinnedAgent),
	context: Schema.Struct({
		resources: Workspace.fields.resources,
		vaultIds: Workspace.fields.vaultIds,
		bindings: Schema.Array(
			Schema.Struct({ ...Binding.fields, vault_id: Schema.optionalKey(Schema.String) }),
		),
		forMachine: Workspace.fields.forMachine,
		machine: Workspace.fields.machine,
		customTools: CustomTools,
	}),
})
export const ScheduleSeed = Schema.Struct({
	sessionId: Schema.String,
	title: Schema.String,
	draft: Draft,
	startingEvents: StartEvents,
	runtime: Schema.Struct({ harness: Schema.String, model: Schema.String }),
	hasRepositories: Schema.Boolean,
	hasMachineCredentials: Schema.Boolean,
})
