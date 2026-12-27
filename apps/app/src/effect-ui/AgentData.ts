import { workspacesRetrieve } from "@checkfu/sdk/fetch"
import type { FetchResult } from "@checkfu/sdk/fetch"
import type {
	AgentToolset as ApiAgentToolset,
	CustomTool as ApiCustomTool,
} from "@checkfu/sdk/Schemas"
import { Command, Query } from "effect/ui"
import { Effect, Option, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { getActiveWorkspaceId } from "../workspace-selection.ts"
import { listModels, readModel } from "../model-search-api.ts"
import { Credential, listProviderCredentials } from "../model-provider-credentials.ts"
import { CollectionError, collectionError } from "./Collection.ts"

// Browser projections of the SDK's wire resource. Writes still go through the
// SDK and existing definition parsers, including OpenAPI document imports.
import {
	AgentSettings,
	Skills,
	Subagents,
	ResourceMetadata,
	ModelFallbacks,
	ReasoningEffort,
} from "./AgentReads.ts"
import { isOtherTool } from "../agent-tool-kinds.ts"
import type { OtherTool } from "../agent-tool-kinds.ts"

const ConnectorPermissionConfig = {
	idempotent: Schema.optionalKey(Schema.Boolean),
	enabled: Schema.optionalKey(Schema.Boolean),
	permission_policy: Schema.optionalKey(
		Schema.Struct({ type: Schema.Literals(["always_allow", "always_ask", "allow_read_only"]) }),
	),
}
const Match = Schema.optionalKey(Schema.Literals(["prefix", "exclude"]))
const ToolConfigs = Schema.optionalKey(
	Schema.Array(Schema.Struct({ name: Schema.String, match: Match, ...ConnectorPermissionConfig })),
)
const McpToolset = Schema.Struct({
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
const CustomTool = Schema.declare(isCustomTool)
const OpenApiSelection = Schema.Struct({
	response_schemas: Schema.optionalKey(Schema.Boolean),
	path_item: Schema.optionalKey(Schema.Struct({ path: Schema.String, openapi: Schema.String })),
	omit_query_parameters: Schema.optionalKey(Schema.Array(Schema.String)),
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

const isStoredOtherTool = (value: unknown): value is OtherTool =>
	typeof value === "object" &&
	value !== null &&
	"type" in value &&
	typeof value.type === "string" &&
	isOtherTool({ type: value.type })

const Policy = Schema.Literals(["", "always_allow", "always_ask", "allow_read_only"])
const Override = Schema.Struct({
	match: Match,
	idempotent: Schema.optionalKey(Schema.Boolean),
	name: Schema.String,
	policy: Policy,
	enabled: Schema.optional(Schema.Boolean),
	savedName: Schema.optionalKey(Schema.String),
})
export const ServerDraft = Schema.Struct({
	row: Schema.String,
	name: Schema.String,
	nameEdited: Schema.Boolean,
	url: Schema.String,
	fallback: Policy,
	defaultEnabled: Schema.optional(Schema.Boolean),
	defaultIdempotent: Schema.optionalKey(Schema.Boolean),
	overrides: Schema.Array(Override),
	stored: Schema.UndefinedOr(McpToolset),
	savedUrl: Schema.optionalKey(Schema.String),
	sendCallerToken: Schema.optionalKey(Schema.Boolean),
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
export const OpenApiInput = Schema.Union([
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
	repliesOnly: Schema.Boolean,
	model: Schema.String,
	modelFallbacks: Schema.optional(ModelFallbacks),
	modelEffort: Schema.optional(Schema.NullOr(ReasoningEffort)),
	modelCredential: Schema.optional(Schema.NullOr(Schema.String)),
	system: Schema.NullOr(Schema.String),
	description: Schema.NullOr(Schema.String),
	gitIdentity: Schema.optional(Schema.Struct({ name: Schema.String, email: Schema.String })),
	metadata: Schema.optional(ResourceMetadata),
	...AgentSettings,
	skills: Schema.optionalKey(Skills),
	subagents: Schema.optionalKey(Schema.NullOr(Subagents)),
	servers: Schema.Array(ServerDraft),
	customTools: Schema.Array(CustomToolDraft),
	apis: Schema.optionalKey(Schema.Array(OpenApiInput)),
	builtins: Schema.optionalKey(AgentToolset),
	otherTools: Schema.optionalKey(Schema.Array(Schema.declare(isStoredOtherTool))),
	toolOrder: Schema.Array(Schema.String),
	savedName: Schema.optional(Schema.String),
	savedModel: Schema.optional(Schema.String),
})

const ModelsKey = Schema.Struct({
	search: Schema.String,
})
const ModelPage = Schema.Struct({
	rows: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			retires_on: Schema.optionalKey(Schema.String),
			replaced_by: Schema.optionalKey(Schema.String),
		}),
	),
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
	static readonly layer = this.toLayer(({ search }, cursor) =>
		Effect.tryPromise({
			try: async (signal) => {
				const page = await listModels(search, Option.getOrUndefined(cursor), signal)
				return { rows: page.data, cursor: Option.getOrNull(cursor), next: page.next_page }
			},
			catch: collectionError,
		}),
	)
}

/** The models to start an agent with: none that its provider ends, those in `used` first. */
export const suggestedModels = (
	models: (typeof ModelPage.Type)["rows"],
	used: ReadonlyArray<string | undefined> = [],
): ReadonlyArray<string> => {
	const ids = models.flatMap(({ id, retires_on, replaced_by }) =>
		retires_on === undefined && replaced_by === undefined ? [id] : [],
	)
	return [...new Set([...ids.filter((id) => used.includes(id)), ...ids])]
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

/** When the model's provider stops serving it, for the models the provider named a day for. */
export class ModelRetirement extends Query.Service<ModelRetirement>()("dashboard/ModelRetirement", {
	args: { id: Schema.String },
	success: Schema.Struct({
		unusable_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
		retires_on: Schema.optionalKey(Schema.String),
		replaced_by: Schema.optionalKey(Schema.String),
	}),
	error: CollectionError,
	staleTime: 300_000,
}) {
	static readonly layer = this.toLayer(({ id }) =>
		Effect.tryPromise({ try: (signal) => readModel(id, signal), catch: collectionError }),
	)
}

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

// The SDK's own check brings its whole schema module into a page's code.
export const WorkspaceModelAlias = Schema.Literals(["workspace-default", "workspace-fast"])
/** A model a workspace names and the saved key it uses, each empty when there is none. */
export const WorkspaceModelChoice = Schema.Struct({ id: Schema.String, credential: Schema.String })

export const workspaceModelChoices = ({
	default_model,
	default_fast_model,
}: Pick<FetchResult<"workspaces.retrieve">, "default_model" | "default_fast_model">) => {
	const choice = (model: typeof default_model) => ({
		id: model?.id ?? "",
		credential: model?.provider_credential_id ?? "",
	})
	return {
		"workspace-default": choice(default_model),
		"workspace-fast": choice(default_fast_model),
	}
}

/** The models that agents on "workspace-default" and "workspace-fast" run on now. */
export class WorkspaceModels extends Query.Service<WorkspaceModels>()("dashboard/WorkspaceModels", {
	success: Schema.Struct({
		"workspace-default": WorkspaceModelChoice,
		"workspace-fast": WorkspaceModelChoice,
	}),
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: async () =>
				workspaceModelChoices(
					await apiRequest(workspacesRetrieve, { path: { workspace_id: getActiveWorkspaceId() } }),
				),
			catch: collectionError,
		}),
	)
}

export class RefreshModelKeys extends Command.Service<RefreshModelKeys>()(
	"dashboard/RefreshModelKeys",
	{
		invalidates: () => [AgentCredentials, ListModels],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export { Agent, AgentKey, GetAgent, RefreshAgent } from "./AgentReads.ts"
