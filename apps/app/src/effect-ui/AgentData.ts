import { AGENT_HARNESSES } from "@checkfu/sdk/AgentInput"
import { Command, Query } from "@effect/ui"
import { Effect, Option, Schema } from "effect"
import { checkfu } from "../api.ts"
import { listProviderCredentials, providerNames } from "../model-provider-credentials.ts"
import { CollectionError, collectionError } from "./Collection.ts"

// Browser projections of the SDK's wire resource. Writes still go through the
// SDK and existing definition parsers, including OpenAPI document imports.
const PermissionConfig = {
	enabled: Schema.optionalKey(Schema.Boolean),
	permission_policy: Schema.optionalKey(
		Schema.Struct({ type: Schema.Literals(["always_allow", "always_ask"]) }),
	),
}
const ToolConfigs = Schema.optionalKey(
	Schema.Array(Schema.Struct({ name: Schema.String, ...PermissionConfig })),
)
const McpToolset = Schema.Struct({
	type: Schema.Literal("mcp_toolset"),
	mcp_server_name: Schema.String,
	default_config: Schema.optionalKey(Schema.Struct(PermissionConfig)),
	configs: ToolConfigs,
})
const CustomTool = Schema.Struct({
	type: Schema.Literal("custom"),
	name: Schema.String,
	description: Schema.String,
	input_schema: Schema.JsonObject,
})
const OpenApiSelection = Schema.Struct({
	operations: Schema.optionalKey(Schema.Array(Schema.String)),
	tags: Schema.optionalKey(Schema.Array(Schema.String)),
})
const OpenApiOperation = Schema.Struct({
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
})
const OpenApiSource = {
	include: Schema.optionalKey(OpenApiSelection),
	base_url: Schema.optionalKey(Schema.String),
}
const OpenApiToolset = Schema.Struct({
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
	default_config: Schema.optionalKey(Schema.Struct(PermissionConfig)),
	configs: ToolConfigs,
})
const ResourceMetadata = Schema.Record(Schema.String, Schema.String)
export const Agent = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("agent"),
	version: Schema.Finite,
	name: Schema.String,
	harness: Schema.String,
	model: Schema.Struct({
		id: Schema.String,
		provider_credential_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
	system: Schema.NullOr(Schema.String),
	description: Schema.NullOr(Schema.String),
	mcp_servers: Schema.Array(
		Schema.Struct({ type: Schema.Literal("url"), name: Schema.String, url: Schema.String }),
	),
	tools: Schema.Array(Schema.Union([McpToolset, CustomTool, OpenApiToolset])),
	metadata: Schema.optionalKey(ResourceMetadata),
	created_at: Schema.String,
	updated_at: Schema.String,
	archived_at: Schema.NullOr(Schema.String),
})
export const AgentKey = Schema.Struct({
	id: Schema.String,
	version: Schema.optionalKey(Schema.Finite),
})

const Policy = Schema.Literals(["", "always_allow", "always_ask"])
const Override = Schema.Struct({
	name: Schema.String,
	policy: Policy,
	enabled: Schema.optional(Schema.Boolean),
	savedName: Schema.optionalKey(Schema.String),
})
export const ServerDraft = Schema.Struct({
	row: Schema.String,
	name: Schema.String,
	url: Schema.String,
	fallback: Policy,
	defaultEnabled: Schema.optional(Schema.Boolean),
	overrides: Schema.Array(Override),
	stored: Schema.UndefinedOr(McpToolset),
	savedUrl: Schema.optionalKey(Schema.String),
})
export const CustomToolDraft = Schema.Struct({
	name: Schema.String,
	description: Schema.String,
	schema: Schema.String,
	stored: Schema.optionalKey(CustomTool),
	savedDescription: Schema.optional(Schema.String),
})
const OpenApiImport = {
	type: Schema.Literal("openapi_toolset"),
	name: Schema.String,
	base_url: Schema.optionalKey(Schema.String),
	include: Schema.optionalKey(OpenApiSelection),
	default_config: OpenApiToolset.fields.default_config,
	configs: OpenApiToolset.fields.configs,
}
const OpenApiInput = Schema.Union([
	Schema.Struct({
		...OpenApiToolset.fields,
		operations: Schema.Array(
			Schema.Struct({
				...OpenApiOperation.fields,
				input_schema: Schema.optionalKey(Schema.JsonObject),
			}),
		),
	}),
	Schema.Struct({ ...OpenApiImport, document: Schema.JsonObject }),
	Schema.Struct({ ...OpenApiImport, document_url: Schema.String }),
])
export const Draft = Schema.Struct({
	name: Schema.String,
	harness: Schema.Literals(["", ...AGENT_HARNESSES]),
	model: Schema.String,
	modelCredential: Schema.optional(Schema.NullOr(Schema.String)),
	system: Schema.NullOr(Schema.String),
	description: Schema.NullOr(Schema.String),
	metadata: Schema.optional(ResourceMetadata),
	servers: Schema.Array(ServerDraft),
	customTools: Schema.Array(CustomToolDraft),
	apis: Schema.optionalKey(Schema.Array(OpenApiInput)),
	toolOrder: Schema.Array(Schema.String),
	savedName: Schema.optional(Schema.String),
	savedModel: Schema.optional(Schema.String),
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

export const ModelsKey = Schema.Struct({
	search: Schema.String,
	harness: Schema.optionalKey(Schema.Literals(AGENT_HARNESSES)),
})
const ModelPage = Schema.Struct({
	rows: Schema.Array(Schema.Struct({ id: Schema.String })),
	cursor: Schema.NullOr(Schema.String),
	next: Schema.NullOr(Schema.String),
})
export class ListModels extends Query.InfiniteService<ListModels>()("dashboard/AgentModels", {
	args: ModelsKey,
	page: ModelPage,
	items: (page: typeof ModelPage.Type) => page.rows,
	key: ({ id }) => id,
	cursor: Schema.String,
	next: ({ next }, pages) =>
		next === null || next.trim() === "" || pages.some(({ cursor }) => cursor === next)
			? Option.none()
			: Option.some(next),
	error: CollectionError,
	staleTime: 30_000,
}) {
	static readonly layer = this.toLayer(({ search, harness }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = await checkfu.models.list(
					search,
					harness,
					Option.getOrUndefined(cursor),
					signal,
				)
				return { rows: page.data, cursor: Option.getOrNull(cursor), next: page.next_page }
			},
			catch: collectionError,
		}),
	)
}

export class RefreshModels extends Command.Service<RefreshModels>()(
	"dashboard/RefreshAgentModels",
	{
		args: ModelsKey,
		invalidates: (args) => [ListModels.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Credential = Schema.Struct({
	id: Schema.String,
	display_name: Schema.String,
	provider: Schema.Literals(["openai", "anthropic", "openrouter"]),
})
export class AgentCredentials extends Query.Service<AgentCredentials>()(
	"dashboard/AgentCredentials",
	{
		success: Schema.Array(Credential),
		error: CollectionError,
		staleTime: 0,
	},
) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: listProviderCredentials,
			catch: collectionError,
		}),
	)
}
export { providerNames }
