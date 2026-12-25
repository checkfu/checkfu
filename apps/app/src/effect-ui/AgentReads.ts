import { Command, Query } from "effect/ui"
import type { JsonAgent } from "@checkfu/sdk/client"
import type {
	AgentTool,
	AgentToolset as ApiAgentToolset,
	CustomTool as ApiCustomTool,
} from "@checkfu/sdk/Schemas"
import { Effect, Schema } from "effect"
import { checkfu } from "../api.ts"
import { CollectionError, collectionError } from "./Collection.ts"

const ConnectorPermissionConfig = {
	enabled: Schema.optionalKey(Schema.Boolean),
	permission_policy: Schema.optionalKey(
		Schema.Struct({ type: Schema.Literals(["always_allow", "always_ask", "allow_read_only"]) }),
	),
}
const ToolConfigs = Schema.optionalKey(
	Schema.Array(Schema.Struct({ name: Schema.String, ...ConnectorPermissionConfig })),
)
export const McpToolset = Schema.Struct({
	type: Schema.Literal("mcp_toolset"),
	mcp_server_name: Schema.String,
	default_config: Schema.optionalKey(Schema.Struct(ConnectorPermissionConfig)),
	configs: ToolConfigs,
})

const isAgentToolset = (value: unknown): value is ApiAgentToolset =>
	typeof value === "object" && value !== null && "type" in value && value.type === "agent_toolset"
// Read by kind with the SDK's type, so a built-in tool or a setting the form has no editor for
// is kept as saved instead of dropped.
export const AgentToolset = Schema.declare(isAgentToolset)
const isCustomTool = (value: unknown): value is ApiCustomTool =>
	typeof value === "object" && value !== null && "type" in value && value.type === "custom"
export const CustomTool = Schema.declare(isCustomTool)
export const OpenApiSelection = Schema.Struct({
	response_schemas: Schema.optionalKey(Schema.Boolean),
	path_item: Schema.optionalKey(Schema.Struct({ path: Schema.String, openapi: Schema.String })),
	omit_query_parameters: Schema.optionalKey(Schema.Array(Schema.String)),
	operations: Schema.optionalKey(Schema.Array(Schema.String)),
	tags: Schema.optionalKey(Schema.Array(Schema.String)),
})
export const OpenApiOperation = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	method: Schema.Literals(["get", "put", "post", "delete", "options", "head", "patch"]),
	path: Schema.String,
	parameters: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			in: Schema.Literals(["path", "query", "header"]),
			required: Schema.Boolean,
			explode: Schema.Boolean,
			style: Schema.Literals([
				"simple",
				"form",
				"spaceDelimited",
				"pipeDelimited",
				"deepObject",
				"json",
			]),
		}),
	),
	body: Schema.optionalKey(
		Schema.Struct({ content_type: Schema.String, required: Schema.Boolean }),
	),
	input_schema: Schema.JsonObject,
	output_schema: Schema.optionalKey(Schema.JsonObject),
	effect: Schema.optionalKey(Schema.Literals(["read", "write", "destructive"])),
})
const OpenApiSource = {
	include: Schema.optionalKey(OpenApiSelection),
	base_url: Schema.optionalKey(Schema.String),
}
export const OpenApiToolset = Schema.Struct({
	type: Schema.Literal("openapi_toolset"),
	name: Schema.String,
	base_url: Schema.String,
	source: Schema.optionalKey(
		Schema.Union([
			Schema.Struct({ document_url: Schema.String, ...OpenApiSource }),
			Schema.Struct({ document_sha256: Schema.String, ...OpenApiSource }),
		]),
	),
	operations: Schema.Array(OpenApiOperation),
	default_config: Schema.optionalKey(Schema.Struct(ConnectorPermissionConfig)),
	configs: ToolConfigs,
})
const isTool = (value: unknown): value is AgentTool =>
	typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
// The API validates an agent's tools and the SDK types them. Reading them by kind only keeps a
// kind the dashboard has no editor for readable, without shipping the SDK's tool schemas.
const ApiAgentTool = Schema.declare(isTool)
const isDraft = (value: unknown): value is NonNullable<JsonAgent["draft"]> =>
	typeof value === "object" && value !== null && "changes" in value && "base_version" in value
// The API checks a draft when it is saved; the page reads its fields by name where it shows them.
export const ApiAgentDraft = Schema.declare(isDraft)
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
		provider_credential_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
	system: Schema.NullOr(Schema.String),
	description: Schema.NullOr(Schema.String),
	mcp_servers: Schema.Array(
		Schema.Struct({ type: Schema.Literal("url"), name: Schema.String, url: Schema.String }),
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
