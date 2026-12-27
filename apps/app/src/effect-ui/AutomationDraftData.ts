import { Schema } from "effect"
import { Approvals, Binding, CustomTools, PinnedAgent, StartEvents } from "./AutomationData.ts"
import { Workspace } from "./WorkspaceData.ts"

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
	omittedImages: Schema.Boolean,
	runtime: Schema.Struct({
		model: Schema.String,
		customizedAgent: Schema.optionalKey(Schema.Boolean),
	}),
	hasRepositories: Schema.Boolean,
	customizedTools: Schema.Boolean,
})
