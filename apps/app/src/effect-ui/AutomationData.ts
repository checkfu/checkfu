import { Schema } from "effect"
import { AutomationMounts, Workspace } from "./WorkspaceData.ts"

const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })
const StartEvents = Schema.Array(
	Schema.Struct({
		type: Schema.Literal("user.message"),
		content: Schema.Array(TextBlock),
	}),
)
const AutomationStatus = Schema.Literals(["active", "paused", "archived"])
const PinnedAgent = Schema.Struct({
	id: Schema.String,
	version: Schema.Finite,
	profile: Schema.optionalKey(Schema.String),
})
const Binding = Schema.Struct({
	mcp_server_name: Schema.String,
	credential_id: Schema.String,
})
const MachineBinding = Schema.Struct({
	credential_id: Schema.String,
	env: Schema.optionalKey(Schema.String),
})
export const CustomTools = Schema.Literals(["refuse", "wait"])
export const Approvals = Schema.Literals(["refuse", "wait"])
export const Schedule = Schema.Union([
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
	creator_session_id: Schema.optionalKey(Schema.String),
	name: Schema.String,
	description: Schema.NullOr(Schema.String),
	agent: Schema.NullOr(PinnedAgent),
	environment_id: Schema.NullOr(Schema.String),
	schedule: Schema.NullOr(Schedule),
	status: AutomationStatus,
	pause_reason: Schema.NullOr(Schema.String),
	revision: Schema.Finite,
	last_run_at: Schema.NullOr(Schema.String),
	metadata: Schema.Record(Schema.String, Schema.String),
	created_at: Schema.String,
	updated_at: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
	initial_events: Schema.NullOr(StartEvents),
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
	approvals: Approvals,
	run_count: Schema.Finite,
	started_count: Schema.optionalKey(Schema.Finite),
	skipped_count: Schema.optionalKey(Schema.Finite),
	workflow_usage: Schema.optionalKey(
		Schema.Struct({
			metered_runs: Schema.Finite,
			steps: Schema.Finite,
			tool_calls: Schema.Finite,
		}),
	),
	upcoming_runs_at: Schema.Array(Schema.String),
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
	workflow: Schema.optionalKey(Schema.Boolean),
	context: Schema.Struct({
		resources: Workspace.fields.resources,
		vaultIds: Workspace.fields.vaultIds,
		bindings: Schema.Array(
			Schema.Struct({ ...Binding.fields, vault_id: Schema.optionalKey(Schema.String) }),
		),
		forMachine: Workspace.fields.forMachine,
		machine: Workspace.fields.machine,
		customTools: CustomTools,
		approvals: Approvals,
	}),
})
export const ScheduleSeed = Schema.Struct({
	sessionId: Schema.String,
	title: Schema.String,
	draft: Draft,
	startingEvents: StartEvents,
	runtime: Schema.Struct({
		harness: Schema.String,
		model: Schema.String,
		customizedAgent: Schema.optionalKey(Schema.Boolean),
	}),
	hasRepositories: Schema.Boolean,
	customizedTools: Schema.Boolean,
})
