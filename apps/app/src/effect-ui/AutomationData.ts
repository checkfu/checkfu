import { Schema } from "effect"
import { AutomationMounts } from "./mount-schemas.ts"

const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String })
export const StartEvents = Schema.Array(
	Schema.Struct({
		type: Schema.Literal("user.message"),
		content: Schema.Array(TextBlock),
	}),
)
const AutomationStatus = Schema.Literals(["active", "paused", "archived"])
export const PinnedAgent = Schema.Struct({
	id: Schema.String,
	version: Schema.Finite,
	profile: Schema.optionalKey(Schema.String),
})
export const Binding = Schema.Struct({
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
