import { Command, Query } from "effect/ui"
import type { JsonAgent } from "@checkfu/sdk/client"
import type { AgentTool } from "@checkfu/sdk/Schemas"
import { Effect, Schema } from "effect"
import { checkfu } from "../api.ts"
import { CollectionError, collectionError } from "./Collection.ts"

const isTool = (value: unknown): value is AgentTool =>
	typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
// The API validates an agent's tools and the SDK types them. Reading them by kind only keeps a
// kind the dashboard has no editor for readable, without shipping the SDK's tool schemas.
const ApiAgentTool = Schema.declare(isTool)
const isDraft = (value: unknown): value is NonNullable<JsonAgent["draft"]> =>
	typeof value === "object" && value !== null && "changes" in value && "base_version" in value
// The API checks a draft when it is saved; the page reads its fields by name where it shows them.
export const ApiAgentDraft = Schema.declare(isDraft)
export const ModelFallbacks = Schema.Array(Schema.Struct({ id: Schema.String }))
export const ReasoningEffort = Schema.Literals(["low", "medium", "high", "xhigh", "max"])
export const ResourceMetadata = Schema.Record(Schema.String, Schema.String)
export const ResourceWarnings = Schema.Array(
	Schema.Struct({ type: Schema.Literal("browser_disabled"), message: Schema.String }),
)
export const Skills = Schema.Array(
	Schema.Struct({
		type: Schema.Literal("skill"),
		artifact_id: Schema.String,
		version: Schema.optionalKey(Schema.Finite),
	}),
)
export const Subagents = Schema.Struct({
	max_concurrent: Schema.Finite,
	agents: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({ agent_id: Schema.String, version: Schema.optionalKey(Schema.Finite) }),
		),
	),
})

const memory = {
	access: Schema.optionalKey(Schema.Literals(["read_only", "read_write"])),
	instructions: Schema.optionalKey(Schema.NullOr(Schema.String)),
}
export const AgentSettings = {
	default_model_spend_limit_micro_usd: Schema.optionalKey(Schema.Finite),
	turn_timeout_seconds: Schema.optionalKey(Schema.Finite),
	stream_idle_timeout_seconds: Schema.optionalKey(Schema.Finite),
	requires_action_timeout_seconds: Schema.optionalKey(Schema.Finite),
	max_identical_tool_calls: Schema.optionalKey(Schema.Finite),
	max_tool_calls_per_turn: Schema.optionalKey(Schema.Finite),
	memory_stores: Schema.optionalKey(
		Schema.Array(
			Schema.Union([
				Schema.Struct({ type: Schema.Literal("default"), access: memory.access }),
				Schema.Struct({
					type: Schema.Literal("memory_store"),
					memory_store_id: Schema.String,
					...memory,
				}),
			]),
		),
	),
	handoff_tools: Schema.optionalKey(Schema.Array(Schema.String)),
}
export const Agent = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("agent"),
	version: Schema.Finite,
	name: Schema.String,
	replies_only: Schema.optionalKey(Schema.Boolean),
	model: Schema.Struct({
		id: Schema.String,
		effort: Schema.optionalKey(Schema.NullOr(ReasoningEffort)),
		fallbacks: Schema.optionalKey(ModelFallbacks),
		provider_credential_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
	system: Schema.NullOr(Schema.String),
	description: Schema.NullOr(Schema.String),
	mcp_servers: Schema.Array(
		Schema.Struct({
			type: Schema.Literal("url"),
			name: Schema.String,
			url: Schema.String,
			send_caller_token: Schema.optionalKey(Schema.Boolean),
		}),
	),
	tools: Schema.Array(ApiAgentTool),
	...AgentSettings,
	git_identity: Schema.optionalKey(Schema.Struct({ name: Schema.String, email: Schema.String })),
	skills: Skills,
	subagents: Schema.NullOr(Subagents),
	metadata: ResourceMetadata,
	draft: Schema.NullOr(ApiAgentDraft),
	created_at: Schema.String,
	updated_at: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
	/** What this deployment cannot give the agent's sessions, such as the browser its tools ask for. */
	warnings: Schema.optionalKey(ResourceWarnings),
})
export const AgentKey = Schema.Struct({
	id: Schema.String,
	version: Schema.optionalKey(Schema.Finite),
})

export class GetAgent extends Query.Service<GetAgent>()("dashboard/GetAgent", {
	args: AgentKey,
	success: Agent,
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ id, version }) =>
		Effect.tryPromise({
			try: (signal) => checkfu.agents.retrieve(id, { version, signal }),
			catch: collectionError,
		}),
	)
}

export class RefreshAgent extends Command.Service<RefreshAgent>()("dashboard/RefreshAgent", {
	args: AgentKey,
	invalidates: (args) => [GetAgent.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
