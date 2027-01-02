import { MAX_AUTOMATION_STORED_OUTPUT_BYTES } from "./AutomationCodeLimits.ts"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import * as SchemaGetter from "effect/SchemaGetter"
import { InboundBindingType } from "./InboundSources.ts"
import * as Struct from "effect/Struct"
import * as Tuple from "effect/Tuple"
import { secretText } from "./Secret.ts"
import { SessionStatusIdle, SessionStatusRunning } from "./SessionEventNames.ts"
import { WEBHOOK_EVENT_TYPES } from "./WebhookEventTypes.ts"
import {
	AgentId,
	SessionId,
	RecordedActor,
	SinglePathSegmentCheck,
	MAX_IDENTIFIER_LENGTH,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
} from "./SchemaPrimitives.ts"
import {
	MAX_AUTOMATION_CRITERIA_ATTEMPTS,
	AutomationNodeId,
	AutomationScriptToolName,
} from "./AutomationRuns.ts"
import { AutomationCredential, InboundBindingId } from "./AutomationTriggers.ts"
export { HistoryStoreConfig } from "./HistoryStore.ts"
export {
	AgentId,
	SessionId,
	Actor,
	SinglePathSegmentCheck,
	MAX_IDENTIFIER_LENGTH,
	MAX_ERROR_TYPE_LENGTH,
	MAX_ERROR_MESSAGE_LENGTH,
	NonNegativeInt,
	PositiveInt,
	ResourceId,
	ErrorType,
	ErrorMessage,
} from "./SchemaPrimitives.ts"
export {
	MAX_AUTOMATION_NODE_ID_LENGTH,
	MAX_AUTOMATION_CRITERIA_ATTEMPTS,
	AutomationNodeId,
	AutomationRunStep,
	AutomationCriterionArtifact,
	AutomationStoredOutput,
	AutomationScriptCall,
	AutomationActionAttempt,
	AutomationRunFirstTurnStatus,
	AutomationRunOutcome,
	AutomationRunStatus,
	defaultAutomationReplayNode,
	DEFAULT_AUTOMATION_GRAPH,
} from "./AutomationRuns.ts"
export { InboundBindingId, AutomationIncomingTrigger } from "./AutomationTriggers.ts"
export { GitHubWebhookEvents, LinearWebhookEvents, NotionWebhookEvents } from "./InboundSources.ts"
export {
	AutomationCatalogPolling,
	AutomationPolling,
	MAX_AUTOMATION_POLL_SECONDS,
	MIN_AUTOMATION_POLL_SECONDS,
} from "./AutomationPolling.ts"
import { AgentEffort } from "./ModelEffort.ts"
export { AGENT_EFFORTS, AgentEffort } from "./ModelEffort.ts"
import {
	WORKSPACE_DEFAULT_MODEL,
	WORKSPACE_FAST_MODEL,
	WorkspaceModel as WorkspaceModelSchema,
} from "./WorkspaceModel.ts"
export {
	ConcreteModelId,
	WORKSPACE_DEFAULT_MODEL,
	WORKSPACE_FAST_MODEL,
	isWorkspaceModelAlias,
} from "./WorkspaceModel.ts"
export type { WorkspaceModelAlias } from "./WorkspaceModel.ts"
export { SESSION_AUTOMATION_MCP_SERVER } from "./AgentInput.ts"
import { CredentialSend, CredentialTargets } from "./CredentialTarget.ts"
import { credentialHost } from "./CredentialTargetUrl.ts"
import {
	MACHINE_ENV_NAME,
	MAX_MACHINE_CREDENTIAL_ENV_LENGTH,
	isReservedMachineEnv,
} from "./MachineCredentialEnv.ts"
import { MAX_MEMORY_PATH_LENGTH, MemoryPath } from "./MemoryPath.ts"
import { hasPublicHost, isHttpsServerAndPath } from "./WebhookUrl.ts"

export { matchesAnyTarget, matchesBinding } from "./CredentialTarget.ts"
export { MAX_MEMORY_PATH_LENGTH, MemoryPath } from "./MemoryPath.ts"
export { truncateText } from "./TextBounds.ts"

export const MAX_AGENT_NAME_LENGTH = 256
export const MAX_AGENT_DESCRIPTION_LENGTH = 2048

export const MAX_ENVIRONMENT_NAME_LENGTH = 256
export const MAX_ENVIRONMENT_DESCRIPTION_LENGTH = 1024

export const MAX_AUTOMATION_NAME_LENGTH = 256
export const MAX_AUTOMATION_DESCRIPTION_LENGTH = 2048
export const MAX_CRON_EXPRESSION_LENGTH = 256
export const MAX_TIMEZONE_LENGTH = 64

export const MAX_TITLE_LENGTH = TITLE_LENGTH_LIMIT
export const MAX_SESSION_INITIAL_EVENTS = 50
export const MAX_THINKING_TEXT_LENGTH = 16_384

export const MicroUsd = Schema.Int.check(
	Schema.isGreaterThanOrEqualTo(0),
	Schema.isLessThanOrEqualTo(MAX_QUERY_INTEGER),
).annotate({ description: "Millionths of one US dollar" })

export const ModelRequestCost = Schema.Union([
	Schema.Struct({
		type: Schema.Literals(["catalog_estimate", "provider_reported"]),
		micro_usd: MicroUsd,
	}),
	Schema.Struct({ type: Schema.Literal("unknown"), micro_usd: Schema.Null }),
	Schema.Struct({
		type: Schema.Literal("cancelled_before_dispatch"),
		micro_usd: Schema.Literal(0),
	}),
])
export type ModelRequestCost = typeof ModelRequestCost.Type

export const NonEmptyString = Schema.String.check(Schema.isMinLength(1))

import {
	ABSOLUTE_MOUNT_PATH,
	ARTIFACT_FILE_NAME,
	ARTIFACT_MOUNT_ROOT,
	ARTIFACT_PATH,
	FILE_MOUNT_ROOT,
	MAX_ARTIFACT_MOUNT_NAME_CODE_POINTS,
	MAX_FILE_MOUNT_RELATIVE_LENGTH,
	MAX_MOUNT_PATH_LENGTH,
	filePathWithinUploads,
	isRelativeFileMountPath,
	mountSegment,
} from "./PathSegment.ts"
import {
	MAX_BRANCH_NAME_LENGTH as branchNameLimit,
	REPOSITORY_COMMIT,
	REPOSITORY_MOUNT_PATH,
	REPOSITORY_MOUNT_ROOT as repositoryMountRoot,
	REPOSITORY_URL,
	REPOSITORY_URL_INPUT,
	canonicalRepositoryUrl,
	isBranchName,
	isRepositoryName,
} from "./Repository.ts"
export { ARTIFACT_MOUNT_ROOT, FILE_MOUNT_ROOT, MAX_MOUNT_PATH_LENGTH } from "./PathSegment.ts"

export { SINGLE_PATH_SEGMENT_MESSAGE, isSinglePathSegment } from "./PathSegment.ts"

export const ResourceListCursor = Schema.String.check(
	Schema.isPattern(/^\d{1,15}:[^/\\]+$/u, { expected: "a page token from this list's next_page" }),
).annotate({
	description: "Opaque page token from the previous response's next_page.",
})

export const AgentVersionId = Schema.String.check(
	Schema.isMinLength(1),
	SinglePathSegmentCheck,
).pipe(Schema.brand("AgentVersionId"))
export type AgentVersionId = typeof AgentVersionId.Type

export const EnvironmentId = Schema.String.check(
	Schema.isMinLength(1),
	SinglePathSegmentCheck,
).pipe(Schema.brand("EnvironmentId"))
export type EnvironmentId = typeof EnvironmentId.Type

export const AutomationId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_AUTOMATION_ID_LENGTH),
	SinglePathSegmentCheck,
).pipe(Schema.brand("AutomationId"))
export type AutomationId = typeof AutomationId.Type

export const VaultId = Schema.String.check(Schema.isMinLength(1), SinglePathSegmentCheck).pipe(
	Schema.brand("VaultId"),
)
export type VaultId = typeof VaultId.Type

/** A request's name check: refused when it holds nothing but white space. */
export const isNotBlank = (label: string) =>
	Schema.makeFilter((value: string) => value.trim().length > 0 || `${label} must not be blank.`, {
		toJsonSchema: () => [{}, true],
	})

const NAME_CHARACTERS = new RegExp(String.raw`^[^\u0000-\u001f\u007f-\u009f]*$`, "u")
/** The check of a new or changed name. Responses do without it, so a stored name always reads. */
export const hasNoControlCharacters = Schema.isPattern(NAME_CHARACTERS, {
	expected: "a name without line breaks or other control characters",
})

export const AgentName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxCodePoints(MAX_AGENT_NAME_LENGTH),
)
export const AgentDescription = Schema.String.check(
	Schema.isMaxCodePoints(MAX_AGENT_DESCRIPTION_LENGTH),
)
export const AgentSystem = Schema.String.check(Schema.isMaxCodePoints(MAX_AGENT_SYSTEM_LENGTH))

export const AgentHarness = Schema.Literal("pi")
export type AgentHarness = typeof AgentHarness.Type

export const ProviderCredentialId = Schema.String.check(
	Schema.isPattern(/^pcrd_[0-9a-f]{32}$/u, { expected: "a provider credential ID (pcrd_...)" }),
)
export type ProviderCredentialId = typeof ProviderCredentialId.Type

export const ProviderCredentialProvider = Schema.String.check(
	Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u, { expected: "a lowercase ID: a-z, 0-9 or -" }),
).annotate({
	description:
		"Model provider ID, such as openai. A key can be saved for each catalog provider Checkfu runs with a saved key.",
})
export type ProviderCredentialProvider = typeof ProviderCredentialProvider.Type

/** Host-owned credential provider. Its keys are never sent to an inference address. */
export const HOST_CREDENTIAL_PROVIDER = "typesafe"

export const isDecisionCredentialProvider = (
	provider: ProviderCredentialProvider | undefined,
): provider is typeof HOST_CREDENTIAL_PROVIDER | "openrouter" =>
	provider === HOST_CREDENTIAL_PROVIDER || provider === "openrouter"

const CLOUDFLARE_DECISION_PREFIX = "cloudflare-ai-gateway/"
export const cloudflareDecisionModel = (model: string) =>
	model.startsWith(CLOUDFLARE_DECISION_PREFIX)
		? model.slice(CLOUDFLARE_DECISION_PREFIX.length)
		: undefined

export const AgentModel = Schema.Struct({ id: NonEmptyString })
export type AgentModel = typeof AgentModel.Type

export const MAX_MODEL_FALLBACKS = 3

export const ModelFallbacks = Schema.Array(AgentModel).check(
	Schema.isMaxLength(MAX_MODEL_FALLBACKS),
)

export const AgentModelWithFallbacks = Schema.Struct({
	...AgentModel.fields,
	fallbacks: Schema.optionalKey(ModelFallbacks).annotate({
		description:
			"Backup models, in the order to try them. When the provider of the turn's model stays unavailable before a reply starts, the rest of the turn runs on the next one, and the session's log says so with session.model_fallback. The next turn starts on the first model again. An empty list has none.",
	}),
})

export const AgentModelWithCredential = Schema.Struct({
	...AgentModelWithFallbacks.fields,
	effort: Schema.optionalKey(Schema.NullOr(AgentEffort)).annotate({
		description:
			"Reasoning effort for the agent's turns. Checkfu uses the closest level the model supports. Unset uses the default; on update, null clears it and omitting it keeps the current effort.",
	}),
	provider_credential_id: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({
		description:
			"An inference credential for this agent's model. Null uses deployment credentials.",
	}),
})
export type AgentModelWithCredential = typeof AgentModelWithCredential.Type

export const WorkspaceModel = WorkspaceModelSchema
export type WorkspaceModel = typeof WorkspaceModel.Type

export const MAX_MCP_SERVER_URL_LENGTH = 2048
export const MAX_MCP_SERVERS = 20
export const MAX_OPENAPI_TOOLSETS = 20
export const MAX_MCP_SERVER_NAME_LENGTH = 32

export const McpServerUrl = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MCP_SERVER_URL_LENGTH),
)

export const McpServerName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MCP_SERVER_NAME_LENGTH),
	Schema.isPattern(/^[A-Za-z0-9-]+(?:_[A-Za-z0-9-]+)*$/u, {
		expected:
			"letters, digits, hyphens and single underscores, not starting or ending with an underscore",
	}),
)
export const McpServer = Schema.Struct({
	type: Schema.Literal("url"),
	name: McpServerName,
	url: McpServerUrl,
	send_caller_token: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Send each tool call with an X-Checkfu-Caller header: a signed token, valid for two minutes, naming the workspace, agent, session and tool call, with this server's URL as its audience. Verify it with the keys at /.well-known/jwks.json. Defaults to false.",
		}),
	),
})
export type McpServer = typeof McpServer.Type

export const McpServers = Schema.Array(McpServer).check(Schema.isMaxLength(MAX_MCP_SERVERS))

export const McpServerCredential = Schema.Struct({
	mcp_server_name: McpServerName,
	credential_id: ResourceId,
	vault_id: Schema.optionalKey(ResourceId),
})
export type McpServerCredential = typeof McpServerCredential.Type

export const McpServerCredentials = Schema.Array(McpServerCredential).check(
	Schema.isMaxLength(MAX_MCP_SERVERS + MAX_OPENAPI_TOOLSETS),
)

export const MachineCredentialEnv = Schema.String.check(
	Schema.isMaxLength(MAX_MACHINE_CREDENTIAL_ENV_LENGTH),
	Schema.isPattern(MACHINE_ENV_NAME, {
		expected: "an environment variable name in capitals, digits and underscores",
	}),
	Schema.makeFilter(
		(name: string) =>
			!isReservedMachineEnv(name) ||
			`${name} is set by the machine itself; choose another variable name`,
	),
).annotate({
	description:
		"Environment variable set on the session's machine to a placeholder for this credential, never to the token, so a command line tool that expects a token variable runs",
})

export const MachineCredential = Schema.Struct({
	credential_id: ResourceId,
	vault_id: ResourceId,
	env: Schema.NullOr(MachineCredentialEnv),
})
export type MachineCredential = typeof MachineCredential.Type

export const MachineCredentials = Schema.Array(MachineCredential).check(
	Schema.isMaxLength(MAX_MACHINE_CREDENTIALS),
)

export const PermissionPolicy = Schema.Literals(["always_allow", "always_ask"])
export type PermissionPolicy = typeof PermissionPolicy.Type

export const MAX_MCP_TOOL_POLICIES = 128
export const MAX_MCP_TOOL_NAME_LENGTH = 128
export const MAX_CUSTOM_TOOLS = 64
export const MAX_CUSTOM_TOOL_DESCRIPTION_LENGTH = 4096
export const MAX_CUSTOM_TOOL_INPUT_SCHEMA_LENGTH = 16_384

export const ConnectorPermissionPolicy = Schema.Literals([
	"always_allow",
	"always_ask",
	"allow_read_only",
]).annotate({
	description:
		"always_allow runs calls without asking; always_ask waits for a person; allow_read_only runs MCP tools the server marks read-only and GET or HEAD operations, and asks for the rest.",
})
export type ConnectorPermissionPolicy = typeof ConnectorPermissionPolicy.Type

const permissionConfig = <Policy extends Schema.Top>(policy: Policy) =>
	Schema.Struct({
		enabled: Schema.optionalKey(Schema.Boolean).annotate({
			description:
				"Set false to keep the tool out of the session. Unspecified tools are enabled by default.",
		}),
		permission_policy: Schema.optionalKey(Schema.Struct({ type: policy })),
	})
const PermissionConfig = permissionConfig(PermissionPolicy)
const ConnectorPermissionConfig = Schema.Struct({
	...permissionConfig(ConnectorPermissionPolicy).fields,
	idempotent: Schema.optionalKey(Schema.Boolean).annotate({
		description:
			"Set true when running the tool twice with the same input has the same effect as running it once. A call to an idempotent tool that was cut off before its result was recorded runs again instead of being reported as unconfirmed.",
	}),
})

export const McpToolset = Schema.Struct({
	type: Schema.Literal("mcp_toolset"),
	mcp_server_name: McpServerName,
	default_config: Schema.optionalKey(ConnectorPermissionConfig).annotate({
		description:
			"Defaults for this server's tools. Named configs can override enabled and permission_policy independently. MCP tools are enabled by default. With no permission_policy, a tool that a curated catalog MCP server annotates as read-only runs without asking, and every other tool requires confirmation. Annotations from any other server are not trusted.",
	}),
	configs: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				name: Schema.String.check(
					Schema.isMinLength(1),
					Schema.isMaxLength(MAX_MCP_TOOL_NAME_LENGTH),
				),
				match: Schema.optionalKey(Schema.Literals(["prefix", "exclude"])).annotate({
					description:
						"Omit to match one exact name. A prefix applies its permission policy to names starting with name. An exclusion uses the toolset default for one name. Exact policies win, followed by exclusions and then the longest prefix. Only exact names can change enabled or idempotent.",
				}),
				...ConnectorPermissionConfig.fields,
			}),
		).check(Schema.isMaxLength(MAX_MCP_TOOL_POLICIES)),
	),
})
export type McpToolset = typeof McpToolset.Type

const CUSTOM_TOOL_URL_REFUSAL = "A custom tool's url is a public HTTPS address without a fragment."

const StoredCustomToolUrl = Schema.String.check(
	Schema.isMaxLength(MAX_MCP_SERVER_URL_LENGTH),
	Schema.makeFilter((url: string) => {
		const parsed = URL.canParse(url) ? new URL(url) : undefined
		return (
			(parsed !== undefined &&
				parsed.protocol === "https:" &&
				parsed.username === "" &&
				parsed.password === "" &&
				parsed.hash === "" &&
				!url.includes("#")) ||
			CUSTOM_TOOL_URL_REFUSAL
		)
	}),
).annotate({
	description:
		"A public HTTPS address the platform calls for each call of this tool: a POST with the call as JSON, signed with a caller token, and with the credential from the session's vaults that covers this address. A 2xx answer becomes the tool's result; a 202 leaves the call waiting until the url posts the result to /v1/sessions/{session_id}/tool_callbacks/{custom_tool_use_id} with the callback_token it was sent. Without a url, your application returns the result with user.custom_tool_result.",
})

export const CustomToolUrl = StoredCustomToolUrl.check(
	Schema.makeFilter((url: string) => hasPublicHost(url) || CUSTOM_TOOL_URL_REFUSAL),
)

export const CustomToolName = Schema.String.check(
	Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/u, {
		expected: "1-64 letters, digits, underscores or hyphens",
	}),
)

export const CustomTool = Schema.Struct({
	type: Schema.Literal("custom"),
	name: CustomToolName,
	description: NonEmptyString.check(Schema.isMaxLength(MAX_CUSTOM_TOOL_DESCRIPTION_LENGTH)),
	input_schema: Schema.JsonObject,
	url: Schema.optionalKey(StoredCustomToolUrl),
	deferred: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Offer the tool to the model only after tool_search finds it, by its name or description. Until then its input_schema takes no room in the model's context. Default false.",
		}),
	),
})
export type CustomTool = typeof CustomTool.Type

export const MAX_OPENAPI_OPERATIONS = 256
export const MAX_OPENAPI_OPERATION_NAME_LENGTH = 64
export const MAX_OPENAPI_DESCRIPTION_LENGTH = 1024
export const MAX_OPENAPI_PATH_LENGTH = 2048
export const MAX_OPENAPI_PARAMETERS = 64

const httpsUrl = (refusal: string) =>
	Schema.String.check(
		Schema.isMaxLength(MAX_MCP_SERVER_URL_LENGTH),
		Schema.makeFilter((url: string) => isHttpsServerAndPath(url) || refusal),
	)

const BASE_URL_REFUSAL =
	"A base_url uses a public HTTPS address with only a server and optional path."

const StoredBaseUrl = httpsUrl(BASE_URL_REFUSAL).annotate({
	description:
		"The public HTTPS origin and path where the API is served. All calls use this origin and stay under this path.",
})

export const OpenApiBaseUrl = StoredBaseUrl.check(
	Schema.makeFilter((url: string) => hasPublicHost(url) || BASE_URL_REFUSAL),
)

const DOCUMENT_URL_REFUSAL =
	"A document_url is a public HTTPS address with a server and path, without a query or fragment."

export const OpenApiDocumentUrl = httpsUrl(DOCUMENT_URL_REFUSAL).check(
	Schema.makeFilter((url: string) => hasPublicHost(url) || DOCUMENT_URL_REFUSAL),
)

export const OpenApiOperationName = Schema.String.check(
	Schema.isMaxLength(MAX_OPENAPI_OPERATION_NAME_LENGTH),
	Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/u, {
		expected: "a letter or underscore, then letters, digits and underscores",
	}),
)

export const OpenApiMethod = Schema.Literals([
	"get",
	"put",
	"post",
	"delete",
	"options",
	"head",
	"patch",
])
export type OpenApiMethod = typeof OpenApiMethod.Type

export const OpenApiParameter = Schema.Struct({
	name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
	in: Schema.Literals(["path", "query", "header"]),
	required: Schema.Boolean,
	style: Schema.Literals([
		"simple",
		"form",
		"spaceDelimited",
		"pipeDelimited",
		"deepObject",
		"json",
	]),
	explode: Schema.Boolean,
})
export type OpenApiParameter = typeof OpenApiParameter.Type

export const OpenApiEffect = Schema.Literals(["read", "write", "destructive"]).annotate({
	description:
		"What a call does: read state, add or change it, or possibly remove or overwrite it. The HTTP method decides, and the document can only make it stricter. With no permission_policy a read runs without asking.",
})
export type OpenApiEffect = typeof OpenApiEffect.Type

export const OpenApiOperation = Schema.Struct({
	name: OpenApiOperationName,
	description: Schema.String.check(Schema.isMaxLength(MAX_OPENAPI_DESCRIPTION_LENGTH)),
	method: OpenApiMethod,
	path: Schema.String.check(
		Schema.isMaxLength(MAX_OPENAPI_PATH_LENGTH),
		Schema.isPattern(/^\/[^?#]*$/u, { expected: "a path starting with a slash, without a query" }),
	),
	parameters: Schema.Array(OpenApiParameter).check(Schema.isMaxLength(MAX_OPENAPI_PARAMETERS)),
	body: Schema.optionalKey(
		Schema.Struct({
			content_type: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
			required: Schema.Boolean,
		}),
	),
	input_schema: Schema.JsonObject,
	output_schema: Schema.optionalKey(Schema.JsonObject),
	effect: Schema.optionalKey(OpenApiEffect),
}).annotate({
	description:
		"One operation of the API, read from its document when the agent version was created. The agent calls it as mcp__<name>__<operation>.",
})
export type OpenApiOperation = typeof OpenApiOperation.Type

export const OpenApiPathItemSource = Schema.Struct({
	path: OpenApiOperation.fields.path,
	openapi: Schema.String.check(
		Schema.isPattern(/^3\.[01]\.\d+$/u, { expected: "an OpenAPI 3.0 or 3.1 version" }),
	),
})
export type OpenApiPathItemSource = typeof OpenApiPathItemSource.Type

export const OpenApiSelection = Schema.Struct({
	path_item: Schema.optionalKey(OpenApiPathItemSource).annotate({
		description: "The root path and OpenAPI version when the source is a standalone Path Item.",
	}),
	omit_query_parameters: Schema.optionalKey(
		Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))).check(
			Schema.isMaxLength(64),
		),
	).annotate({
		description: "Optional query parameters to omit from the selected request schema.",
	}),
	response_schemas: Schema.optionalKey(Schema.Boolean).annotate({
		description:
			"Set to false to omit response schema annotations while keeping request validation.",
	}),
	operations: Schema.optionalKey(
		Schema.Array(OpenApiOperationName).check(Schema.isMaxLength(MAX_OPENAPI_OPERATIONS)),
	),
	tags: Schema.optionalKey(
		Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))).check(
			Schema.isMaxLength(64),
		),
	),
}).annotate({
	description:
		"Keeps only the operations with one of these names (operationId, or method and path when it has none) or tags.",
})
export type OpenApiSelection = typeof OpenApiSelection.Type

export const OpenApiDocumentSha256 = Schema.String.check(
	Schema.isPattern(/^[0-9a-f]{64}$/u, { expected: "64 lowercase hexadecimal characters" }),
)

const OpenApiSourceFields = {
	include: Schema.optionalKey(OpenApiSelection),
	base_url: Schema.optionalKey(StoredBaseUrl),
}

export const OpenApiSource = Schema.Union([
	Schema.Struct({ document_url: StoredBaseUrl, ...OpenApiSourceFields }),
	Schema.Struct({ document_sha256: OpenApiDocumentSha256, ...OpenApiSourceFields }),
]).annotate({
	description:
		"What the operations were read from: the document_url, or the SHA-256 of the inline document's canonical JSON (keys sorted), with the include and base_url the request gave.",
})
export type OpenApiSource = typeof OpenApiSource.Type

export const MAX_OPENAPI_SIGN_IN_CREDENTIALS = 32

export const OpenApiSignInCredential = Schema.Struct({
	id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
		description: "The security scheme's name in the document, as a credential ID",
	}),
	label: Schema.String.check(Schema.isMaxLength(128)),
	credential: Schema.optionalKey(
		Schema.Struct({
			type: Schema.Literal("static_secret"),
			scope: Schema.Struct({ match: Schema.Literal("prefix"), targets: CredentialTargets }),
			send: CredentialSend,
		}).annotate({
			description:
				"The auth of the vault credential to create for this sign-in: add token and send it as written. For HTTP Basic the username is empty; set it to the account's user name.",
		}),
	),
	supported: Schema.Boolean.annotate({
		description:
			"Whether a vault credential can send this sign-in. When true, credential is present.",
	}),
	reason: Schema.optionalKey(
		Schema.String.check(Schema.isMaxLength(256)).annotate({
			description: "What the document asks for that a vault credential cannot send",
		}),
	),
})

export const OpenApiSignIn = Schema.Struct({
	base_url: StoredBaseUrl.annotate({
		description: "The address a saved credential is scoped to: the toolset's base_url.",
	}),
	credentials: Schema.Array(OpenApiSignInCredential).check(
		Schema.isMaxLength(MAX_OPENAPI_SIGN_IN_CREDENTIALS),
	),
}).annotate({
	description:
		"The sign-in the document's security schemes describe, read when the agent version was created. Each supported entry carries the static_secret credential to create for it.",
})
export type OpenApiSignIn = typeof OpenApiSignIn.Type

export const OpenApiToolset = Schema.Struct({
	type: Schema.Literal("openapi_toolset"),
	name: McpServerName,
	base_url: StoredBaseUrl,
	source: Schema.optionalKey(OpenApiSource),
	sign_in: Schema.optionalKey(OpenApiSignIn),
	send_caller_token: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Send each tool call with an X-Checkfu-Caller header: a signed token, valid for two minutes, naming the workspace, agent, session and tool call, with the API's base_url as its audience. Verify it with the keys at /.well-known/jwks.json. Defaults to false.",
		}),
	),

	operations: Schema.Array(OpenApiOperation).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_OPENAPI_OPERATIONS),
		Schema.makeFilter(
			(operations) =>
				new Set(operations.map((operation) => operation.name)).size === operations.length ||
				"Operations must have distinct names.",
		),
	),
	default_config: McpToolset.fields.default_config.annotate({
		description:
			"Defaults for this API’s operations. Named configs can override enabled and permission_policy independently. Operations are enabled by default. With no permission_policy, an operation whose effect is read runs without asking and every other operation requires confirmation.",
	}),
	configs: McpToolset.fields.configs,
})
export type OpenApiToolset = typeof OpenApiToolset.Type

export const BUILTIN_TOOL_NAMES = [
	"read",
	"ls",
	"find",
	"grep",
	"write",
	"edit",
	"delete",
	"bash",
	"process_start",
	"process_read",
	"process_write",
	"process_stop",
	"process_list",
	"process_watch",
	"copy_file",
	"save_artifact",
	"workspace_history",
	"workspace_diff",
	"workspace_restore",
	"send_channel_message",
	"codemode",
	"web_fetch",
	"web_extract",
	"web_search",
	"web_screenshot",
	"history_search",
	"history_read",
	"search_history",
	"read_history",
	"ask_user",
] as const
export const BuiltinToolName = Schema.Literals(BUILTIN_TOOL_NAMES)
export type BuiltinToolName = typeof BuiltinToolName.Type
export const BUILTIN_TOOL_SERVER = "builtin"
/** The tools an Agent with subagents gets besides the built-in ones. */
export const SUBAGENT_TOOL_NAMES = [
	"subagent_start",
	"subagent_read",
	"subagent_message",
	"subagent_wait",
	"subagent_diff",
	"subagent_merge",
	"subagent_stop",
	"subagent_list",
] as const

export const AgentToolset = Schema.Struct({
	type: Schema.Literal("agent_toolset"),
	prewarm: Schema.optionalKey(Schema.Literals(["never", "on_tool_call", "at_turn_start"])).annotate(
		{
			description:
				"Start a cloud machine when a command begins streaming (on_tool_call, the default), at turn start if the previous turn ran a command (at_turn_start), or only on demand (never). Setup still waits for use.",
		},
	),
	default_config: Schema.optionalKey(PermissionConfig).annotate({
		description:
			"Defaults for the built-in workspace tools. Named configs can override enabled and permission_policy independently. Built-in tools are enabled and run without confirmation by default, except send_channel_message, which asks unless a policy allows it, and web_fetch, web_extract, web_screenshot, web_search, history_search, history_read and ask_user, which this default never turns on.",
	}),
	configs: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				name: BuiltinToolName,
				...PermissionConfig.fields,
				take_replies: Schema.optionalKey(
					Schema.Boolean.annotate({
						description:
							"Only on send_channel_message: set true to let the agent pass take_replies, which starts a new Slack thread and brings what people write there to the session that sent it. Whoever may write to the channel can then direct that session with everything it holds. Defaults to false.",
					}),
				),
			}).check(
				Schema.makeFilter(
					({ name, take_replies }) =>
						take_replies === undefined ||
						name === "send_channel_message" ||
						`take_replies is a setting of send_channel_message, not ${name}.`,
				),
			),
		)
			.check(Schema.isMaxLength(BUILTIN_TOOL_NAMES.length))
			.annotate({
				description:
					"Per-tool overrides. web_fetch, web_extract, web_screenshot and web_search are off unless a config names them with enabled: true. web_fetch, web_extract and web_screenshot reach only the environment's allowed_hosts under limited networking; web_search needs unrestricted networking.",
			}),
	),
})
export type AgentToolset = typeof AgentToolset.Type

export const BROWSER_TOOL_NAMES = ["browser", "request_browser_handoff"] as const
export const BrowserToolName = Schema.Literals(BROWSER_TOOL_NAMES)
export type BrowserToolName = typeof BrowserToolName.Type

export const BrowserToolset = Schema.Struct({
	type: Schema.Literal("browser_toolset"),
	default_config: Schema.optionalKey(PermissionConfig).annotate({
		description:
			"Defaults for the browser tools. Named configs can override enabled and permission_policy independently. The browser tool is enabled and runs without confirmation by default. request_browser_handoff always waits for the person, whatever its permission_policy.",
	}),
	configs: Schema.optionalKey(
		Schema.Array(Schema.Struct({ name: BrowserToolName, ...PermissionConfig.fields })).check(
			Schema.isMaxLength(BROWSER_TOOL_NAMES.length),
		),
	),
})
export type BrowserToolset = typeof BrowserToolset.Type

export const AgentTool = Schema.Union([
	McpToolset,
	CustomTool,
	OpenApiToolset,
	AgentToolset,
	BrowserToolset,
])
export type AgentTool = typeof AgentTool.Type

export const AgentTools = Schema.Array(AgentTool).check(
	Schema.isMaxLength(MAX_MCP_SERVERS + MAX_CUSTOM_TOOLS + MAX_OPENAPI_TOOLSETS + 2),
)

export const MAX_METADATA_PAIRS = 16
export const MAX_METADATA_KEY_LENGTH = 64
export const MAX_METADATA_VALUE_LENGTH = 512

const isMetadataKey = Schema.is(
	Schema.String.check(Schema.isMinCodePoints(1), Schema.isMaxCodePoints(MAX_METADATA_KEY_LENGTH)),
)
const MetadataKeys = Schema.makeFilter(
	(metadata: Readonly<Record<string, string | null>>) => Object.keys(metadata).every(isMetadataKey),
	{
		expected: "metadata keys between 1 and 64 characters",
		toJsonSchema: () => ({ propertyNames: { minLength: 1, maxLength: MAX_METADATA_KEY_LENGTH } }),
	},
)
const MetadataValue = Schema.String.check(Schema.isMaxCodePoints(MAX_METADATA_VALUE_LENGTH))

const MetadataPairs = Schema.Record(Schema.String, MetadataValue).check(MetadataKeys)

export const ResourceMetadata = MetadataPairs.check(Schema.isMaxProperties(MAX_METADATA_PAIRS))
export type ResourceMetadata = typeof ResourceMetadata.Type

const FilterableMetadataKeys = Schema.makeFilter(
	(metadata: Readonly<Record<string, string | null>>) => {
		const unfindable = Object.entries(metadata).find(
			([key, value]) => value !== null && key.includes("="),
		)?.[0]
		return (
			unfindable === undefined ||
			`Metadata key ${JSON.stringify(unfindable)} contains "=", so a ?metadata=key=value filter could never find it. Choose a key without "=".`
		)
	},
	{ toJsonSchema: () => [{}, true] },
)

/** A session's metadata as it is read: a fork and a replay keep the source's pairs and name the source in keys of their own. */
export const SessionMetadata = MetadataPairs.annotate({
	description:
		"The session's metadata. A fork or replay also holds keys that name its source, beside the 16 pairs a request may set.",
})

/** Metadata as a request sets it: a key may not hold "=", where the list filter splits a pair. */
export const ResourceMetadataInput = ResourceMetadata.check(FilterableMetadataKeys)

/** Metadata changes as a request sends them: a key holding "=" may only be removed, with null. */
export const ResourceMetadataPatch = Schema.Record(
	Schema.String,
	Schema.NullOr(MetadataValue),
).check(MetadataKeys, FilterableMetadataKeys, Schema.isMaxProperties(2 * MAX_METADATA_PAIRS))

export const SkillMountParams = Schema.Struct({
	type: Schema.Literal("skill"),
	artifact_id: ResourceId.annotate({
		description:
			"Artifact that holds the skill: a SKILL.md at its root, and the files it refers to",
	}),
	version: Schema.optionalKey(
		PositiveInt.annotate({ description: "Version to use (default: the current version)" }),
	),
})

export const MAX_SESSION_SKILLS = 16
export const MAX_AGENT_SKILLS = 16

export const AgentSkills = Schema.Array(SkillMountParams).check(
	Schema.makeFilter(
		(skills) =>
			new Set(skills.map((skill) => skill.artifact_id)).size === skills.length ||
			"Each skill artifact can be listed once.",
	),
	Schema.isMaxLength(MAX_AGENT_SKILLS),
)
export type AgentSkills = typeof AgentSkills.Type

export const MAX_MEMORY_INSTRUCTIONS_LENGTH = 4096

export const MemoryAccess = Schema.Literals(["read_write", "read_only"])
export type MemoryAccess = typeof MemoryAccess.Type

export const MemoryInstructions = Schema.String.check(
	Schema.isMaxLength(MAX_MEMORY_INSTRUCTIONS_LENGTH),
)

export const MAX_AGENT_MEMORY_STORES = 8

export const AgentMemoryStore = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("memory_store"),
		memory_store_id: ResourceId.annotate({ description: "Memory store to mount" }),
		access: Schema.optionalKey(
			MemoryAccess.annotate({
				description: "read_write (default) saves the session's changes; read_only does not",
			}),
		),
		instructions: Schema.optionalKey(
			Schema.NullOr(MemoryInstructions).annotate({
				description: "How the agent should use the store. Shown to the agent.",
			}),
		),
	}).annotate({ title: "AgentMemoryStoreMount" }),
	Schema.Struct({
		type: Schema.Literal("default"),
		access: Schema.optionalKey(
			MemoryAccess.annotate({
				description: "read_write (default) saves the session's changes; read_only does not",
			}),
		),
	}).annotate({
		title: "AgentDefaultMemoryStore",
		description:
			"The agent's own store, made the first time a session needs it. The agent is told to keep its notes in notes.md at the store's root.",
	}),
])
export type AgentMemoryStore = typeof AgentMemoryStore.Type

export const AgentMemoryStores = Schema.Array(AgentMemoryStore).check(
	Schema.makeFilter((stores) => {
		const ids = stores.flatMap((store) =>
			store.type === "memory_store" ? [store.memory_store_id] : ["default"],
		)
		return new Set(ids).size === ids.length || "Each memory store can be listed once."
	}),
	Schema.isMaxLength(MAX_AGENT_MEMORY_STORES),
)
export type AgentMemoryStores = typeof AgentMemoryStores.Type

export const MAX_CONCURRENT_SUBAGENTS = 8
export const MAX_SUBAGENT_AGENTS = 8

const ConcurrentSubagents = Schema.Int.check(
	Schema.isBetween({ minimum: 1, maximum: MAX_CONCURRENT_SUBAGENTS }),
)

export const AgentSubagents = Schema.Struct({
	max_concurrent: ConcurrentSubagents.annotate({
		description: "How many subagents may run at once",
	}),
	agents: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				agent_id: ResourceId.check(SinglePathSegmentCheck),
				version: Schema.optionalKey(
					PositiveInt.annotate({ description: "Version to use (default: the current version)" }),
				),
			}),
		).check(
			Schema.isMaxLength(MAX_SUBAGENT_AGENTS),
			Schema.makeFilter(
				(agents) =>
					new Set(agents.map((agent) => agent.agent_id)).size === agents.length ||
					"Each agent can be listed once.",
			),
		),
	),
})
export type AgentSubagents = typeof AgentSubagents.Type

const DEFAULT_CONCURRENT_SUBAGENTS = 4

/** An agent's subagents as a request sends them: a limit left out is the default. */
export const RequestedAgentSubagents = Schema.Struct({
	...AgentSubagents.fields,
	max_concurrent: ConcurrentSubagents.annotate({
		description: `How many subagents may run at once (default: ${DEFAULT_CONCURRENT_SUBAGENTS})`,
	}).pipe(Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_CONCURRENT_SUBAGENTS))),
})

export const MIN_REQUIRES_ACTION_TIMEOUT_SECONDS = 60
export const MAX_REQUIRES_ACTION_TIMEOUT_SECONDS = 2_592_000

export const RequiresActionTimeoutSeconds = Schema.Int.check(
	Schema.isBetween({
		minimum: MIN_REQUIRES_ACTION_TIMEOUT_SECONDS,
		maximum: MAX_REQUIRES_ACTION_TIMEOUT_SECONDS,
	}),
)

export const MIN_AGENT_TURN_TIMEOUT_SECONDS = 30
export const MAX_AGENT_TURN_TIMEOUT_SECONDS = 43_200

export const AgentTurnTimeoutSeconds = Schema.Int.check(
	Schema.isBetween({
		minimum: MIN_AGENT_TURN_TIMEOUT_SECONDS,
		maximum: MAX_AGENT_TURN_TIMEOUT_SECONDS,
	}),
).annotate({
	description: `How long each turn of the agent's sessions may run, in seconds (${MIN_AGENT_TURN_TIMEOUT_SECONDS} to ${MAX_AGENT_TURN_TIMEOUT_SECONDS}). Without it a turn takes the deployment's limit, an hour. Pinned into each agent version.`,
})

export const MIN_AGENT_STREAM_IDLE_TIMEOUT_SECONDS = 5
export const MAX_AGENT_STREAM_IDLE_TIMEOUT_SECONDS = 600

export const AgentStreamIdleTimeoutSeconds = Schema.Int.check(
	Schema.isBetween({
		minimum: MIN_AGENT_STREAM_IDLE_TIMEOUT_SECONDS,
		maximum: MAX_AGENT_STREAM_IDLE_TIMEOUT_SECONDS,
	}),
).annotate({
	description: `A model request that sends nothing for this many seconds (${MIN_AGENT_STREAM_IDLE_TIMEOUT_SECONDS} to ${MAX_AGENT_STREAM_IDLE_TIMEOUT_SECONDS}) is ended. If its answer had not started, the turn moves to the next model in model.fallbacks, or asks the same model once more when none is left. The turn fails with model_stream_idle when the last request stays silent too, when the answer had already started, or at once under a spend cap. ${MAX_AGENT_STREAM_IDLE_TIMEOUT_SECONDS} when left out. Pinned into each agent version.`,
})

export const MIN_AGENT_IDENTICAL_TOOL_CALLS = 2
export const MAX_AGENT_IDENTICAL_TOOL_CALLS = 100

export const AgentMaxIdenticalToolCalls = Schema.Int.check(
	Schema.isBetween({
		minimum: MIN_AGENT_IDENTICAL_TOOL_CALLS,
		maximum: MAX_AGENT_IDENTICAL_TOOL_CALLS,
	}),
).annotate({
	description: `A turn ends with stop reason refusal once the model makes the same tool call, with the same arguments and the same result, this many times in a row (${MIN_AGENT_IDENTICAL_TOOL_CALLS} to ${MAX_AGENT_IDENTICAL_TOOL_CALLS}). Off when left out. Pinned into each agent version.`,
})

/** More than this would record more than one Worker invocation may write. */
export const MAX_AGENT_TOOL_CALLS_PER_TURN = 1000

export const AgentMaxToolCallsPerTurn = Schema.Int.check(
	Schema.isBetween({ minimum: 1, maximum: MAX_AGENT_TOOL_CALLS_PER_TURN }),
).annotate({
	description: `How many tool calls one turn may make (1 to ${MAX_AGENT_TOOL_CALLS_PER_TURN}). A turn that reaches it ends idle with stop reason tool_limit, and the next message continues the work. ${MAX_TOOL_CALLS_PER_TURN} when left out. Pinned into each agent version.`,
})

export const MAX_GIT_IDENTITY_NAME_LENGTH = 128
export const MAX_GIT_IDENTITY_EMAIL_LENGTH = 254

/** The author and committer an agent's sessions commit as. */
export const AgentGitIdentity = Schema.Struct({
	name: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_GIT_IDENTITY_NAME_LENGTH),
		Schema.isPattern(/^[^<>\n\r\0]+$/u, { expected: "a name without < > or line breaks" }),
	).annotate({ description: "The commit author and committer name" }),
	email: Schema.String.check(
		Schema.isMaxLength(MAX_GIT_IDENTITY_EMAIL_LENGTH),
		Schema.isPattern(/^[^\s<>@]+@[^\s<>@]+$/u, {
			expected: "an email address such as bot@example.com",
		}),
	).annotate({ description: "The commit author and committer email" }),
}).annotate({
	identifier: "AgentGitIdentity",
	description:
		"The git identity the agent's sessions commit as. Without one they commit as Checkfu <agent@checkfu.com>.",
})
export type AgentGitIdentity = typeof AgentGitIdentity.Type
export const AgentDefaultModelSpendLimit = MicroUsd.annotate({
	description:
		"The model spend limit in millionths of a US dollar that each new session of this agent starts with, unless the session is created with its own model_spend_limit_micro_usd. Pinned into each agent version; a session keeps the limit it started with.",
})
export const MAX_HANDOFF_TOOLS = 32

export const HandoffTools = Schema.Array(
	Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
).check(Schema.isMaxLength(MAX_HANDOFF_TOOLS))

export const AgentSnapshot = Schema.Struct({
	id: AgentId,
	type: Schema.Literal("agent"),
	version: PositiveInt,
	current_version_id: AgentVersionId,
	name: AgentName,
	replies_only: Schema.optionalKey(Schema.Boolean),
	model: AgentModelWithCredential,
	system: Schema.NullOr(AgentSystem),
	description: Schema.NullOr(AgentDescription),
	mcp_servers: McpServers,
	tools: AgentTools,
	skills: AgentSkills,
	subagents: Schema.NullOr(AgentSubagents),
	requires_action_timeout_seconds: Schema.optionalKey(RequiresActionTimeoutSeconds),
	git_identity: Schema.optionalKey(AgentGitIdentity),
	default_model_spend_limit_micro_usd: Schema.optionalKey(AgentDefaultModelSpendLimit),
	memory_stores: Schema.optionalKey(AgentMemoryStores),
	turn_timeout_seconds: Schema.optionalKey(AgentTurnTimeoutSeconds),
	stream_idle_timeout_seconds: Schema.optionalKey(AgentStreamIdleTimeoutSeconds),
	max_identical_tool_calls: Schema.optionalKey(AgentMaxIdenticalToolCalls),
	max_tool_calls_per_turn: Schema.optionalKey(AgentMaxToolCallsPerTurn),
	handoff_tools: Schema.optionalKey(HandoffTools),
	metadata: ResourceMetadata,
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
	archived_at: Schema.NullOr(Schema.DateTimeUtc),
})
export type AgentSnapshot = typeof AgentSnapshot.Type

export const EnvironmentName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxCodePoints(MAX_ENVIRONMENT_NAME_LENGTH),
)
export const EnvironmentDescription = Schema.String.check(
	Schema.isMaxCodePoints(MAX_ENVIRONMENT_DESCRIPTION_LENGTH),
)

const ALLOWED_HOSTS_DESCRIPTION =
	"Hosts the machine may reach. Each is matched exactly, ignoring case: a host name or IP address, with its port when it is not the default, and no scheme, path or wildcard."

const environmentNetworking = <Host extends Schema.Top, Switch extends Schema.Top>(
	host: Host,
	networkSwitch: Switch,
) =>
	Schema.Union([
		Schema.Struct({
			type: Schema.Literal("unrestricted"),
		}),
		Schema.Struct({
			type: Schema.Literal("limited"),
			allow_mcp_servers: networkSwitch,
			allow_package_managers: networkSwitch,
			allowed_hosts: Schema.Array(host).annotate({ description: ALLOWED_HOSTS_DESCRIPTION }),
		}),
	])

export const EnvironmentNetworking = environmentNetworking(NonEmptyString, Schema.Boolean)
export type EnvironmentNetworking = typeof EnvironmentNetworking.Type

const AllowedHostInput = Schema.String.check(
	Schema.isMinLength(1),
	Schema.makeFilter(
		(input: string) =>
			credentialHost(input) !== undefined ||
			`${JSON.stringify(input)} is not a host: write a host name or IP address, optionally with a port, such as api.github.com, without a scheme, path or wildcard`,
		{ toJsonSchema: () => [{}, true] },
	),
).pipe(
	Schema.decodeTo(Schema.String, {
		decode: SchemaGetter.transform((input) => credentialHost(input) ?? input),
		encode: SchemaGetter.passthrough(),
	}),
)

/**
 * Networking as a request sends it: each allowed host is checked and lowercased, and a switch
 * left out is off.
 */
export const EnvironmentNetworkingInput = environmentNetworking(
	AllowedHostInput,
	Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
)

export const MAX_SETUP_PACKAGES = 64
export const MAX_SETUP_SCRIPT_LENGTH = 16_384

const ARCHIVE_NAME =
	/\.(?:tgz|tar|tar\.gz|tar\.bz2|tbz|tbz2|tar\.xz|txz|zip|whl|egg)(?:@|\[|==|$)/iu

const notAnArchive = Schema.makeFilter(
	(name: string) =>
		!ARCHIVE_NAME.test(name) ||
		`${name} names an archive file, which the package manager would install from the machine's disk; name a package from the registry instead`,
)

const setupPackages = (pattern: RegExp, expected: string, maxLength: number, archives = false) =>
	Schema.Array(
		archives
			? Schema.String.check(
					Schema.isMaxLength(maxLength),
					Schema.isPattern(pattern, { expected }),
					notAnArchive,
				)
			: Schema.String.check(Schema.isMaxLength(maxLength), Schema.isPattern(pattern, { expected })),
	)
		.annotate({ message: "Expected a list of package names" })
		.check(Schema.isMaxLength(MAX_SETUP_PACKAGES))

export const AptPackage = /^[a-z0-9][a-z0-9+.-]*[a-z0-9+](?:=[0-9][A-Za-z0-9.+~:-]*)?$/u
export const CargoPackage =
	/^[A-Za-z0-9][A-Za-z0-9_-]*(?:@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?$/u
export const GoPackage =
	/^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:\/[A-Za-z0-9._~-]+)+@v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u
export const NpmPackage =
	/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(?:@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?$/u
export const PipPackage =
	/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?(?:\[[A-Za-z0-9._,-]+\])?(?:==[0-9A-Za-z.+!_-]+)?$/u

export const EnvironmentPackages = Schema.Struct({
	apt: Schema.optionalKey(
		setupPackages(
			AptPackage,
			"a Debian package name, optionally with an exact =version, such as ripgrep or ripgrep=14.1.1-1",
			200,
		).annotate({
			description: "Debian packages installed with apt-get, each optionally pinned as name=version",
		}),
	),
	npm: Schema.optionalKey(
		setupPackages(
			NpmPackage,
			"an npm registry package name, optionally with an exact @version, such as @scope/cli@1.2.3",
			214,
			true,
		).annotate({ description: "npm packages installed under /home/agent/.local" }),
	),
	pip: Schema.optionalKey(
		setupPackages(
			PipPackage,
			"a PyPI package name, optionally with an exact ==version, such as httpie==3.2.4",
			100,
			true,
		).annotate({ description: "Python packages installed with pip for the agent" }),
	),
	cargo: Schema.optionalKey(
		setupPackages(
			CargoPackage,
			"a crates.io crate name, optionally with an exact @version, such as ripgrep@14.1.1",
			100,
		).annotate({
			description:
				"Rust crates installed with cargo install into /home/agent/.local/bin. Debian's cargo is installed first when the machine lacks it.",
		}),
	),
	go: Schema.optionalKey(
		setupPackages(
			GoPackage,
			"a Go package path with an exact @version, such as golang.org/x/tools/gopls@v0.16.2",
			300,
		).annotate({
			description:
				"Go packages installed with go install into /home/agent/.local/bin. Debian's Go is installed first when the machine lacks it.",
		}),
	),
}).annotate({
	description:
		"Packages installed each time the session's machine starts, before the agent's first command and before the setup script: apt as root, then npm, pip, cargo and go as the agent.",
	message: 'Expected an object with a list for each package manager, such as {"apt": ["ripgrep"]}',
})
export type EnvironmentPackages = typeof EnvironmentPackages.Type

export const MAX_ENVIRONMENT_VARIABLES = 100
export const MAX_ENVIRONMENT_VARIABLE_NAME_LENGTH = 128
export const MAX_ENVIRONMENT_VARIABLE_VALUE_LENGTH = 4096
export const ENVIRONMENT_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u
export const RESERVED_ENVIRONMENT_VARIABLE_PREFIX = "CHECKFU_"

export const EnvironmentVariables = Schema.Record(
	Schema.String.check(
		Schema.isMaxLength(MAX_ENVIRONMENT_VARIABLE_NAME_LENGTH),
		Schema.isPattern(ENVIRONMENT_VARIABLE_NAME, {
			expected: "a variable name of letters, digits and underscores, not starting with a digit",
		}),
		Schema.makeFilter(
			(name: string) =>
				!name.toUpperCase().startsWith(RESERVED_ENVIRONMENT_VARIABLE_PREFIX) ||
				`${name} starts with ${RESERVED_ENVIRONMENT_VARIABLE_PREFIX}, which Checkfu keeps for itself`,
		),
	),
	Schema.String.annotate({
		message: 'Expected text, in quotes when it is a number, such as "8080"',
	}).check(
		Schema.isMaxLength(MAX_ENVIRONMENT_VARIABLE_VALUE_LENGTH),
		Schema.makeFilter(
			(value: string) => !value.includes("\0") || "A variable's value cannot hold a NUL character",
		),
	),
)
	.annotate({ message: 'Expected an object of names and values, such as {"PORT": "8080"}' })
	.check(Schema.isMaxProperties(MAX_ENVIRONMENT_VARIABLES))
	.annotate({
		description:
			"Variables set for the setup and for every command of the session's machine. They are returned when the environment is read, so keep secrets in a vault's environment_variable credential instead. A variable a credential or repository sets wins over one of the same name here.",
	})
export type EnvironmentVariables = typeof EnvironmentVariables.Type

export const MAX_SETUP_STEPS = 50
export const MAX_SETUP_STEP_CWD_LENGTH = 1024

export const EnvironmentSetupStep = Schema.Struct({
	command: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_SETUP_SCRIPT_LENGTH),
	).annotate({ description: "A bash command or script for this step" }),
	cwd: Schema.optionalKey(
		Schema.String.check(
			Schema.isMaxLength(MAX_SETUP_STEP_CWD_LENGTH),
			Schema.isPattern(/^\/[^\0\n\r]*$/u, { expected: "an absolute path, such as /workspace/app" }),
		).annotate({
			description: "The directory the step runs in, which must exist by then. Defaults to /.",
		}),
	),
	env: Schema.optionalKey(
		EnvironmentVariables.annotate({
			description: "Variables for this step only, over the environment's own env",
		}),
	),
}).annotate({ description: "One setup step, run as the agent with bash" })
export type EnvironmentSetupStep = typeof EnvironmentSetupStep.Type

export const EnvironmentSetup = Schema.Struct({
	script: Schema.optionalKey(
		Schema.String.check(
			Schema.isMinLength(1),
			Schema.isMaxLength(MAX_SETUP_SCRIPT_LENGTH),
		).annotate({
			description: "A bash script run after the packages are installed",
		}),
	),
	steps: Schema.optionalKey(
		Schema.Array(EnvironmentSetupStep)
			.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_SETUP_STEPS))
			.annotate({
				description:
					"Steps run in order after the packages are installed, each in its own directory with its own variables; the first that fails stops the setup. Give steps or script, not both.",
			}),
	),
})
	.check(
		Schema.makeFilter(
			(setup: { readonly script?: string; readonly steps?: ReadonlyArray<unknown> }) =>
				setup.script === undefined ||
				setup.steps === undefined ||
				"Give setup.steps or setup.script, not both: a script is one step.",
		),
	)
	.annotate({
		description:
			"Imperative setup for the session's machine. The script or steps run as the agent after the environment's packages are installed, each time the machine starts, including after it wakes from sleep, before the agent's first command, under the environment's networking rules.",
	})
export type EnvironmentSetup = typeof EnvironmentSetup.Type

export const EnvironmentType = Schema.Literals(["cloud", "self_hosted"]).annotate({
	description:
		"Where the session's machine runs: cloud on Checkfu, or self_hosted on a runner you operate. Fixed when the environment is created.",
})
export type EnvironmentType = typeof EnvironmentType.Type

const BROWSER_URL_REFUSAL =
	"Use a public wss browser endpoint without credentials, query or fragment."

export const EnvironmentBrowser = Schema.Union([
	Schema.Struct({ type: Schema.Literal("cloud") }),
	Schema.Struct({
		type: Schema.Literal("cdp"),
		url: Schema.String.check(
			Schema.isMaxLength(2048),
			Schema.makeFilter((url) => {
				const target = URL.canParse(url) ? new URL(url) : undefined
				return (
					(target !== undefined &&
						target.protocol === "wss:" &&
						!target.username &&
						!target.password &&
						!/[?#]/u.test(url)) ||
					BROWSER_URL_REFUSAL
				)
			}),
		),
	}),
]).annotate({
	description:
		"Attach a cloud browser or a dedicated CDP endpoint on an unrestricted self_hosted environment. The agent needs a browser_toolset. Only cloud supports handoff.",
})
export type EnvironmentBrowser = typeof EnvironmentBrowser.Type

const EnvironmentBrowserInput = EnvironmentBrowser.check(
	Schema.makeFilter((browser: EnvironmentBrowser) =>
		browser.type !== "cdp" || hasPublicHost(browser.url)
			? undefined
			: { path: ["url"], issue: BROWSER_URL_REFUSAL },
	),
)

export const EnvironmentInstanceType = Schema.Literals([
	"standard-1",
	"standard-2",
	"standard-3",
	"standard-4",
]).annotate({
	description:
		"Size of the session's machine: standard-1 is 1/2 vCPU, 4 GiB of memory and 8 GB of disk; standard-2 is 1 vCPU, 6 GiB and 12 GB; standard-3 is 2 vCPU, 8 GiB and 16 GB; standard-4 is 4 vCPU, 12 GiB and 20 GB.",
})
export type EnvironmentInstanceType = typeof EnvironmentInstanceType.Type

export const MIN_MACHINE_IDLE_TIMEOUT_SECONDS = 60
export const MAX_MACHINE_IDLE_TIMEOUT_SECONDS = 3600
export const DEFAULT_MACHINE_MAX_AWAKE_SECONDS = 21_600
export const MAX_MACHINE_MAX_AWAKE_SECONDS = 86_400

export const EnvironmentMachine = Schema.Struct({
	instance_type: Schema.optionalKey(EnvironmentInstanceType),
	idle_timeout_seconds: Schema.optionalKey(
		Schema.Int.check(
			Schema.isBetween({
				minimum: MIN_MACHINE_IDLE_TIMEOUT_SECONDS,
				maximum: MAX_MACHINE_IDLE_TIMEOUT_SECONDS,
			}),
		).annotate({
			description:
				"How long the machine stays up after its last command before its workspace is saved and it sleeps. Defaults to the deployment's setting.",
		}),
	),
	max_awake_seconds: Schema.optionalKey(
		Schema.Int.check(
			Schema.isBetween({
				minimum: MIN_MACHINE_IDLE_TIMEOUT_SECONDS,
				maximum: MAX_MACHINE_MAX_AWAKE_SECONDS,
			}),
		).annotate({
			description: `How long background processes alone may keep the machine awake after its last command. Its workspace is then saved and it sleeps, which ends them. Defaults to ${DEFAULT_MACHINE_MAX_AWAKE_SECONDS} seconds.`,
		}),
	),
}).annotate({
	description:
		"The session's machine, for a cloud environment. Defaults to standard-1. A change applies when a session's machine next starts.",
})
export type EnvironmentMachine = typeof EnvironmentMachine.Type

export const MAX_ENVIRONMENT_FILES = 100
export const MAX_ENVIRONMENT_FILE_BYTES = 262_144
export const MAX_ENVIRONMENT_FILES_BYTES = 1_048_576

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength

export const EnvironmentFile = Schema.Struct({
	path: Schema.String.check(
		Schema.isMaxLength(MAX_SETUP_STEP_CWD_LENGTH),
		Schema.isPattern(/^\/[^\0\n\r]*[^/\0\n\r]$/u, {
			expected: "an absolute file path, such as /etc/app/config.toml",
		}),
	),
	content: Schema.String.check(
		Schema.makeFilter(
			(content: string) =>
				utf8Bytes(content) <= MAX_ENVIRONMENT_FILE_BYTES ||
				`A file holds at most ${MAX_ENVIRONMENT_FILE_BYTES} bytes of UTF-8 text`,
		),
	).annotate({ description: "The file's text" }),
	executable: Schema.optionalKey(
		Schema.Boolean.annotate({ description: "Make the file executable. Defaults to false." }),
	),
}).annotate({ description: "A text file written as the agent before the setup runs" })
export type EnvironmentFile = typeof EnvironmentFile.Type

export const EnvironmentFiles = Schema.Array(EnvironmentFile)
	.check(
		Schema.isMaxLength(MAX_ENVIRONMENT_FILES),
		Schema.makeFilter(
			(files: ReadonlyArray<EnvironmentFile>) =>
				new Set(files.map((file) => file.path)).size === files.length ||
				"Each file has its own path",
		),
		Schema.makeFilter(
			(files: ReadonlyArray<EnvironmentFile>) =>
				files.reduce((total, file) => total + utf8Bytes(file.content), 0) <=
					MAX_ENVIRONMENT_FILES_BYTES ||
				`The files hold at most ${MAX_ENVIRONMENT_FILES_BYTES} bytes together`,
		),
	)
	.annotate({
		description:
			"Text files written as the agent, after the packages are installed and before the setup script or steps, each time the setup runs. They are returned when the environment is read, so keep secrets out of them.",
	})
export type EnvironmentFiles = typeof EnvironmentFiles.Type

const ServiceName = Schema.String.check(
	Schema.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u, {
		expected:
			"a service name starting with a letter, up to 64 letters, digits, underscores or hyphens",
	}),
)
const ReadyProbe = {
	command: Schema.optionalKey(EnvironmentSetupStep.fields.command),
	tcp_port: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(65_535))),
}
const ReadyTimeout = PositiveInt.check(Schema.isLessThanOrEqualTo(60))
const oneProbe = Schema.makeFilter(
	(probe: { readonly command?: string; readonly tcp_port?: number }) =>
		(probe.command === undefined) !== (probe.tcp_port === undefined) ||
		"Choose one readiness command or TCP port",
)
const ServiceRestart = Schema.Literals(["never", "on_failure", "always"])
export const DEFAULT_SERVICE_READY_TIMEOUT_SECONDS = 30
export const DEFAULT_SERVICE_RESTART = "on_failure"

export const EnvironmentService = Schema.Struct({
	...EnvironmentSetupStep.fields,
	name: ServiceName,
	ready: Schema.Struct({ ...ReadyProbe, timeout_seconds: ReadyTimeout }).check(oneProbe),
	restart: ServiceRestart,
})
export type EnvironmentService = typeof EnvironmentService.Type

export const EnvironmentServiceInput = Schema.Struct({
	...EnvironmentSetupStep.fields,
	name: ServiceName,
	ready: Schema.Struct({
		...ReadyProbe,
		timeout_seconds: Schema.optionalKey(
			ReadyTimeout.annotate({
				description: `Seconds the first command waits for the service, up to 60. Defaults to ${DEFAULT_SERVICE_READY_TIMEOUT_SECONDS}.`,
			}),
		),
	}).check(oneProbe),
	restart: Schema.optionalKey(
		ServiceRestart.annotate({
			description: `When the service starts again after it ends. Defaults to ${DEFAULT_SERVICE_RESTART}.`,
		}),
	),
})
export type EnvironmentServiceInput = typeof EnvironmentServiceInput.Type

/** The services as they are saved, with a value for each setting a request left out. */
export const materializeEnvironmentServices = (
	services: ReadonlyArray<EnvironmentServiceInput>,
): ReadonlyArray<EnvironmentService> =>
	services.map((service) => ({
		...service,
		ready: { timeout_seconds: DEFAULT_SERVICE_READY_TIMEOUT_SECONDS, ...service.ready },
		restart: service.restart ?? DEFAULT_SERVICE_RESTART,
	}))

const distinctServices = Schema.makeFilter(
	(services: ReadonlyArray<EnvironmentServiceInput>) =>
		new Set(services.map((s) => s.name)).size === services.length ||
		"Each service needs a distinct name",
)
const servicesFit = Schema.makeFilter(
	(services: ReadonlyArray<EnvironmentServiceInput>) =>
		utf8Bytes(JSON.stringify(materializeEnvironmentServices(services))) <= 65_536 ||
		"Services must fit in 64 KiB",
)
const EnvironmentServices = Schema.Array(EnvironmentService).check(
	Schema.isMaxLength(8),
	distinctServices,
	servicesFit,
)
const EnvironmentServicesInput = Schema.Array(EnvironmentServiceInput).check(
	Schema.isMaxLength(8),
	distinctServices,
	servicesFit,
)
export const EnvironmentServiceStatus = Schema.Struct({
	name: ServiceName,
	state: Schema.Literals(["starting", "ready", "failed", "exited"]),
	restarts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	log_tail: Schema.String.check(Schema.isMaxLength(2048)),
})
export type EnvironmentServiceStatus = typeof EnvironmentServiceStatus.Type

export const EnvironmentConfigInput = Schema.Struct({
	type: EnvironmentType,
	networking: Schema.optionalKey(EnvironmentNetworkingInput),
	packages: Schema.optionalKey(EnvironmentPackages),
	env: Schema.optionalKey(EnvironmentVariables),
	files: Schema.optionalKey(EnvironmentFiles),
	setup: Schema.optionalKey(EnvironmentSetup),
	services: Schema.optionalKey(EnvironmentServicesInput),
	browser: Schema.optionalKey(EnvironmentBrowserInput),
	machine: Schema.optionalKey(EnvironmentMachine),
})
export type EnvironmentConfigInput = typeof EnvironmentConfigInput.Type

/** Configuration as an update sends it: `type` is fixed at creation, so it may be left out. */
export const EnvironmentConfigUpdateInput = EnvironmentConfigInput.mapFields((fields) => ({
	...fields,
	type: Schema.optionalKey(EnvironmentType),
}))

export const EnvironmentConfig = Schema.Struct({
	type: EnvironmentType,
	networking: EnvironmentNetworking,
	packages: Schema.optionalKey(EnvironmentPackages),
	env: Schema.optionalKey(EnvironmentVariables),
	files: Schema.optionalKey(EnvironmentFiles),
	setup: Schema.optionalKey(EnvironmentSetup),
	services: Schema.optionalKey(EnvironmentServices),
	browser: Schema.optionalKey(EnvironmentBrowser),
	machine: Schema.optionalKey(EnvironmentMachine),
})
export type EnvironmentConfig = typeof EnvironmentConfig.Type

export const MAX_DOCKERFILE_BYTES = 262_144

export const ImportDockerfileBody = Schema.Struct({
	dockerfile: Schema.String.annotate({ description: "The Dockerfile's text" }).check(
		Schema.isMinLength(1),
		Schema.makeFilter(
			(text: string) =>
				utf8Bytes(text) <= MAX_DOCKERFILE_BYTES ||
				`A Dockerfile holds at most ${MAX_DOCKERFILE_BYTES} bytes`,
		),
	),
	strict: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Refuse the Dockerfile, naming the lines, when any line does not map. Defaults to false, which answers the config and lists those lines.",
		}),
	),
	context_files: Schema.optionalKey(
		Schema.Record(Schema.String, Schema.String)
			.check(Schema.isMaxProperties(MAX_ENVIRONMENT_FILES))
			.annotate({
				description:
					"Text of build-context files by their path in the context, so a COPY of one becomes one of the config's files",
			}),
	),
})
export type ImportDockerfileBody = typeof ImportDockerfileBody.Type

export const DockerfileUnmappedLine = Schema.Struct({
	line: Schema.Int.annotate({ description: "The line the instruction starts on, from 1" }),
	instruction: Schema.String,
	reason: Schema.String,
})
export type DockerfileUnmappedLine = typeof DockerfileUnmappedLine.Type

export const DockerfileImportResult = Schema.Struct({
	type: Schema.Literal("dockerfile_import"),
	config: EnvironmentConfigInput.annotate({
		description: "A cloud environment config to create or update an environment with",
	}),
	base_image: Schema.NullOr(Schema.String).annotate({
		description:
			"The first FROM's image, which is recorded and not pulled: every environment starts from Checkfu's machine image",
	}),
	unmapped: Schema.Array(DockerfileUnmappedLine).annotate({
		description: "Lines that are not in the config, each with why",
	}),
})
export type DockerfileImportResult = typeof DockerfileImportResult.Type

export const EnvironmentRunnerKey = Schema.Struct({
	created_at: Schema.DateTimeUtc,
})
export type EnvironmentRunnerKey = typeof EnvironmentRunnerKey.Type

/** A folder of a runner's machine that its sessions see. */
export const RunnerMount = Schema.Struct({
	name: Schema.String.check(
		Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,63}$/u, {
			expected:
				"a folder name of 1 to 64 characters: a-z, 0-9, _ or -, starting with a letter or digit",
		}),
	).annotate({
		description: "The folder is at /mnt/host/<name> in the machine",
	}),
	access: MemoryAccess,
})
export type RunnerMount = typeof RunnerMount.Type
/** The folders a runner gives its sessions. */
export const RunnerMounts = Schema.Array(RunnerMount).check(Schema.isMaxLength(8))
export type RunnerMounts = typeof RunnerMounts.Type

/** The runner that serves a self_hosted environment now. */
export const EnvironmentRunner = Schema.Struct({
	mounts: RunnerMounts.annotate({
		description:
			"Folders of its machine the runner was started with. Every session of the environment sees them.",
	}),
	seen_at: Schema.DateTimeUtc.annotate({ description: "When the runner last called" }),
})
export type EnvironmentRunner = typeof EnvironmentRunner.Type

export const RunnerWorkItem = Schema.Struct({
	id: Schema.String.annotate({ description: "Work item ID" }),
	session_id: Schema.String.annotate({
		description: "Session whose machine this work is for; one machine per session",
	}),
	op: Schema.Literals(["start", "exec", "remove"]).annotate({
		description:
			"start the session's machine if it is not running, exec a command in it, or remove it. start and remove are idempotent.",
	}),
	argv: Schema.Array(Schema.String).annotate({
		description: "Command to run; empty unless op is exec",
	}),
	cwd: Schema.NullOr(Schema.String).annotate({ description: "Working directory, or null" }),
	env: Schema.Record(Schema.String, Schema.String).annotate({
		description: "Extra environment variables for the command",
	}),
	stdin_base64: Schema.NullOr(Schema.String).annotate({
		description: "Bytes to write to the command's stdin before closing it, base64-encoded, or null",
	}),
	stdin_file: Schema.NullOr(Schema.String).annotate({
		description:
			"Set instead of stdin_base64 when the input is over 1 MiB: download it from this item's stdin endpoint",
	}),
	allowed_hosts: Schema.optionalKey(
		Schema.NullOr(Schema.Array(Schema.String)).annotate({
			description:
				"Hosts the session's machine may reach through the runner's proxy, from its environment's networking, or null for any public host. The runner applies the stricter of this and its own --allowed-hosts.",
		}),
	),
})
export type RunnerWorkItem = typeof RunnerWorkItem.Type

export const RunnerWorkResult = Schema.Union([
	Schema.Struct({
		exit_code: Schema.Int,
		stdout: Schema.String,
		stderr: Schema.String,
	}),
	Schema.Struct({
		exit_code: Schema.Int,
		stdout_file: Schema.String.annotate({
			description:
				"For stdout over 1 MiB: the file_id the item's output endpoint returned for the uploaded stdout",
		}),
		stderr: Schema.String,
	}),
	Schema.Struct({
		error: Schema.String.annotate({ description: "Why the runner could not do the work" }),
	}),
])
export type RunnerWorkResult = typeof RunnerWorkResult.Type

/** Status of the latest layer build for the saved setup. */
export const EnvironmentBuild = Schema.Union([
	Schema.Struct({
		state: Schema.Literal("never_built"),
		started_at: Schema.Null,
		finished_at: Schema.Null,
	}),
	Schema.Struct({
		state: Schema.Literal("pending"),
		started_at: Schema.String,
		finished_at: Schema.Null,
	}),
	Schema.Struct({
		state: Schema.Literal("ready"),
		started_at: Schema.String,
		finished_at: Schema.String,
	}),
	Schema.Struct({
		state: Schema.Literal("failed"),
		started_at: Schema.String,
		finished_at: Schema.String,
		error_code: Schema.String,
		log_tail: Schema.String,
	}),
])
/** Latest build for one environment configuration. */
export type EnvironmentBuild = typeof EnvironmentBuild.Type

export const EnvironmentSnapshot = Schema.Struct({
	build: Schema.optionalKey(EnvironmentBuild).pipe(
		Schema.annotateKey({
			description: "Latest setup build, included when retrieving a cloud environment with setup.",
		}),
	),
	runner: Schema.optionalKey(Schema.NullOr(EnvironmentRunner)).pipe(
		Schema.annotateKey({
			description:
				"The runner heard from in the last 45 seconds, or null, included when retrieving a self_hosted environment. With several runners it is the one heard from last.",
		}),
	),
	id: EnvironmentId,
	type: Schema.Literal("environment"),
	version: PositiveInt,
	name: EnvironmentName,
	description: Schema.NullOr(EnvironmentDescription),
	config: EnvironmentConfig,
	runner_key: Schema.NullOr(EnvironmentRunnerKey).annotate({
		description:
			"The runner key of a self_hosted environment, without the key itself, or null when it has none",
	}),
	metadata: ResourceMetadata,
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
	archived_at: Schema.NullOr(Schema.DateTimeUtc),
})
export type EnvironmentSnapshot = typeof EnvironmentSnapshot.Type

export const SessionTitle = Schema.String.check(Schema.isMaxLength(MAX_TITLE_LENGTH))
export const SessionKey = Schema.String.check(
	Schema.isTrimmed(),
	Schema.isMinLength(1),
	Schema.isMaxLength(255),
)
export const MessageText = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH),
)
export const ThinkingText = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_THINKING_TEXT_LENGTH),
)
export const TextBlock = Schema.Struct({
	type: Schema.Literal("text"),
	text: Schema.String,
})
export type TextBlock = typeof TextBlock.Type

export const TextBlocks = Schema.Array(TextBlock).check(Schema.isMinLength(1))
export type TextBlocks = typeof TextBlocks.Type
export const SystemMessageContent = TextBlocks.check(Schema.isMaxLength(1000))

export { IMAGE_MEDIA_TYPES, MAX_MESSAGE_IMAGES } from "./Limits.ts"
export const ImageMediaType = Schema.Literals(IMAGE_MEDIA_TYPES)
export type ImageMediaType = typeof ImageMediaType.Type
export const MAX_IMAGE_INPUT_BYTES = 1_500_000
const ImageFileId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
)

export const ImageBlock = Schema.Struct({
	type: Schema.Literal("image"),
	file_id: ImageFileId,
	media_type: ImageMediaType,
}).annotate({ description: "An image the agent reads, stored as a File." })
export type ImageBlock = typeof ImageBlock.Type
export const ContentBlock = Schema.Union([TextBlock, ImageBlock])
export type ContentBlock = typeof ContentBlock.Type

export const ImageInputBlock = Schema.Struct({
	type: Schema.Literal("image"),
	source: Schema.Union([
		Schema.Struct({ type: Schema.Literal("file"), file_id: ImageFileId }),
		Schema.Struct({
			type: Schema.Literal("base64"),
			media_type: ImageMediaType,
			data: Schema.String.check(Schema.isMinLength(1)),
		}),
	]),
}).annotate({
	description:
		"An image for the agent: a File ID, or base64 bytes that are saved as a File on receipt.",
})
export type ImageInputBlock = typeof ImageInputBlock.Type
export const InputBlock = Schema.Union([TextBlock, ImageInputBlock]).annotate({
	otherKind:
		"To give the session any other file, upload it and add it to the session as a file resource.",
})
export type InputBlock = typeof InputBlock.Type

/**
 * The values a response field has today, open to ones a later release adds: a client passes a new value on
 * instead of failing the whole response. Its type and its JSON schema still name the known values. For
 * responses only; a request keeps the strict list, so a typo is refused.
 */
export const mayGrow = <const L extends ReadonlyArray<string>>(known: Schema.Literals<L>) =>
	Schema.String.check(
		Schema.makeFilter(() => true, {
			...known.ast.annotations,
			toJsonSchema: () => ({ enum: known.literals }),
			knownValues: known.ast,
		}),
	) as Schema.Codec<L[number], string>

const StopReasonType = Schema.Literals([
	"end_turn",
	"interrupted",
	"retries_exhausted",
	"budget_reached",
	"budget_unavailable",
	"refusal",
	"tool_limit",
])

export const StopReason = Schema.Struct({ type: mayGrow(StopReasonType) })
export type StopReason = typeof StopReason.Type

export const IdleStopReason = Schema.Struct({
	type: mayGrow(Schema.Literals([...StopReasonType.literals, "requires_action"])),
})
export type IdleStopReason = typeof IdleStopReason.Type

export const RequiresActionStopReason = Schema.Struct({
	type: Schema.Literal("requires_action"),
	event_ids: Schema.Array(Schema.String).annotate({
		description:
			"The IDs of the tool call events waiting for an answer. Send a user.tool_confirmation for each agent.mcp_tool_use and a user.custom_tool_result for each agent.custom_tool_use.",
	}),
})
export type RequiresActionStopReason = typeof RequiresActionStopReason.Type

export const CancelledEventIds = Schema.Array(Schema.String).annotate({
	description:
		"The IDs of the tool calls still waiting for an answer when the turn ended. The end of the turn cancelled them: they can no longer be answered.",
})

export const MAX_DENY_MESSAGE_LENGTH = DENY_MESSAGE_LENGTH_LIMIT
export { MAX_CUSTOM_TOOL_RESULT_LENGTH } from "./Limits.ts"

export const EvaluatedPermission = Schema.Literals(["allow", "ask"])
export type EvaluatedPermission = typeof EvaluatedPermission.Type

const withinCharacters = (max: number) => (text: string) => Array.from(text).length <= max

export const MAX_TOOL_TITLE_LENGTH = 120

export const ToolTitle = Schema.String.annotate({
	description: `The tool's display title as the MCP server gives it, at most ${MAX_TOOL_TITLE_LENGTH} characters. Not verified.`,
}).check(
	Schema.makeFilter(withinCharacters(MAX_TOOL_TITLE_LENGTH), {
		expected: `at most ${MAX_TOOL_TITLE_LENGTH} characters`,
	}),
)
export type ToolTitle = typeof ToolTitle.Type

export const ToolAnnotations = Schema.Struct({
	read_only: Schema.optionalKey(Schema.Boolean),
	destructive: Schema.optionalKey(Schema.Boolean),
	idempotent: Schema.optionalKey(Schema.Boolean),
}).annotate({
	description:
		"Hints the MCP server gives about the tool. They come from the server and are not verified.",
})
export type ToolAnnotations = typeof ToolAnnotations.Type

export const PermissionRule = Schema.Struct({
	name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
	match: Schema.Literals(["prefix", "exclude"]),
})
export type PermissionRule = typeof PermissionRule.Type
export const PermissionSource = Schema.Literals([
	"configured",
	"default",
	"annotation",
	"method",
]).annotate({
	description:
		"Why the call was allowed or asked. configured: set on this tool. default: the toolset default. annotation: the server's read-only hint. method: the HTTP method of an OpenAPI operation.",
})
export type PermissionSource = typeof PermissionSource.Type

export const ToolDisplay = Schema.Struct({
	tool_title: Schema.optionalKey(ToolTitle),
	tool_annotations: Schema.optionalKey(ToolAnnotations),
	permission_source: Schema.optionalKey(PermissionSource),
	permission_rule: Schema.optionalKey(PermissionRule),
})
export type ToolDisplay = typeof ToolDisplay.Type

export const ToolConfirmationResult = Schema.Literals(["allow", "deny"])
export type ToolConfirmationResult = typeof ToolConfirmationResult.Type

export const DenyMessage = Schema.String.check(Schema.isMaxLength(MAX_DENY_MESSAGE_LENGTH))

/** A W3C trace context parent: the caller's trace and span this input belongs to. */
export const TraceParent = Schema.String.check(
	Schema.isPattern(/^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-[0-9a-f]{2}$/u, {
		expected: "a W3C traceparent such as 00-<32 hex trace id>-<16 hex span id>-01",
	}),
).annotate({
	description:
		"Your own trace this belongs to, as a W3C traceparent header value. The turn it starts reads, in its trace, as a child of that span in that trace.",
})
export type TraceParent = typeof TraceParent.Type

export const RetryStatus = Schema.Struct({
	type: mayGrow(Schema.Literals(["retrying", "exhausted", "terminal"])),
})
export type RetryStatus = typeof RetryStatus.Type

export const SessionErrorBody = Schema.Struct({
	type: Schema.String,
	message: Schema.String,
	retry_status: RetryStatus,
	mcp_server_name: Schema.optionalKey(McpServerName).annotate({
		description:
			"The MCP server a turn could not use. The turn continues without that server's tools.",
	}),
	resource_id: Schema.optionalKey(Schema.String).annotate({
		description:
			"The repository resource a turn could not clone. The turn continues without that mount, and the next turn tries the clone again.",
	}),
})
export type SessionErrorBody = typeof SessionErrorBody.Type

export const CacheCreationUsage = Schema.Struct({
	ephemeral_5m_input_tokens: NonNegativeInt,
	ephemeral_1h_input_tokens: NonNegativeInt,
})
export type CacheCreationUsage = typeof CacheCreationUsage.Type

export const ModelUsage = Schema.Struct({
	input_tokens: NonNegativeInt,
	output_tokens: NonNegativeInt,
	cache_read_input_tokens: Schema.optionalKey(NonNegativeInt),
	cache_creation_input_tokens: Schema.optionalKey(NonNegativeInt),
	cache_creation: Schema.optionalKey(CacheCreationUsage),
})
export type ModelUsage = typeof ModelUsage.Type

const cacheCreationCounts = (usage: ModelUsage): CacheCreationUsage => {
	if (usage.cache_creation !== undefined) {
		return usage.cache_creation
	}
	return {
		ephemeral_5m_input_tokens: usage.cache_creation_input_tokens ?? 0,
		ephemeral_1h_input_tokens: 0,
	}
}

export const addModelUsage = (a: ModelUsage, b: ModelUsage): ModelUsage => {
	const cacheRead = (a.cache_read_input_tokens ?? 0) + (b.cache_read_input_tokens ?? 0)
	const cacheCreation = (a.cache_creation_input_tokens ?? 0) + (b.cache_creation_input_tokens ?? 0)
	const hasBreakdown = a.cache_creation !== undefined || b.cache_creation !== undefined
	const breakdown =
		hasBreakdown && cacheCreation > 0
			? (() => {
					const left = cacheCreationCounts(a)
					const right = cacheCreationCounts(b)
					return {
						ephemeral_5m_input_tokens:
							left.ephemeral_5m_input_tokens + right.ephemeral_5m_input_tokens,
						ephemeral_1h_input_tokens:
							left.ephemeral_1h_input_tokens + right.ephemeral_1h_input_tokens,
					}
				})()
			: undefined
	return {
		input_tokens: a.input_tokens + b.input_tokens,
		output_tokens: a.output_tokens + b.output_tokens,
		...(cacheRead > 0 ? { cache_read_input_tokens: cacheRead } : {}),
		...(cacheCreation > 0 ? { cache_creation_input_tokens: cacheCreation } : {}),
		...(breakdown !== undefined ? { cache_creation: breakdown } : {}),
	}
}

export const totalModelTokens = (usage: ModelUsage): number =>
	usage.input_tokens +
	(usage.cache_read_input_tokens ?? 0) +
	(usage.cache_creation_input_tokens ?? 0) +
	usage.output_tokens

export const SessionStatus = Schema.Literals(["idle", "running", "terminated"])
export type SessionStatus = typeof SessionStatus.Type

export const ToolRejection = Schema.Literals(["unavailable", "invalid_arguments", "blocked"])
export type ToolRejection = typeof ToolRejection.Type

export const ToolKind = Schema.Literals([
	"read",
	"search",
	"write",
	"execute",
	"web",
	"checkfu",
	"other",
])
export type ToolKind = typeof ToolKind.Type

const SubagentId = Schema.optionalKey(
	ResourceId.annotate({
		description:
			"Set on calls a subagent made: the tool_use_id of the subagent call that started it.",
	}),
)

/** Why a session's machine worked outside a tool call. */
export const MachineUseReason = Schema.Literals([
	"request",
	"background_process",
	"verify",
	"prepare",
	"interrupted_call",
]).annotate({
	description:
		"request: an API call worked in the machine. background_process: a process left running kept it awake. verify: a run's verify command. prepare: the turn cloned its repositories or set the machine up before the first tool call. interrupted_call: a tool call worked in the machine until an interrupt or an archive stopped it, so its result does not say the time.",
})

/** Time a session's machine worked. */
export const MachineTime = Schema.Struct({
	started_at: Schema.DateTimeUtc,
	duration_ms: NonNegativeInt,
	setup_ms: Schema.optionalKey(
		NonNegativeInt.annotate({
			description:
				"Milliseconds the call waited for the machine to start or wake and to run the environment's setup; absent when the machine was already up",
		}),
	),
})

const AnswerDeadline = Schema.optionalKey(
	Schema.DateTimeUtc.pipe(
		// An annotation on the time itself does not reach the OpenAPI document.
		Schema.annotateKey({
			description:
				"When a call that waits for an answer stops waiting. From this time it takes none, and the turn goes on without it. Fixed when the call starts to wait. Absent when the agent sets no requires_action_timeout_seconds: the call then waits until it is answered or the turn ends.",
		}),
	),
)

/** A Skill or memory store a session lost when it moved to another version of its Agent. */
export const SessionRemovedResource = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("skill"),
		id: ResourceId,
		artifact_id: ResourceId,
		version: PositiveInt,
		name: Schema.String,
	}).annotate({ title: "SessionRemovedSkill" }),
	Schema.Struct({
		type: Schema.Literal("memory_store"),
		id: ResourceId,
		memory_store_id: ResourceId,
		access: MemoryAccess,
		name: Schema.String,
	}).annotate({ title: "SessionRemovedMemoryStore" }),
])
export type SessionRemovedResource = typeof SessionRemovedResource.Type

export const SessionRemovedResources = Schema.Array(SessionRemovedResource).annotate({
	description:
		"The Skills and memory stores that left the session because the old Agent version lists them and the new one does not. One the session was given itself is among them when it is the same Skill version, or the same store with the same access and instructions. Moving back to the old version mounts them again. A memory store keeps its files.",
})

export const SessionEventFields = {
	"system.message": { content: SystemMessageContent },
	"user.message": {
		content: Schema.Array(ContentBlock).check(Schema.isMinLength(1)),
		actor: Schema.optionalKey(RecordedActor),
		traceparent: Schema.optionalKey(TraceParent),
		imported: Schema.optionalKey(
			Schema.Literal(true).annotate({
				description: "The message came in through import-history; created_at is its original time.",
			}),
		),
	},
	"user.interrupt": { actor: Schema.optionalKey(RecordedActor) },
	"user.message_cancelled": {
		cancelled_event_id: ResourceId.annotate({
			description: "The id of the queued user.message that was taken back.",
		}),
	},
	"user.message_steered": {
		steered_event_id: ResourceId.annotate({
			description: "The id of the queued user.message that was handed to the running turn.",
		}),
		turn: PositiveInt.annotate({ description: "The running turn the message joined." }),
	},
	"user.message_requeued": {
		requeued_event_id: ResourceId.annotate({
			description: "The id of the user.message that the ending turn did not answer.",
		}),
		turn: PositiveInt.annotate({ description: "The later turn the message waits for." }),
	},
	"user.tool_confirmation": {
		actor: Schema.optionalKey(RecordedActor),
		tool_use_id: ResourceId,
		result: ToolConfirmationResult,
		deny_message: Schema.optionalKey(DenyMessage),
		edited_input: Schema.optionalKey(
			Schema.JsonObject.annotate({
				description:
					"The input the call ran with, when the person changed it before allowing the call.",
			}),
		),
		original_input: Schema.optionalKey(
			Schema.JsonObject.annotate({
				description: "With edited_input: the input the agent asked to run the call with.",
			}),
		),
	},
	"user.custom_tool_result": {
		actor: Schema.optionalKey(RecordedActor),
		custom_tool_use_id: ResourceId,
		content: Schema.Array(ContentBlock),
		is_error: Schema.optionalKey(Schema.Boolean),
	},
	"session.status_running": {
		turn: PositiveInt,
	},
	"span.model_request_start": {
		model_request_start_id: NonEmptyString,
	},
	"agent.tool_use": {
		tool_use_id: ResourceId,
		name: ResourceId.annotate({
			description:
				"The tool the model called. A code mode script is one call named codemode: its code is the input and its output the result; the calls the script makes are not published separately.",
		}),
		tool_kind: Schema.optionalKey(
			ToolKind.annotate({
				description:
					"Normalized category of the tool call (read, search, write, execute, web, checkfu, or other) when known.",
			}),
		),
		input: Schema.JsonObject,
		truncated: Schema.optionalKey(Schema.Literal(true)),
		subagent_id: SubagentId,
	},
	"agent.tool_result": {
		tool_use_id: ResourceId,
		content: Schema.Array(TextBlock),
		is_error: Schema.Boolean,
		truncated: Schema.optionalKey(Schema.Literal(true)),
		rejected: Schema.optionalKey(ToolRejection),
		unconfirmed: Schema.optionalKey(
			Schema.Literal(true).annotate({
				description:
					"The remote operation may have taken effect. Check provider state before retrying.",
			}),
		),
		machine: Schema.optionalKey(
			MachineTime.annotate({
				description:
					"Present when the call used the session's machine: when it first did, how long its operations ran there in all, whether they succeeded, failed or timed out, and how long it waited for the machine's start and setup. Absent for a call that did not use the machine.",
			}),
		),
		subagent_session_id: Schema.optionalKey(
			ResourceId.annotate({
				description:
					"Set on the result of a subagent_start call that started a subagent: the session it runs in.",
			}),
		),
		subagent_id: SubagentId,
	},
	"agent.mcp_tool_use": {
		tool_use_id: ResourceId,
		mcp_server_name: McpServerName,
		name: ResourceId,
		input: Schema.JsonObject,
		evaluated_permission: Schema.optionalKey(
			EvaluatedPermission.annotate({
				description: "allow: the call ran without asking. ask: it waited for a confirmation.",
			}),
		),
		approval_summary: Schema.optionalKey(
			Schema.String.annotate({
				description:
					"With evaluated_permission ask: one line a person reads before approving, such as the command bash will run or the file write will change, at most 200 characters. A tool without a summary of its own shows its input. Absent when there is no input to show.",
			}),
		),
		expires_at: AnswerDeadline,
		...ToolDisplay.fields,
		truncated: Schema.optionalKey(Schema.Literal(true)),
		subagent_id: SubagentId,
	},
	"agent.mcp_tool_result": {
		tool_use_id: ResourceId,
		content: Schema.Array(TextBlock),
		is_error: Schema.Boolean,
		truncated: Schema.optionalKey(Schema.Literal(true)),
		rejected: Schema.optionalKey(ToolRejection),
		unconfirmed: Schema.optionalKey(
			Schema.Literal(true).annotate({
				description:
					"The remote operation may have taken effect. Check provider state before retrying.",
			}),
		),
		subagent_id: SubagentId,
	},
	"agent.custom_tool_use": {
		tool_use_id: ResourceId,
		name: ResourceId,
		input: Schema.JsonObject,
		mcp_server_name: Schema.optionalKey(
			McpServerName.annotate({
				description:
					"Set when a call to this MCP server's tool waits for the person's input (elicitation). `input.input_requests` holds the server's requests, and the answer is a user.custom_tool_result whose text is the JSON elicitation result.",
			}),
		),
		expires_at: AnswerDeadline,
		subagent_id: SubagentId,
	},
	"agent.thinking": {
		content: Schema.optionalKey(
			TextBlocks.annotate({
				description:
					"What the agent thought, when the request asked for it with include=thinking. Cut at 16,384 characters. Absent when the provider returned no readable reasoning.",
			}),
		),
	},
	"agent.message": {
		content: TextBlocks,
		truncated: Schema.optionalKey(Schema.Literal(true)),
		imported: Schema.optionalKey(
			Schema.Literal(true).annotate({
				description: "The message came in through import-history; created_at is its original time.",
			}),
		),
	},
	"span.model_request_end": {
		model_request_start_id: NonEmptyString,
		model_usage: ModelUsage,
		is_error: Schema.NullOr(Schema.Boolean),
	},
	"session.status_idle": {
		stop_reason: IdleStopReason,
		turn: PositiveInt,
	},
	"session.error": {
		error: SessionErrorBody,
	},
	"session.model_fallback": {
		from: Schema.String.annotate({
			description: "The model whose provider failed, as provider/model.",
		}),
		to: Schema.String.annotate({
			description: "The model the rest of the turn runs on, as provider/model.",
		}),
		error_type: Schema.String.annotate({
			description: "What the provider answered, such as model_overloaded_error.",
		}),
	},
	"session.agent_updated": {
		from_version: PositiveInt.annotate({
			description: "The Agent version the session's turns ran on until now.",
		}),
		to_version: PositiveInt.annotate({
			description: "The Agent version the session's later turns run on.",
		}),
		removed_resources: SessionRemovedResources,
	},
	"session.status_queued": {
		turn: PositiveInt.annotate({ description: "The turn the message starts once a slot frees." }),
		reason: Schema.Literal("running_session_limit").annotate({
			description: "The workspace already runs max_running_sessions sessions.",
		}),
		position: PositiveInt.annotate({
			description:
				"The session's place in the workspace's line when the message was sent; 1 is next.",
		}),
	},
	"session.status_terminated": {},
	"session.archived": {},
	"session.subagent_idle": {
		subagent_session_id: ResourceId,
		subagent_turn: PositiveInt.annotate({
			description: "The turn of the subagent's session that ended",
		}),
		subagent_stop_reason: Schema.NullOr(Schema.Struct({ type: Schema.String })).annotate({
			description:
				"Why the subagent stopped, as its own session.status_idle says; null when its session was ended.",
		}),
		subagent_usage: Schema.Struct({ input_tokens: NonNegativeInt, output_tokens: NonNegativeInt }),
	},
	"session.machine_used": {
		reason: mayGrow(MachineUseReason),
		machine: MachineTime,
	},
} as const

export type SessionEventType = keyof typeof SessionEventFields

export const TurnCost = Schema.Struct({
	micro_usd: Schema.NullOr(NonNegativeInt).annotate({
		description:
			"What the turn's model requests cost, in millionths of one US dollar, or null when any of them has no known price.",
	}),
	unpriced_requests: NonNegativeInt.annotate({
		description: "The turn's model requests with no known price.",
	}),
	settled: Schema.Boolean.annotate({
		description:
			"False when a request had not settled when this was written, so micro_usd is a lower bound.",
	}),
})
export type TurnCost = typeof TurnCost.Type

export const TurnContext = Schema.Struct({
	window_tokens: Schema.optionalKey(
		Schema.NullOr(NonNegativeInt).annotate({
			description:
				"Context window of the model that answered this request, in tokens. Null for custom providers and absent or null on older turns.",
		}),
	),
	used_tokens: NonNegativeInt.annotate({
		description:
			"The tokens of the turn's last model request that answered the conversation: its input, cached input included, and its output. Compare it with window_tokens when available.",
	}),
	compacted: Schema.Boolean.annotate({
		description:
			"True when the conversation's older part was replaced by a summary during this turn, because the context was nearly full.",
	}),
})
export type TurnContext = typeof TurnContext.Type

export const MAX_SESSION_REPOSITORIES = 8
export const MAX_BRANCH_NAME_LENGTH = branchNameLimit
export const REPOSITORY_MOUNT_ROOT = repositoryMountRoot

export const SessionResourceId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
).pipe(Schema.brand("SessionResourceId"))
export type SessionResourceId = typeof SessionResourceId.Type

export const MountPath = Schema.String.check(
	Schema.isMaxLength(MAX_MOUNT_PATH_LENGTH),
	Schema.isPattern(ABSOLUTE_MOUNT_PATH, {
		expected: "an absolute path without empty segments, . or ..",
	}),
)

export const RepositoryMountPath = MountPath.check(
	Schema.isPattern(REPOSITORY_MOUNT_PATH, {
		expected: `a path inside ${REPOSITORY_MOUNT_ROOT}, without spaces or line breaks`,
	}),
)

export const RepositoryUrl = Schema.String.check(
	Schema.isMaxLength(MAX_MOUNT_PATH_LENGTH),
	Schema.isPattern(REPOSITORY_URL, {
		expected: "a repository URL of the form https://github.com/<owner>/<repository>",
	}),
	Schema.makeFilter(isRepositoryName, {
		expected: "a repository name without a trailing .git",
	}),
)

const RepositoryUrlInput = Schema.String.annotate({
	description:
		"Repository URL, https://github.com/<owner>/<repository>. A trailing .git or / is accepted and left out.",
})
	.check(
		Schema.isMaxLength(MAX_MOUNT_PATH_LENGTH),
		Schema.isPattern(REPOSITORY_URL_INPUT, {
			expected: "a repository URL of the form https://github.com/<owner>/<repository>",
		}),
		Schema.makeFilter((url) => isRepositoryName(canonicalRepositoryUrl(url)), {
			expected: "a repository name, optionally followed by .git",
		}),
	)
	.pipe(
		Schema.decodeTo(RepositoryUrl, {
			decode: SchemaGetter.transform(canonicalRepositoryUrl),
			encode: SchemaGetter.passthrough(),
		}),
	)

export const MAX_REPOSITORY_TOKEN_LENGTH = 4096

export const RepositoryTokenText = Schema.String.annotate({ format: "password" }).check(
	Schema.isMinLength(1, { toJsonSchema: () => ({ minLength: 1, "x-forge-sensitive": true }) }),
	Schema.isMaxLength(MAX_REPOSITORY_TOKEN_LENGTH),
)
export const RepositoryToken = secretText([
	{
		accepts: (value) => value.length >= 1,
		message: "A repository token is not empty.",
		jsonSchema: { minLength: 1 },
	},
	{
		accepts: (value) => value.length <= MAX_REPOSITORY_TOKEN_LENGTH,
		message: `A repository token has at most ${MAX_REPOSITORY_TOKEN_LENGTH} characters.`,
		jsonSchema: { maxLength: MAX_REPOSITORY_TOKEN_LENGTH },
	},
])
export type RepositoryToken = typeof RepositoryToken.Type

export const RepositoryCheckout = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("branch"),
		name: Schema.String.check(
			Schema.isMinLength(1),
			Schema.isMaxLength(MAX_BRANCH_NAME_LENGTH),
			Schema.makeFilter(isBranchName, { expected: "a git branch name" }),
		),
	}),
	Schema.Struct({
		type: Schema.Literal("commit"),
		sha: Schema.String.check(
			Schema.isPattern(REPOSITORY_COMMIT, { expected: "a 40-character commit SHA" }),
		),
	}),
	Schema.Struct({
		type: Schema.Literal("pull_request"),
		number: PositiveInt.annotate({
			description:
				"The pull request's newest commit is checked out on a local branch named pull/<number>, also when it comes from a fork.",
		}),
	}),
])
export type RepositoryCheckout = typeof RepositoryCheckout.Type

/** Git adds refs/heads/ to a branch's name itself, so a name that has it is never found. */
export const namesBranchByRef = (checkout: RepositoryCheckout | null | undefined): boolean =>
	checkout?.type === "branch" && checkout.name.startsWith("refs/heads/")

const RepositoryCheckoutParam = Schema.NullOr(RepositoryCheckout).annotate({
	description: "Branch, commit or pull request to check out. Defaults to the default branch.",
})

export const RepositoryAccess = Schema.Literals(["read_write", "read_only"])

export const MAX_REPOSITORY_CLONE_DEPTH = 1_000_000

/** How many commits of history a repository is cloned with: 0 is the whole history. */
export const RepositoryCloneDepth = Schema.Int.check(
	Schema.isBetween({ minimum: 0, maximum: MAX_REPOSITORY_CLONE_DEPTH }),
).annotate({
	description:
		"Commits of history to clone. 0 clones the whole history; omitted clones only the newest commit.",
})

export const MAX_REPOSITORY_SPARSE_PATHS = 64

/** The folders of a repository to check out, besides the files directly in its root and in their parents. */
export const RepositorySparsePaths = Schema.Array(
	Schema.String.check(
		Schema.isMaxLength(MAX_MOUNT_PATH_LENGTH),
		Schema.isPattern(
			/^(?!\.\.?(?:\/|$))[^/\0\n\r"\\*?[\]!#]+(?:\/(?!\.\.?(?:\/|$))[^/\0\n\r"\\*?[\]]+)*$/u,
			{
				expected: "a folder of the repository, such as packages/api",
			},
		),
	),
)
	.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_REPOSITORY_SPARSE_PATHS))
	.annotate({
		description:
			"Folders to check out, such as packages/api. The files in the repository's root and in each folder's parents come too; the rest of the repository is left out of the working tree. Omitted checks out everything.",
	})

export const CodingTaskMount = Schema.Struct({
	source_task: Schema.optionalKey(SessionId),
	mode: Schema.Literals(["patch", "pr"]),
	branch: Schema.String.check(
		Schema.isPattern(/^checkfu\/[A-Za-z0-9_-]+$/u, { expected: "a task branch" }),
	),
})
export const GitHubRepositoryResource = Schema.Struct({
	coding_task: Schema.optionalKey(CodingTaskMount),
	id: SessionResourceId,
	type: Schema.Literal("github_repository"),
	url: RepositoryUrl,
	mount_path: RepositoryMountPath,
	checkout: Schema.NullOr(RepositoryCheckout),
	access: RepositoryAccess,
	depth: Schema.optionalKey(RepositoryCloneDepth),
	sparse_paths: Schema.optionalKey(RepositorySparsePaths),
})
export type GitHubRepositoryResource = typeof GitHubRepositoryResource.Type

export const MAX_SESSION_MEMORY_STORES = 8
export const MEMORY_MOUNT_ROOT = "/mnt/memory"

export const MemoryMountPath = MountPath.check(
	Schema.isPattern(/^\/mnt\/memory\/[^/]+$/u, {
		expected: `a directory directly inside ${MEMORY_MOUNT_ROOT}`,
	}),
)

export const memoryMountPath = (name: string, memoryStoreId: string): string =>
	`${MEMORY_MOUNT_ROOT}/${mountSegment(name, memoryStoreId)}`

export const MemoryStoreResource = Schema.Struct({
	id: SessionResourceId,
	type: Schema.Literal("memory_store"),
	memory_store_id: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
	),
	access: MemoryAccess,
	instructions: Schema.NullOr(MemoryInstructions),
	name: Schema.String,
	description: Schema.String,
	mount_path: MemoryMountPath,
})
export type MemoryStoreResource = typeof MemoryStoreResource.Type

export const MAX_SESSION_ARTIFACTS = 8

export const ArtifactMountPath = MountPath.check(
	Schema.isPattern(/^\/mnt\/artifacts\/[^/]+$/u, {
		expected: `a directory directly inside ${ARTIFACT_MOUNT_ROOT}`,
	}),
)

export const artifactMountPath = (name: string, artifactId: string): string =>
	`${ARTIFACT_MOUNT_ROOT}/${mountSegment(name, artifactId)}`

export const ArtifactMount = Schema.Struct({
	id: SessionResourceId,
	type: Schema.Literal("artifact"),
	artifact_id: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
	),
	version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
	manifest: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
	name: Schema.String,
	mount_path: ArtifactMountPath,
	access: Schema.optionalKey(
		Schema.Literal("read_write").annotate({
			description:
				"Present when the session may save new versions of the artifact. Each save moves this mount to the version it made.",
		}),
	),
})
export type ArtifactMount = typeof ArtifactMount.Type

export const MAX_SESSION_FILES = 32

export const FileMountPath = MountPath.check(
	Schema.isPattern(/^\/mnt\/session\/uploads\/.+$/u, {
		expected: `a path inside ${FILE_MOUNT_ROOT}`,
	}),
)

export const fileMountPath = (relative: string): string => `${FILE_MOUNT_ROOT}/${relative}`

export const FileMount = Schema.Struct({
	id: SessionResourceId,
	type: Schema.Literal("file"),
	file_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_IDENTIFIER_LENGTH)),
	size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	sha256: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
	mount_path: FileMountPath,
})
export type FileMount = typeof FileMount.Type

export const MAX_SKILL_NAME_LENGTH = 64
export const MAX_SKILL_DESCRIPTION_LENGTH = 1024
export const MAX_SKILL_FILE_BYTES = 256 * 1024
export const SKILL_MOUNT_ROOT = "/mnt/skills"

const SKILL_NAME_PARTS = /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u
const isSkillName = (name: string) =>
	name.length > 0 &&
	withinCharacters(MAX_SKILL_NAME_LENGTH)(name) &&
	name === name.toLowerCase() &&
	SKILL_NAME_PARTS.test(name)

export const SkillName = Schema.String.check(
	Schema.makeFilter(isSkillName, {
		expected: `at most ${MAX_SKILL_NAME_LENGTH} lower-case letters and digits, with single hyphens between them`,
	}),
)

export const SkillDescription = Schema.String.check(
	Schema.isMinLength(1),
	Schema.makeFilter(withinCharacters(MAX_SKILL_DESCRIPTION_LENGTH), {
		expected: `at most ${MAX_SKILL_DESCRIPTION_LENGTH} characters`,
	}),
)

export const SkillMountPath = MountPath.check(
	Schema.isPattern(/^\/mnt\/skills\/[^/]+$/u, {
		expected: `a directory directly inside ${SKILL_MOUNT_ROOT}`,
	}),
)

export const skillMountPath = (name: string): string => `${SKILL_MOUNT_ROOT}/${name}`

export const SkillMount = Schema.Struct({
	...Struct.omit(ArtifactMount.fields, ["access"]),
	type: Schema.Literal("skill"),
	name: SkillName,
	description: SkillDescription,
	mount_path: SkillMountPath,
})
export type SkillMount = typeof SkillMount.Type

const GitHubRepositoryMount = GitHubRepositoryResource.mapFields((fields) => ({
	...fields,
	requires_token: Schema.optionalKey(Schema.Literal(true)),
	/** The session was copied from another one, whose token it does not have. */
	token_not_copied: Schema.optionalKey(Schema.Literal(true)),
}))
const StoredArtifactMount = ArtifactMount.mapFields((fields) => ({
	...fields,
	older_copies: Schema.optionalKey(
		Schema.Array(Schema.Struct({ path: Schema.String, sha256: Schema.String })),
	),
	saved_in_turn: Schema.optionalKey(Schema.Int),
}))
export const SessionMount = Schema.Union([
	GitHubRepositoryMount,
	MemoryStoreResource,
	StoredArtifactMount,
	SkillMount,
	FileMount,
])
export type SessionMount = typeof SessionMount.Type

export const repositoriesOf = (
	resources: ReadonlyArray<SessionMount>,
): ReadonlyArray<typeof GitHubRepositoryMount.Type> =>
	resources.filter((resource) => resource.type === "github_repository")

export const memoryStoresOf = (
	resources: ReadonlyArray<SessionMount>,
): ReadonlyArray<MemoryStoreResource> =>
	resources.filter((resource) => resource.type === "memory_store")

export const artifactsOf = (
	resources: ReadonlyArray<SessionMount>,
): ReadonlyArray<typeof StoredArtifactMount.Type> =>
	resources.filter((resource) => resource.type === "artifact")

export const skillsOf = (resources: ReadonlyArray<SessionMount>): ReadonlyArray<SkillMount> =>
	resources.filter((resource) => resource.type === "skill")

export const filesOf = (resources: ReadonlyArray<SessionMount>): ReadonlyArray<FileMount> =>
	resources.filter((resource) => resource.type === "file")

export const mountsOverlap = (a: string, b: string): boolean =>
	a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)

const mountName = (resource: SessionMount): string =>
	resource.type === "github_repository" ? `repository ${resource.url}` : `${resource.type} resource`

const haveDisjointMounts = (resources: ReadonlyArray<SessionMount>): true | string => {
	for (const [index, resource] of resources.entries()) {
		const offset = resources
			.slice(index + 1)
			.findIndex((next) => mountsOverlap(resource.mount_path, next.mount_path))
		const other = offset === -1 ? undefined : resources[index + 1 + offset]
		if (other !== undefined) {
			return `Expected mount paths that are neither equal nor inside one another: resources[${index}], the ${mountName(resource)} at ${resource.mount_path}, and resources[${index + 1 + offset}], the ${mountName(other)} at ${other.mount_path}. ${
				resource.type === "memory_store"
					? "A memory store mounts at its name, so rename one of them."
					: "Set a different mount_path on one of them."
			}`
		}
	}
	return true
}

const haveDistinctIds = (resources: ReadonlyArray<SessionMount>): boolean =>
	new Set(resources.map((resource) => resource.id)).size === resources.length

const mountEachRepositoryOnce = (resources: ReadonlyArray<SessionMount>): true | string => {
	const seen = new Map<string, string>()
	for (const { url, mount_path } of repositoriesOf(resources)) {
		const first = seen.get(url.toLowerCase())
		if (first !== undefined) {
			return `Expected each repository mounted once: ${url} is mounted at ${first} and at ${mount_path}`
		}
		seen.set(url.toLowerCase(), mount_path)
	}
	return true
}

const areWithinLimits = (resources: ReadonlyArray<SessionMount>): boolean =>
	repositoriesOf(resources).length <= MAX_SESSION_REPOSITORIES &&
	memoryStoresOf(resources).length <= MAX_SESSION_MEMORY_STORES &&
	artifactsOf(resources).length <= MAX_SESSION_ARTIFACTS &&
	skillsOf(resources).length <= MAX_SESSION_SKILLS &&
	filesOf(resources).length <= MAX_SESSION_FILES

const attachEachStoreOnce = (resources: ReadonlyArray<SessionMount>): boolean => {
	const stores = memoryStoresOf(resources).map((resource) => resource.memory_store_id)
	return new Set(stores).size === stores.length
}

export const MAX_SESSION_RESOURCES =
	MAX_SESSION_REPOSITORIES +
	MAX_SESSION_MEMORY_STORES +
	MAX_SESSION_ARTIFACTS +
	MAX_SESSION_SKILLS +
	MAX_SESSION_FILES

export const SessionMounts = Schema.Array(SessionMount).check(
	Schema.isMaxLength(MAX_SESSION_RESOURCES),
	Schema.makeFilter(areWithinLimits, {
		expected: `at most ${MAX_SESSION_REPOSITORIES} repositories, ${MAX_SESSION_MEMORY_STORES} memory stores, ${MAX_SESSION_ARTIFACTS} artifacts, ${MAX_SESSION_SKILLS} skills and ${MAX_SESSION_FILES} files`,
	}),
	Schema.makeFilter(attachEachStoreOnce, { expected: "each memory store attached once" }),
	Schema.makeFilter(haveDistinctIds, { expected: "resources with distinct ids" }),
	Schema.makeFilter(mountEachRepositoryOnce, { expected: "each repository mounted once" }),
	Schema.makeFilter(haveDisjointMounts, {
		expected: "mount paths that are neither equal nor inside one another",
	}),
)
export type SessionMounts = typeof SessionMounts.Type

export const SessionRuntime = Schema.Struct({
	model: AgentModel,
	generation: PositiveInt,
})
export type SessionRuntime = typeof SessionRuntime.Type

export const SessionAgentOverrides = Schema.Struct({
	model: Schema.optionalKey(AgentModelWithFallbacks),
	effort: Schema.optionalKey(AgentEffort),
	system: Schema.optionalKey(Schema.NullOr(AgentSystem)),
	mcp_servers: Schema.optionalKey(McpServers),
	tools: Schema.optionalKey(AgentTools),
})
export type SessionAgentOverrides = typeof SessionAgentOverrides.Type

export const WorkflowSessionLink = Schema.Struct({
	run_id: ResourceId,
	automation_id: AutomationId,
	branch_id: Schema.optionalKey(ResourceId),
	node: Schema.String,
})
export type WorkflowSessionLink = typeof WorkflowSessionLink.Type

export const SessionModelSpendLimit = MicroUsd.annotate({
	description:
		"Model spend limit in millionths of a US dollar. Checkfu checks confirmed spend before another managed model request; a request already in flight may exceed the limit.",
})

export const RunModelSpendLimit = MicroUsd.annotate({
	description:
		"The most this run may spend on models, in millionths of a US dollar, beside any limit of its session. Before each model request Checkfu adds what the run has spent, its requests in flight at their most, and this request at its most (its input plus its largest output at the saved price). When that would pass the limit, the request is not sent and the run ends with stop reason budget_reached. A request with no known price is not sent under a run limit (budget_unavailable). The limit holds for this run only; the next run on the session starts afresh.",
})

/** Whether the machine of a session is up, what keeps it up, and when it stops. */
export const SessionMachine = Schema.Union([
	Schema.Struct({
		state: Schema.Literal("asleep").annotate({
			description:
				"No machine runs. The next command starts one from the last save. That save is from when the machine stopped, unless the machine was lost: then later changes are gone, and the session's next command says so.",
		}),
	}),
	Schema.Struct({
		state: Schema.Literal("unknown").annotate({
			description:
				"The machine was up, and its self-hosted runner has not called for more than 45 seconds. Whether something still runs in it is not known, and settled does not count it. Start the runner again to reach the machine.",
		}),
		runner_seen_at: Schema.NullOr(Schema.DateTimeUtc).annotate({
			description: "When a runner of the environment last called; null when no call is on record.",
		}),
	}),
	Schema.Struct({
		state: Schema.Literal("unreadable").annotate({
			description:
				"The state could not be read, also when the session may have used no machine. Read the session again.",
		}),
	}),
	Schema.Struct({
		state: Schema.Literal("awake"),
		reason: Schema.Literals(["command", "background_process", "idle_timer"]).annotate({
			description:
				"What keeps the machine up. command: something runs in it now, or it is starting. background_process: a process left running holds it. idle_timer: nothing runs, and it waits for more work.",
		}),
		sleeps_at: Schema.NullOr(Schema.DateTimeUtc).annotate({
			description:
				"When the machine is saved and stopped if no more work reaches it. While a background process holds it, this is the latest time: the machine stops sooner when the process ends. Null while a command runs.",
		}),
	}),
]).annotate({ identifier: "SessionMachine" })
export type SessionMachine = typeof SessionMachine.Type

export const SessionSnapshot = Schema.Struct({
	context: Schema.optionalKey(TurnContext).annotate({
		description:
			"Context reported on the most recent idle event. Absent when that event reported no token counts or the session predates context reporting.",
	}),
	created_by_member: Schema.optionalKey(Schema.NullOr(Schema.String)),
	services: Schema.optionalKey(Schema.Array(EnvironmentServiceStatus).check(Schema.isMaxLength(8))),
	machine: Schema.optionalKey(SessionMachine).annotate({
		description:
			"The state of the session's machine. Present when one session is read and it has used a machine, or its state could not be read; lists leave it out.",
	}),
	settled: Schema.optionalKey(Schema.Boolean).annotate({
		description:
			"Whether nothing more happens in the session until someone acts: no turn runs or is about to start, no subagent session runs, and no background process runs. A machine whose runner stopped calling is not counted. False when the session's machine does not answer. A session waiting for a tool approval or result is settled, as is one whose next message is scheduled for later. Present when one session is read; lists leave it out.",
	}),
	id: SessionId,
	type: Schema.Literal("session"),
	status: mayGrow(SessionStatus),
	requires_action: Schema.optionalKey(
		Schema.Boolean.annotate({
			description: "Whether a turn is waiting for a tool approval or result.",
		}),
	),
	agent_id: Schema.String,
	agent_version: PositiveInt,
	runtime: Schema.optionalKey(SessionRuntime),
	overrides: Schema.optionalKey(
		SessionAgentOverrides.annotate({
			description:
				"Settings that replace the Agent version's for this session: model, reasoning effort and system prompt chosen at create, and MCP servers and tools chosen at create or by a later update. A runtime selected later takes precedence over the model.",
		}),
	),
	environment_id: Schema.String,
	automation_run: Schema.optionalKey(WorkflowSessionLink),
	key: Schema.optionalKey(
		SessionKey.annotate({
			description:
				"The caller's own name for the session, given at create. One session in the workspace holds a key.",
		}),
	),
	title: Schema.NullOr(Schema.String),
	resources: SessionMounts,
	model_spend_limit_micro_usd: Schema.optionalKey(SessionModelSpendLimit),
	turn: NonNegativeInt,
	usage: ModelUsage,
	vault_ids: Schema.Array(VaultId).annotate({
		description: "Vaults whose credentials the session may use, in the order given at create",
	}),
	mcp_server_credentials: McpServerCredentials,
	machine_credentials: MachineCredentials.annotate({
		description:
			"Credentials the session's machine uses: requests from its command line tools to a credential's targets are sent with that credential, added outside the machine",
	}),
	metadata: SessionMetadata,
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
	archived_at: Schema.NullOr(Schema.DateTimeUtc),
	stopping: Schema.optionalKey(
		Schema.Literal(true).annotate({
			description:
				"Present while an archived session's machine is still being stopped and its time is not yet reported. Archiving a session and reading one answer it; lists leave it out. To have all of a session's machine time before deleting it, read the session until this is gone, then read its events.",
		}),
	),
})
export type SessionSnapshot = typeof SessionSnapshot.Type

export const AutomationName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxCodePoints(MAX_AUTOMATION_NAME_LENGTH),
)

export const AutomationDescription = Schema.String.check(
	Schema.isMaxCodePoints(MAX_AUTOMATION_DESCRIPTION_LENGTH),
)

export const CronExpression = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_CRON_EXPRESSION_LENGTH),
)
export const Timezone = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_TIMEZONE_LENGTH),
)

export const AutomationCronSchedule = Schema.Struct({
	type: Schema.Literal("cron"),
	expression: CronExpression,
	timezone: Timezone,
})
/** When a repeating message of a session is sent. */
export const MessageRepeat = Schema.Struct({
	expression: CronExpression.annotate({
		description:
			"A cron expression with 5 fields (minute hour day month weekday) and one minute, so that the message is sent at most once per clock hour.",
	}),
	timezone: Timezone.annotate({
		description: "The IANA time zone the expression is read in, such as America/New_York.",
	}),
})
/** Decoded times of a repeating message. */
export type MessageRepeat = typeof MessageRepeat.Type
export const AutomationOnceSchedule = Schema.Struct({
	type: Schema.Literal("once"),
	at: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(35)).annotate({
		format: "date-time",
	}),
})
export const AutomationSchedule = Schema.Union([AutomationCronSchedule, AutomationOnceSchedule])
export type AutomationSchedule = typeof AutomationSchedule.Type

export const AutomationTrigger = Schema.Literals(["schedule", "manual", "platform", "poll"])
export type AutomationTrigger = typeof AutomationTrigger.Type
export {
	AUTOMATION_PLATFORM_EVENTS,
	AutomationPlatformTrigger,
	AutomationPlatformTriggers,
	AutomationTriggerDedupe,
} from "./AutomationTriggers.ts"

export const AutomationRunError = Schema.Struct({
	type: Schema.String,
	message: Schema.String,
})
export type AutomationRunError = typeof AutomationRunError.Type

export const MAX_AUTOMATION_NODES = 32
export const MAX_AUTOMATION_TEMPLATE_LENGTH = 4096
export {
	MAX_AUTOMATION_STORED_OUTPUT_BYTES,
	MAX_AUTOMATION_CODE_TIMEOUT_SECONDS,
	MAX_AUTOMATION_CODE_OUTPUT_BYTES,
} from "./AutomationCodeLimits.ts"
export const MAX_AUTOMATION_QUESTION_LENGTH = 4096
export const MAX_AUTOMATION_CRITERION_LENGTH = 1024
export const MAX_AUTOMATION_CHOICES = 32
export const MAX_AUTOMATION_SCORE_LEVELS = 10
export const MAX_AUTOMATION_IF_CASES = 16
export const MAX_AUTOMATION_CONDITIONS = 8
export const MAX_AUTOMATION_MODEL_LENGTH = 128
export const MAX_AUTOMATION_DECISION_INPUT_BYTES = 65_536
export const MAX_AUTOMATION_RESULT_LENGTH = 65_536
export const MAX_AUTOMATION_WAIT_SECONDS = 30 * 24 * 60 * 60
export const MAX_AUTOMATION_INLINE_OUTPUT_BYTES = 2048
export const MAX_AUTOMATION_RUN_STORED_BYTES = 8 * 1024 * 1024
export const MAX_AUTOMATION_SCRIPT_INPUT_BYTES = 1024 * 1024
export const MAX_AUTOMATION_HTTP_OUTPUT_BYTES = 2048
export const MAX_AUTOMATION_CODE_LENGTH = 16_384
export const MAX_AUTOMATION_SCRIPT_TIMEOUT_SECONDS = 300
export const MAX_AUTOMATION_SCRIPT_TOOLS = 16
export const MAX_AUTOMATION_CONNECTIONS = 16
export const MAX_AUTOMATION_SCRIPT_CALLS = 16
export const DEFAULT_AUTOMATION_SCRIPT_CALLS = 8
export const MAX_AUTOMATION_EACH_SCRIPT_CALLS = 400
export const MAX_AUTOMATION_SCRIPT_TOOL_OUTPUT_BYTES = 256 * 1024
export const MAX_AUTOMATION_TOOL_OUTPUT_BYTES = 2048
export const MAX_AUTOMATION_EACH_ITEMS = 50
export const MAX_AUTOMATION_TRANSFORM_FIELDS = 16
export const MAX_AUTOMATION_EACH_CONCURRENCY = 8
/** The most items one batch step spreads over sessions. */
export const MAX_AUTOMATION_BATCH_ITEMS = 5000
/** The most sessions one batch step keeps running at once. */
export const MAX_AUTOMATION_BATCH_CONCURRENCY = 50
/** The longest JSON value, as text, that a batch item with an output schema may answer. */
export const MAX_BATCH_ITEM_JSON_LENGTH = 16_384
/** Items one batch run request takes. */
export const MAX_BATCH_RUN_ITEMS = 1000
/** How many sessions a batch step keeps running at once when it does not say. */
export const DEFAULT_AUTOMATION_BATCH_CONCURRENCY = 10
export const MAX_AUTOMATION_PARALLEL_BRANCHES = 8
export const MAX_AUTOMATION_EACH_OUTPUT_BYTES = 1024 * 1024
export const MAX_AUTOMATION_RUN_STEPS = 100
export const MAX_AUTOMATION_LOOP_ATTEMPTS = 10
export const MAX_AUTOMATION_CHILD_DEPTH = 3
export const MAX_AUTOMATION_INFLIGHT_RUNS = 50
export const MAX_AUTOMATION_CRITERIA = 16
export const MAX_WORKFLOW_AGENT_OUTPUT_LENGTH = 2048
export const MAX_WORKFLOW_AGENT_TIMEOUT_SECONDS = 86_400

export const AutomationTarget = Schema.NullOr(AutomationNodeId)
export type AutomationTarget = typeof AutomationTarget.Type

export const AutomationTemplate = Schema.String.check(
	Schema.isMaxLength(MAX_AUTOMATION_TEMPLATE_LENGTH),
)

const AutomationQuestionText = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_AUTOMATION_QUESTION_LENGTH),
)
const AutomationCriterion = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_AUTOMATION_CRITERION_LENGTH),
)
const AutomationSureAt = Schema.Finite.check(
	Schema.isGreaterThanOrEqualTo(0.5),
	Schema.isLessThanOrEqualTo(1),
)
const AutomationChoiceSureAt = Schema.Finite.check(
	Schema.isGreaterThan(0),
	Schema.isLessThanOrEqualTo(1),
)

export const AutomationQuestion = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("yes_no"),
		ask: AutomationQuestionText,
		yes: Schema.optionalKey(AutomationCriterion),
		no: Schema.optionalKey(AutomationCriterion),
		sure_at: Schema.optionalKey(AutomationSureAt),
	}),
	Schema.Struct({
		type: Schema.Literal("choose"),
		ask: AutomationQuestionText,
		options: Schema.Record(AutomationNodeId, AutomationCriterion),
		sure_at: Schema.optionalKey(AutomationChoiceSureAt),
	}),
	Schema.Struct({
		type: Schema.Literal("score"),
		ask: AutomationQuestionText,
		levels: Schema.Array(AutomationCriterion).check(
			Schema.isMinLength(2),
			Schema.isMaxLength(MAX_AUTOMATION_SCORE_LEVELS),
		),
		pass_at: PositiveInt,
		sure_at: Schema.optionalKey(AutomationSureAt),
	}),
]).annotate({ identifier: "AutomationQuestion" })
export type AutomationQuestion = typeof AutomationQuestion.Type

/** Most questions one decisions request may ask. */
export const MAX_DECISIONS_PER_REQUEST = 20

export const DecisionAnswer = Schema.Struct({
	answer: Schema.String.annotate({
		description:
			'The answer: "yes" or "no", an option name, "pass" or "fail", or "unsure" when no answer reaches the question\'s sure_at.',
	}),
	probability: Schema.Finite.annotate({
		description: "How likely the answer is, from 0 to 1, as a decide node's probability.",
	}),
	probabilities: Schema.Record(Schema.String, Schema.Finite).annotate({
		description: "The probability of each possible answer.",
	}),
	input_tokens: Schema.NullOr(NonNegativeInt).annotate({
		description: "Tokens the decision model read, or null when it did not say.",
	}),
}).annotate({ identifier: "DecisionAnswer" })
export type DecisionAnswer = typeof DecisionAnswer.Type

export const DecisionsResponse = Schema.Struct({
	type: Schema.Literal("decision_list"),
	model: Schema.String,
	decisions: Schema.Array(DecisionAnswer),
}).annotate({ identifier: "DecisionsResponse" })
export type DecisionsResponse = typeof DecisionsResponse.Type

export const AutomationComparison = Schema.Struct({
	value: AutomationTemplate,
	op: Schema.Literals(["equals", "not_equals", "contains", "exists", "gt", "gte", "lt", "lte"]),
	to: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
})
export type AutomationComparison = typeof AutomationComparison.Type

const AutomationComparisons = Schema.Array(AutomationComparison).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_AUTOMATION_CONDITIONS),
)

export const AutomationCondition = Schema.Union([
	Schema.Struct({ all: AutomationComparisons }),
	Schema.Struct({ any: AutomationComparisons }),
]).annotate({ identifier: "AutomationCondition" })
export type AutomationCondition = typeof AutomationCondition.Type

export const AutomationHttpMethod = Schema.Literals([
	"GET",
	"HEAD",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
])

export const AutomationGuard = Schema.Struct({
	ask: AutomationQuestionText,
	sure_at: Schema.optionalKey(AutomationChoiceSureAt),
	provider_credential_id: Schema.optionalKey(ProviderCredentialId),
})
export type AutomationGuard = typeof AutomationGuard.Type

export const AutomationCriteriaArtifactSource = Schema.Struct({
	type: Schema.Literal("artifact"),
	artifact_id: ResourceId,
	path: AutomationTemplate,
	revision_prompt: MessageText,
}).annotate({
	description:
		"Judge the current version of this Artifact path and send the configured prompt when revision is needed.",
})

export const AutomationCriteria = Schema.Struct({
	checks: Schema.Array(
		Schema.Struct({ name: AutomationNodeId, ask: AutomationQuestionText }),
	).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_AUTOMATION_CRITERIA),
		Schema.makeFilter(
			(checks) =>
				new Set(checks.map(({ name }) => name)).size === checks.length ||
				"Criteria names must be unique.",
		),
	),
	max_attempts: Schema.optionalKey(
		PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_CRITERIA_ATTEMPTS)),
	),
	on_unsure: Schema.optionalKey(Schema.Literals(["accept", "revise"])),
	sure_at: Schema.optionalKey(AutomationSureAt),
	provider_credential_id: Schema.optionalKey(ProviderCredentialId),
	source: Schema.optionalKey(AutomationCriteriaArtifactSource),
}).annotate({ identifier: "AutomationCriteria" })
export type AutomationCriteria = typeof AutomationCriteria.Type

const AutomationActionExits = Schema.Struct({
	out: AutomationTarget,
	error: AutomationTarget,
	refused: Schema.optionalKey(AutomationTarget),
})

export const AutomationActionRetry = Schema.Struct({
	max_attempts: PositiveInt.check(Schema.isBetween({ minimum: 2, maximum: 3 })),
	backoff_seconds: PositiveInt.check(Schema.isLessThanOrEqualTo(30)),
}).annotate({ identifier: "AutomationActionRetry" })
export type AutomationActionRetry = typeof AutomationActionRetry.Type

export const AutomationHttpNode = Schema.Struct({
	type: Schema.Literal("http"),
	method: AutomationHttpMethod,
	url: AutomationTemplate,
	headers: Schema.optionalKey(
		Schema.Record(
			Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9!#$%&'*+.^_\u0060|~-]{1,64}$/u)),
			AutomationTemplate,
		),
	),
	body: Schema.optionalKey(AutomationTemplate),
	credential: AutomationCredential,
	retry: Schema.optionalKey(AutomationActionRetry),
	guard: Schema.optionalKey(AutomationGuard),
	then: AutomationActionExits,
}).annotate({ identifier: "AutomationHttpNode" })
export type AutomationHttpNode = typeof AutomationHttpNode.Type

const McpWorkflowTarget = Schema.Struct({
	type: Schema.Literal("mcp"),
	url: StoredBaseUrl,
	name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
})
const OpenApiWorkflowTarget = Schema.Struct({
	type: Schema.Literal("openapi"),
	url: StoredBaseUrl,
	operation: OpenApiOperation,
})

export const ResolvedAutomationToolTarget = Schema.Union([
	McpWorkflowTarget,
	OpenApiWorkflowTarget,
]).annotate({ identifier: "AutomationToolTarget" })
const WorkflowConnectionReference = Schema.String.check(
	Schema.isPattern(/^connection:[a-z][a-z0-9_]{0,39}$/u, { expected: "connection:<name>" }),
).annotate({
	description:
		"Reference to a server declared in the workflow's connections, such as connection:tracker.",
})
export const WorkflowToolUrl = Schema.Union([OpenApiBaseUrl, WorkflowConnectionReference])
const StoredWorkflowToolUrl = Schema.Union([StoredBaseUrl, WorkflowConnectionReference])
export const AutomationToolTarget = Schema.Union([
	Schema.Struct({ ...McpWorkflowTarget.fields, url: StoredWorkflowToolUrl }),
	Schema.Struct({ ...OpenApiWorkflowTarget.fields, url: StoredWorkflowToolUrl }),
]).annotate({ identifier: "AutomationToolTarget" })

export const AutomationArgumentType = Schema.Literals([
	"array",
	"boolean",
	"integer",
	"null",
	"number",
	"object",
	"string",
])

export const matchesAutomationArgumentTypes = (
	value: Schema.Json,
	types: ReadonlyArray<typeof AutomationArgumentType.Type>,
): boolean => {
	const valueType = value === null ? "null" : Array.isArray(value) ? "array" : typeof value
	return (
		types.length === 0 ||
		types.some(
			(type) =>
				type === valueType ||
				(type === "integer" && typeof value === "number" && Number.isInteger(value)),
		)
	)
}

export const AutomationToolNode = Schema.Struct({
	type: Schema.Literal("tool"),
	target: AutomationToolTarget,
	vault_id: ResourceId,
	credential_id: ResourceId,
	arguments: Schema.JsonObject,
	argument_fields: Schema.optionalKey(
		Schema.Record(
			Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
			Schema.Array(AutomationArgumentType).check(Schema.isMaxLength(7)),
		)
			.check(Schema.isMaxProperties(32))
			.annotate({
				description:
					"Saved MCP field types for sample mapping. An empty type list accepts any sample type.",
			}),
	),
	idempotent: Schema.optionalKey(Schema.Boolean),
	retry: Schema.optionalKey(AutomationActionRetry),
	guard: Schema.optionalKey(AutomationGuard),
	then: AutomationActionExits,
}).annotate({ identifier: "AutomationToolNode" })
export type AutomationToolNode = typeof AutomationToolNode.Type

const previewItem = Schema.optionalKey(Schema.Struct({ number: PositiveInt, count: PositiveInt }))

export const AutomationHttpPreview = Schema.Struct({
	method: Schema.Union([AutomationHttpMethod, Schema.Literal("OPTIONS")]),
	url: Schema.String,
	header_names: Schema.Array(Schema.String),
	body: Schema.NullOr(Schema.String),
	item: previewItem,
}).annotate({
	identifier: "AutomationHttpPreview",
	description:
		"The rendered HTTP request before Vault credentials are applied. Only header names are included.",
})
export type AutomationHttpPreview = typeof AutomationHttpPreview.Type

export const AutomationToolPreview = Schema.Struct({
	type: Schema.Literal("tool"),
	node: AutomationNodeId,
	name: Schema.String,
	item: previewItem,
	arguments: Schema.NullOr(Schema.JsonObject).annotate({
		description: "Resolved tool arguments. Null when they exceed the tool input limit.",
	}),
}).annotate({ identifier: "AutomationToolPreview" })
export type AutomationToolPreview = typeof AutomationToolPreview.Type

const AutomationScriptTool = Schema.Struct({
	target: AutomationToolTarget,
	vault_id: ResourceId,
	credential_id: ResourceId,
	idempotent: Schema.optionalKey(
		Schema.Boolean.annotate({
			description: "Allow repeating the call only if the operation is safe to repeat.",
		}),
	),
	retry: Schema.optionalKey(AutomationActionRetry),
})

export const AutomationScriptTools = Schema.Record(
	AutomationScriptToolName,
	AutomationScriptTool,
).check(Schema.isMaxProperties(MAX_AUTOMATION_SCRIPT_TOOLS))
export const ResolvedAutomationScriptTools = Schema.Record(
	AutomationScriptToolName,
	AutomationScriptTool.mapFields((fields) => ({ ...fields, target: ResolvedAutomationToolTarget })),
).check(Schema.isMaxProperties(MAX_AUTOMATION_SCRIPT_TOOLS))

export const AutomationScriptCallLimit = PositiveInt.check(
	Schema.isLessThanOrEqualTo(MAX_AUTOMATION_SCRIPT_CALLS),
)

const AutomationCodeNode = Schema.Struct({
	type: Schema.Literal("code"),
	script: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_AUTOMATION_CODE_LENGTH),
	),
	timeout: Schema.optionalKey(
		PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_SCRIPT_TIMEOUT_SECONDS)),
	),
	tools: Schema.optionalKey(AutomationScriptTools),
	max_calls: Schema.optionalKey(AutomationScriptCallLimit),
	guard: Schema.optionalKey(AutomationGuard),
	then: AutomationActionExits,
})

export const AutomationWorkflowUsage = Schema.Struct({
	metered_runs: NonNegativeInt,
	steps: NonNegativeInt,
	tool_calls: NonNegativeInt,
}).annotate({
	identifier: "AutomationWorkflowUsage",
	description:
		"Recorded steps and workflow tool invocations across settled runs since workflow metering started.",
})
export type AutomationWorkflowUsage = typeof AutomationWorkflowUsage.Type

/** How an automation run ended. */
export const AutomationLastRunOutcome = Schema.Literals(["succeeded", "failed", "cancelled"])
export type AutomationLastRunOutcome = typeof AutomationLastRunOutcome.Type

export const AutomationSnapshot = Schema.Struct({
	id: AutomationId,
	type: Schema.Literal("automation"),
	creator_session_id: Schema.optionalKey(SessionId).annotate({
		description: "The Session that created this scheduled follow-up.",
	}),
	name: AutomationName,
	description: Schema.NullOr(AutomationDescription),
	agent_id: Schema.NullOr(ResourceId),
	agent_version: Schema.NullOr(PositiveInt),
	environment_id: Schema.NullOr(ResourceId),
	text: Schema.NullOr(MessageText),
	schedule: Schema.NullOr(AutomationSchedule),
	status: Schema.Literals(["active", "paused", "archived"]),
	pause_reason: Schema.NullOr(Schema.String),
	runs: NonNegativeInt,
	activation: NonNegativeInt,
	revision: PositiveInt,
	upcoming: Schema.Array(NonNegativeInt),
	last_run_at: Schema.NullOr(Schema.DateTimeUtc),
	metadata: ResourceMetadata,
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
	archived_at: Schema.NullOr(Schema.DateTimeUtc),
})
export type AutomationSnapshot = typeof AutomationSnapshot.Type

import {
	MAX_QUERY_INTEGER,
	MAX_AGENT_SYSTEM_LENGTH,
	MAX_ARTIFACT_CONTENT_TYPE_LENGTH,
	MAX_ARTIFACT_FILES,
	MAX_ARTIFACT_NAME_LENGTH,
	MAX_ARTIFACT_PATH_LENGTH,
	MAX_FILE_NAME_LENGTH,
	MAX_INLINE_TOTAL_BYTES,
	IMAGE_MEDIA_TYPES,
	MAX_MESSAGE_TEXT_LENGTH,
	MAX_SESSION_VAULTS,
	MAX_MACHINE_CREDENTIALS,
	MAX_TITLE_LENGTH as TITLE_LENGTH_LIMIT,
	MAX_DENY_MESSAGE_LENGTH as DENY_MESSAGE_LENGTH_LIMIT,
	MAX_TOOL_CALLS_PER_TURN,
	MAX_WORKSPACE_RUNNING_SESSIONS,
	MAX_EVENT_ARCHIVE_AFTER_TURNS,
	WORKSPACE_REQUESTS_PER_MINUTE,
	MAX_AUTOMATION_ID_LENGTH,
	MAX_WORKSPACE_ID_LENGTH,
} from "./Limits.ts"

export {
	MAX_AUTOMATION_ID_LENGTH,
	MAX_WORKSPACE_ID_LENGTH,
	MAX_AGENT_SYSTEM_LENGTH,
	MAX_ARTIFACT_CONTENT_TYPE_LENGTH,
	MAX_ARTIFACT_FILES,
	MAX_ARTIFACT_FILE_BYTES,
	MAX_ARTIFACT_NAME_LENGTH,
	MAX_ARTIFACT_PATH_LENGTH,
	MAX_ARTIFACT_TOTAL_BYTES,
	MAX_FILE_BYTES,
	MAX_FILE_NAME_LENGTH,
	MAX_INLINE_FILE_BYTES,
	MAX_INLINE_TOTAL_BYTES,
	MAX_MACHINE_CREDENTIALS,
} from "./Limits.ts"

const JSON_ESCAPE_ALLOWANCE = 3
export const MAX_ARTIFACT_BODY_BYTES =
	MAX_INLINE_TOTAL_BYTES * JSON_ESCAPE_ALLOWANCE +
	MAX_ARTIFACT_FILES * (MAX_ARTIFACT_PATH_LENGTH * 6 + 512) +
	16 * 1024

export const ArtifactId = Schema.String.check(Schema.isMinLength(1)).pipe(
	Schema.brand("ArtifactId"),
)
export type ArtifactId = typeof ArtifactId.Type

export const ArtifactName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxCodePoints(MAX_ARTIFACT_NAME_LENGTH),
)

const PATH_EXPECTED = "a relative path without a leading /, empty segments, . or .."

export const ArtifactPath = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxCodePoints(MAX_ARTIFACT_PATH_LENGTH),
	Schema.makeFilter((path) => (path.isWellFormed() ? undefined : "Expected well-formed Unicode")),
	Schema.isPattern(ARTIFACT_PATH, { expected: PATH_EXPECTED }),
)
export type ArtifactPath = typeof ArtifactPath.Type

export const ArtifactContentType = Schema.String.check(
	Schema.isMinCodePoints(3),
	Schema.isMaxCodePoints(MAX_ARTIFACT_CONTENT_TYPE_LENGTH),
	Schema.isPattern(
		/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*(?:; ?[ -~]+)?$/u,
		{ expected: "a media type such as text/html" },
	),
)

export const Sha256Hex = Schema.String.check(
	Schema.isPattern(/^[0-9a-f]{64}$/u, { expected: "64 lowercase hexadecimal characters" }),
)

export const FileId = Schema.String.check(Schema.isMinLength(1)).pipe(Schema.brand("FileId"))
export type FileId = typeof FileId.Type

export const FileName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxCodePoints(MAX_FILE_NAME_LENGTH),
	Schema.makeFilter((name) => (name.isWellFormed() ? undefined : "Expected well-formed Unicode")),
	Schema.isPattern(ARTIFACT_FILE_NAME, {
		expected: String.raw`a file name without /, \ or control characters, not . or ..`,
	}),
)
export type FileName = typeof FileName.Type

export const ArtifactFileInput = Schema.Struct({
	path: ArtifactPath.annotate({
		description: "Relative path inside the artifact, for example index.html or assets/app.js",
	}),
	content: Schema.String.annotate({
		description: "File content: text, or base64 when encoding is base64",
	}),
	encoding: Schema.optionalKey(
		Schema.Literals(["utf8", "base64"]).annotate({
			description: "How content is encoded (default utf8)",
		}),
	),
	content_type: Schema.optionalKey(
		ArtifactContentType.annotate({
			description: "Media type; inferred from the path extension when omitted",
		}),
	),
})
export type ArtifactFileInput = typeof ArtifactFileInput.Type

export const ArtifactFromFileInput = Schema.Struct({
	path: ArtifactPath.annotate({
		description: "Relative path inside the artifact, for example index.html or assets/app.js",
	}),
	file_id: FileId.annotate({
		description:
			"A file uploaded with POST /v1/files, or saved from a session's outputs. The artifact keeps its own copy of the bytes, so deleting the file later does not change the version",
	}),
	content_type: Schema.optionalKey(
		ArtifactContentType.annotate({
			description: "Media type; the file's own when omitted",
		}),
	),
})
export type ArtifactFromFileInput = typeof ArtifactFromFileInput.Type

export const ArtifactNewFileInput = Schema.Union([ArtifactFileInput, ArtifactFromFileInput])
export type ArtifactNewFileInput = typeof ArtifactNewFileInput.Type

export const ArtifactFilesInput = Schema.Array(ArtifactNewFileInput).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_ARTIFACT_FILES),
)

export const ArtifactKeptFileInput = Schema.Struct({
	path: ArtifactPath.annotate({
		description: "Relative path inside the artifact, for example index.html or assets/app.js",
	}),
	sha256: Sha256Hex.annotate({
		description:
			"sha256 of a file in the version being replaced, to keep it without sending it again",
	}),
	content_type: Schema.optionalKey(
		ArtifactContentType.annotate({
			description: "Media type; inferred from the path extension when omitted",
		}),
	),
})
export type ArtifactKeptFileInput = typeof ArtifactKeptFileInput.Type

export const ArtifactVersionFileInput = Schema.Union([
	ArtifactFileInput,
	ArtifactFromFileInput,
	ArtifactKeptFileInput,
])
export type ArtifactVersionFileInput = typeof ArtifactVersionFileInput.Type

export const ArtifactVersionFilesInput = Schema.Array(ArtifactVersionFileInput).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_ARTIFACT_FILES),
)

export const ArtifactFile = Schema.Struct({
	path: ArtifactPath,
	sha256: Sha256Hex,
	size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	content_type: Schema.String,
})
export type ArtifactFile = typeof ArtifactFile.Type

export const MAX_WEBHOOK_ID_LENGTH = 128
export const MAX_WEBHOOK_EVENT_ID_LENGTH = 320
export const MAX_WEBHOOK_URL_LENGTH = 2048
export const MAX_WEBHOOK_DESCRIPTION_LENGTH = 1024
export const MAX_WEBHOOK_EVENT_TYPES = 64

export const WebhookId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_WEBHOOK_ID_LENGTH),
	SinglePathSegmentCheck,
).pipe(Schema.brand("WebhookId"))
export type WebhookId = typeof WebhookId.Type

export const WebhookDeliveryId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_WEBHOOK_ID_LENGTH),
	SinglePathSegmentCheck,
).pipe(Schema.brand("WebhookDeliveryId"))
export type WebhookDeliveryId = typeof WebhookDeliveryId.Type

export const WebhookEventId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_WEBHOOK_EVENT_ID_LENGTH),
).pipe(Schema.brand("WebhookEventId"))
export type WebhookEventId = typeof WebhookEventId.Type

export const WebhookUrl = Schema.String.check(
	Schema.isMinLength(8),
	Schema.isMaxCodePoints(MAX_WEBHOOK_URL_LENGTH),
)

export const WebhookDescription = Schema.String.check(
	Schema.isMaxCodePoints(MAX_WEBHOOK_DESCRIPTION_LENGTH),
)

export { WEBHOOK_EVENT_TYPES }

export const WebhookEventType = Schema.Literals(WEBHOOK_EVENT_TYPES)
export type WebhookEventType = typeof WebhookEventType.Type

export const WebhookEventSubscription = Schema.Union([
	Schema.Literals(["*", ...WEBHOOK_EVENT_TYPES]),
	SessionStatusIdle,
	SessionStatusRunning,
])
export type WebhookEventSubscription = typeof WebhookEventSubscription.Type

export const MAX_WEBHOOK_FILTER_IDS = 50

const webhookFilterIds = <S extends Schema.Top>(id: S, what: string) =>
	Schema.Array(id)
		.check(Schema.isMaxLength(MAX_WEBHOOK_FILTER_IDS))
		.annotate({
			description: `Only events of these ${what} reach the endpoint (at most ${MAX_WEBHOOK_FILTER_IDS}). Left out or empty, ${what} do not limit it.`,
		})

/**
 * Limits an endpoint to the events of some agents, sessions and automations. An event must match every list that
 * is set: an agent's own events, and the events of its sessions, match its id in agent_ids; an event that has no
 * agent, session or automation does not match a list of them.
 */
export const WebhookFilters = Schema.Struct({
	agent_ids: Schema.optionalKey(webhookFilterIds(AgentId, "agents")),
	session_ids: Schema.optionalKey(webhookFilterIds(SessionId, "sessions")),
	automation_ids: Schema.optionalKey(webhookFilterIds(AutomationId, "automations")),
})
export type WebhookFilters = typeof WebhookFilters.Type

export const WebhookEndpointStatus = Schema.Literals([
	"active",
	"paused",
	"disabled_redirect",
	"disabled_sustained_failure",
	"deleted",
])
export type WebhookEndpointStatus = typeof WebhookEndpointStatus.Type

export const WebhookDeliveryStatus = Schema.Literals(["pending", "succeeded", "failed", "skipped"])
export type WebhookDeliveryStatus = typeof WebhookDeliveryStatus.Type

export const WebhookDeliveryOutcome = Schema.Literals([
	"http_2xx",
	"http_redirect",
	"http_4xx",
	"http_5xx",
	"timeout",
	"network_error",
	"invalid_destination",
])
export type WebhookDeliveryOutcome = typeof WebhookDeliveryOutcome.Type

export const MAX_VAULT_DISPLAY_NAME_LENGTH = 255
export const MAX_CREDENTIAL_DISPLAY_NAME_LENGTH = 255
export const MAX_CREDENTIAL_SECRET_LENGTH = 16_384
export const MAX_VAULT_CREDENTIALS = 20

export const CredentialId = Schema.String.check(Schema.isMinLength(1), SinglePathSegmentCheck).pipe(
	Schema.brand("CredentialId"),
)
export type CredentialId = typeof CredentialId.Type

export const VaultDisplayName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxCodePoints(MAX_VAULT_DISPLAY_NAME_LENGTH),
)
export const CredentialDisplayName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxCodePoints(MAX_CREDENTIAL_DISPLAY_NAME_LENGTH),
)
export const CredentialAuth = Schema.Struct({
	type: Schema.Literal("static_secret"),
	scope: Schema.Union([
		Schema.Struct({ match: Schema.Literal("exact"), targets: Schema.Tuple([McpServerUrl]) }),
		Schema.Struct({ match: Schema.Literal("prefix"), targets: CredentialTargets }),
	]),
	send: CredentialSend,
})
export type CredentialAuth = typeof CredentialAuth.Type

export const MIN_CREDENTIAL_SECRET_LENGTH = 8

export const CredentialSecret = secretText(
	[
		{
			accepts: (value) => value.length >= MIN_CREDENTIAL_SECRET_LENGTH,
			message: `A credential token has at least ${MIN_CREDENTIAL_SECRET_LENGTH} characters.`,
			jsonSchema: { minLength: MIN_CREDENTIAL_SECRET_LENGTH },
		},
		{
			accepts: (value) => value.length <= MAX_CREDENTIAL_SECRET_LENGTH,
			message: `A credential token has at most ${MAX_CREDENTIAL_SECRET_LENGTH} characters.`,
			jsonSchema: { maxLength: MAX_CREDENTIAL_SECRET_LENGTH },
		},
		{
			accepts: (value) => /^[!-~]*$/u.test(value),
			message:
				"A credential token has only visible ASCII characters, with no spaces or line breaks.",
			jsonSchema: { pattern: "^[!-~]+$" },
		},
	],
	{
		description: `${MIN_CREDENTIAL_SECRET_LENGTH} to ${MAX_CREDENTIAL_SECRET_LENGTH} visible ASCII characters, with no spaces or line breaks`,
	},
)
export type CredentialSecret = typeof CredentialSecret.Type

export const ProviderWireFormat = Schema.Literals([
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
])
export type ProviderWireFormat = typeof ProviderWireFormat.Type

export const ProviderCredential = Schema.Struct({
	id: ProviderCredentialId,
	type: Schema.Literal("provider_credential"),
	provider: ProviderCredentialProvider,
	display_name: CredentialDisplayName,
	source: Schema.Literals(["curated", "indexed", "custom"]).annotate({
		description:
			"Where the provider's address comes from: curated for a provider Checkfu defines, indexed for one taken from the provider index when the key was saved, custom for one the workspace described",
	}),
	base_url: Schema.NullOr(Schema.String).annotate({
		description:
			"Address saved with an indexed or custom provider's key. The key is sent nowhere else. Null for a curated provider.",
	}),
	format: Schema.NullOr(ProviderWireFormat).annotate({
		description:
			"Inference format an indexed or custom provider is called with. Null for a curated provider.",
	}),
	metadata: ResourceMetadata,
	created_at: Schema.String.annotate({ format: "date-time" }),
	updated_at: Schema.String.annotate({ format: "date-time" }),
}).annotate({ identifier: "ProviderCredential" })
export type ProviderCredential = typeof ProviderCredential.Type

export const ProviderCredentialDeleted = Schema.Struct({
	id: ProviderCredentialId,
	type: Schema.Literal("provider_credential_deleted"),
})
export type ProviderCredentialDeleted = typeof ProviderCredentialDeleted.Type

export const OAuthClientId = Schema.String.check(
	Schema.isPattern(/^oac_[0-9a-f]{32}$/u, { expected: "an OAuth client ID (oac_...)" }),
)
export type OAuthClientId = typeof OAuthClientId.Type

export const OAuthClientService = Schema.String.check(
	Schema.isPattern(/^[a-z][a-z0-9_-]{0,79}$/u, { expected: "a catalog entry ID such as github" }),
).annotate({ description: "Catalog entry ID of the service, such as github" })

export const OAuthClientSettings = Schema.Record(
	Schema.String.check(
		Schema.isPattern(/^[a-z][a-z0-9_-]{0,79}$/u, { expected: "a setting name such as host" }),
	),
	Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
)
	.check(Schema.isMaxProperties(16))
	.annotate({
		description:
			"The catalog entry's settings the service's OAuth addresses are built from, such as host",
	})

export const OAuthClientScopes = Schema.Array(
	Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(256),
		Schema.isPattern(/^[!#-+\--[\]-~]+$/u, { expected: "a scope without spaces, quotes or \\" }),
	),
)
	.check(Schema.isMaxLength(100))
	.annotate({ description: "Scopes to request. Null requests the service's default scopes." })

/** Why the last connect page sign-in with an OAuth client did not finish. */
export const OAuthSignInFailure = Schema.Struct({
	reason: Schema.Literals([
		"authorization_refused",
		"token_refused",
		"service_unavailable",
		"unusable_answer",
	]).annotate({
		description:
			"authorization_refused: the service sent the person back with an error, such as for a scope it does not know. token_refused: the service answered the code exchange with an error, most often for a wrong client secret. service_unavailable: no answer, or status 408, 429 or 5xx. unusable_answer: an answer without tokens Checkfu can use.",
	}),
	at: Schema.String.annotate({ format: "date-time" }),
})
export type OAuthSignInFailure = typeof OAuthSignInFailure.Type

export const OAuthClient = Schema.Struct({
	id: OAuthClientId,
	type: Schema.Literal("oauth_client"),
	service: OAuthClientService,
	client_id: Schema.String,
	settings: Schema.Record(Schema.String, Schema.String),
	scopes: Schema.NullOr(Schema.Array(Schema.String)),
	display_name: Schema.NullOr(Schema.String),
	redirect_uri: Schema.String.annotate({
		description:
			"The callback address to register with the service for this client. The connect page sends end users back here.",
	}),
	metadata: ResourceMetadata,
	created_at: Schema.String.annotate({ format: "date-time" }),
	updated_at: Schema.String.annotate({ format: "date-time" }),
	last_sign_in_failure: Schema.NullOr(OAuthSignInFailure)
		.annotate({
			description:
				"Why the last sign-in with this client failed. Null after a sign-in succeeds or after its client ID, client secret, settings or scopes are updated. A person who denies access is not a failure.",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
}).annotate({ identifier: "OAuthClient" })
export type OAuthClient = typeof OAuthClient.Type

export const OAuthClientDeleted = Schema.Struct({
	id: OAuthClientId,
	type: Schema.Literal("oauth_client_deleted"),
})
export type OAuthClientDeleted = typeof OAuthClientDeleted.Type

export const CredentialCustody = Schema.Literals(["storing", "held", "erasing", "erased"]).annotate(
	{
		description:
			"Where the secret stands: storing until its storage confirms the secret, held while the credential is active, erasing once it is archived or deleted, erased once its storage confirmed the secret is gone",
	},
)
export type CredentialCustody = typeof CredentialCustody.Type

export const VaultCustody = Schema.Struct({
	storing: NonNegativeInt.annotate({
		description: "Active credentials whose secrets are not yet confirmed stored",
	}),
	held: NonNegativeInt.annotate({ description: "Active credentials whose secrets are held" }),
	erasing: NonNegativeInt.annotate({
		description: "Archived or deleted credentials whose secrets are not yet confirmed erased",
	}),
})
export type VaultCustody = typeof VaultCustody.Type

export const VaultSnapshot = Schema.Struct({
	id: VaultId,
	type: Schema.Literal("vault"),
	display_name: NonEmptyString,
	metadata: ResourceMetadata,
	custody: VaultCustody,
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
	archived_at: Schema.NullOr(Schema.DateTimeUtc),
})
export type VaultSnapshot = typeof VaultSnapshot.Type

export const CredentialSnapshot = Schema.Struct({
	id: CredentialId,
	type: Schema.Literal("vault_credential"),
	vault_id: VaultId,
	auth: CredentialAuth,
	display_name: Schema.NullOr(Schema.String),
	metadata: ResourceMetadata,
	custody: CredentialCustody,
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
	archived_at: Schema.NullOr(Schema.DateTimeUtc),
})
export type CredentialSnapshot = typeof CredentialSnapshot.Type

export { ABSOLUTE_MOUNT_PATH as ABSOLUTE_PATH } from "./PathSegment.ts"

export const MemoryStoreId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
).pipe(Schema.brand("MemoryStoreId"))
export type MemoryStoreId = typeof MemoryStoreId.Type

export const MemoryId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_IDENTIFIER_LENGTH),
).pipe(Schema.brand("MemoryId"))
export type MemoryId = typeof MemoryId.Type

export const MAX_MEMORIES_PER_STORE = 1000
export const MAX_MEMORY_CONTENT_BYTES = 100_000
export const MAX_MEMORY_STORE_NAME_LENGTH = 256
export const MAX_MEMORY_STORE_DESCRIPTION_LENGTH = 1024

export const MemoryStoreName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxCodePoints(MAX_MEMORY_STORE_NAME_LENGTH),
)
export const MemoryStoreDescription = Schema.String.check(
	Schema.isMaxCodePoints(MAX_MEMORY_STORE_DESCRIPTION_LENGTH),
)

export const RecordedMemoryPath = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MEMORY_PATH_LENGTH),
)
export const RecordedSha256 = Schema.String.check(Schema.isMinLength(64), Schema.isMaxLength(64))

const isWellFormedText = Schema.makeFilter((text: string) => text.isWellFormed(), {
	expected: "well-formed Unicode text (no unpaired surrogates)",
})

export const MemoryContent = Schema.String.check(
	isWellFormedText,
	Schema.isMaxLength(MAX_MEMORY_CONTENT_BYTES),
)

export const ContentSha256 = Schema.String.check(
	Schema.isPattern(/^[0-9a-f]{64}$/u, { expected: "64 lowercase hexadecimal characters" }),
)

export const MemorySize = NonNegativeInt.check(Schema.isLessThanOrEqualTo(MAX_MEMORY_CONTENT_BYTES))

export const MemoryOperation = Schema.Literals(["created", "modified"])

export const WritePrecondition = Schema.Union([
	Schema.Struct({ type: Schema.Literal("none") }),
	Schema.Struct({ type: Schema.Literal("absent") }),
	Schema.Struct({ type: Schema.Literal("present") }),
	Schema.Struct({ type: Schema.Literal("content_sha256"), content_sha256: RecordedSha256 }),
])
export type WritePrecondition = typeof WritePrecondition.Type

export const MemoryStoreSnapshot = Schema.Struct({
	id: MemoryStoreId,
	type: Schema.Literal("memory_store"),
	name: MemoryStoreName,
	description: MemoryStoreDescription,
	memory_count: Schema.optionalKey(
		NonNegativeInt.annotate({
			description: `How many memories the store holds now, at most ${MAX_MEMORIES_PER_STORE}. Missing when reading an older server.`,
		}),
	),
	metadata: ResourceMetadata,
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
	archived_at: Schema.NullOr(Schema.DateTimeUtc),
})
export type MemoryStoreSnapshot = typeof MemoryStoreSnapshot.Type

export const MemorySnapshot = Schema.Struct({
	id: MemoryId,
	type: Schema.Literal("memory"),
	memory_store_id: MemoryStoreId,
	path: RecordedMemoryPath,
	content: MemoryContent,
	content_sha256: RecordedSha256,
	content_size_bytes: MemorySize,
	version: PositiveInt,
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
})
export type MemorySnapshot = typeof MemorySnapshot.Type

export const MemoryIndexEntry = Schema.Struct({
	id: MemoryId,
	path: RecordedMemoryPath,
	content_sha256: RecordedSha256,
	content_size_bytes: MemorySize,
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
})
export type MemoryIndexEntry = typeof MemoryIndexEntry.Type

export const GitHubRepositoryParams = Schema.Struct({
	type: Schema.Literal("github_repository"),
	url: RepositoryUrlInput,
	authorization_token: Schema.optionalKey(
		RepositoryTokenText.annotate({
			description:
				"GitHub token used to clone and fetch, and to push when access is read_write. Never returned.",
		}),
	),
	access: Schema.optionalKey(
		RepositoryAccess.annotate({
			description:
				"read_write (default) lets the session push with the token. read_only allows clone and fetch.",
		}),
	),
	checkout: Schema.optionalKey(
		RepositoryCheckoutParam.check(
			Schema.makeFilter((checkout) => !namesBranchByRef(checkout), {
				expected: "a branch name without refs/heads/, such as main",
			}),
		),
	),
	depth: Schema.optionalKey(RepositoryCloneDepth),
	sparse_paths: Schema.optionalKey(RepositorySparsePaths),
	mount_path: Schema.optionalKey(
		RepositoryMountPath.annotate({
			description: "Where the repository is cloned. Defaults to /workspace/<repository>.",
		}),
	),
})

export const MemoryStoreParams = Schema.Struct({
	type: Schema.Literal("memory_store"),
	memory_store_id: ResourceId.annotate({ description: "Memory store to mount" }),
	access: Schema.optionalKey(
		MemoryAccess.annotate({
			description: "read_write (default) saves the session's changes; read_only does not",
		}),
	),
	instructions: Schema.optionalKey(
		Schema.NullOr(MemoryInstructions).annotate({
			description: "How this session should use the store. Shown to the agent.",
		}),
	),
})

export const ArtifactMountParams = Schema.Struct({
	type: Schema.Literal("artifact"),
	artifact_id: ResourceId.annotate({ description: "Artifact whose files to mount" }),
	version: Schema.optionalKey(
		PositiveInt.annotate({ description: "Version to mount (default: the current version)" }),
	),
	access: Schema.optionalKey(
		Schema.Literals(["read_only", "read_write"]).annotate({
			description:
				"read_only (default) only mounts the files. read_write also lets the agent save changed files as the artifact's next version with save_artifact. It needs the artifacts:write scope, takes no version, and is refused on an inbound channel.",
		}),
	),
	mount_path: Schema.optionalKey(
		ArtifactPath.check(
			Schema.isMaxCodePoints(MAX_ARTIFACT_MOUNT_NAME_CODE_POINTS),
			Schema.isPattern(/^[^/]+$/u, { expected: "a directory name without /" }),
		).annotate({
			description: `Directory name under ${ARTIFACT_MOUNT_ROOT}. Defaults to a name derived from the artifact's name.`,
		}),
	),
})

const RelativeFileMountPath = ArtifactPath.check(Schema.isMaxLength(MAX_FILE_MOUNT_RELATIVE_LENGTH))

const StoredFileMountParams = Schema.Struct({
	type: Schema.Literal("file").annotate({ description: "Resource kind: always `file`" }),
	file_id: FileId.annotate({
		description: "File to place in the session's uploads directory, read-only",
	}),
	mount_path: Schema.optionalKey(
		RelativeFileMountPath.annotate({
			description: `Path relative to ${FILE_MOUNT_ROOT}, up to ${MAX_FILE_MOUNT_RELATIVE_LENGTH} UTF-16 code units. Defaults to the file's name.`,
		}),
	),
})

const RootedFileMountPath = Schema.String.check(
	Schema.isMinLength(2),
	Schema.isMaxLength(MAX_MOUNT_PATH_LENGTH),
	Schema.isPattern(new RegExp(`^/${ARTIFACT_PATH.source.slice(1)}`, "u"), {
		expected: "a path starting with / without empty segments, . or ..",
	}),
	Schema.makeFilter((path) =>
		isRelativeFileMountPath(filePathWithinUploads(path))
			? undefined
			: "Expected a file path inside the uploads directory",
	),
)

const RequestedFileMountPath = Schema.Union([RelativeFileMountPath, RootedFileMountPath]).annotate({
	eitherForm: `Expected a file path under ${FILE_MOUNT_ROOT}, such as reports/input.csv, of at most ${MAX_ARTIFACT_PATH_LENGTH} characters, without empty segments, . or .. segments, \\ or control characters`,
})

export const FileMountParams = Schema.Struct({
	...StoredFileMountParams.fields,
	mount_path: Schema.optionalKey(
		Schema.NullOr(RequestedFileMountPath).annotate({
			description: `Path under ${FILE_MOUNT_ROOT}, such as /reports/input.csv. Omit it to use the filename, or send null to use the file ID.`,
		}),
	),
}).annotate({
	otherKind:
		"Only files can be added to a session that exists. Repositories and other resources are given when it is created.",
})

export const McpServerCredentialBindings = Schema.Array(
	Schema.Struct({
		mcp_server_name: McpServerName,
		credential_id: CredentialId,
	}),
).check(Schema.isMaxLength(MAX_MCP_SERVERS + MAX_OPENAPI_TOOLSETS))

export const SessionVaultIds = Schema.Array(VaultId).check(Schema.isMaxLength(MAX_SESSION_VAULTS))

export const MachineCredentialRequests = Schema.Array(
	Schema.Struct({
		credential_id: CredentialId,
		env: Schema.optionalKey(MachineCredentialEnv),
	}),
).check(Schema.isMaxLength(MAX_MACHINE_CREDENTIALS))

export const AutomationRepositoryParams = Schema.Struct({
	...Struct.omit(GitHubRepositoryParams.fields, ["authorization_token"]),
	checkout: Schema.optionalKey(RepositoryCheckoutParam),
})

const automationSessionMounts = [
	AutomationRepositoryParams,
	MemoryStoreParams,
	ArtifactMountParams,
	SkillMountParams,
] as const

export const AutomationSessionResource = Schema.Union([
	...automationSessionMounts,
	StoredFileMountParams,
])
export type AutomationSessionResource = typeof AutomationSessionResource.Type

export const AutomationSessionResourceInput = Schema.Union([
	...automationSessionMounts,
	FileMountParams,
])

export const AutomationCustomTools = Schema.Literals(["refuse", "wait"])
export type AutomationCustomTools = typeof AutomationCustomTools.Type

export const AutomationApprovals = Schema.Literals(["refuse", "wait"])
export type AutomationApprovals = typeof AutomationApprovals.Type

export const AutomationSessionInputs = Schema.Struct({
	resources: Schema.Array(AutomationSessionResource).check(
		Schema.isMaxLength(MAX_SESSION_RESOURCES),
	),
	vault_ids: SessionVaultIds,
	mcp_server_credentials: McpServerCredentialBindings,
	machine_credentials: MachineCredentialRequests,
	custom_tools: AutomationCustomTools,
	approvals: AutomationApprovals,
})
export type AutomationSessionInputs = typeof AutomationSessionInputs.Type

const AutomationRepeat = Schema.Struct({
	exit: AutomationNodeId,
	max_attempts: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_LOOP_ATTEMPTS)),
	exhausted: AutomationTarget,
})

export const AutomationAgentNode = Schema.Struct({
	type: Schema.Literal("agent"),
	agent: Schema.optionalKey(
		Schema.Struct({
			type: Schema.Literal("agent"),
			id: ResourceId,
			version: PositiveInt,
		}),
	),
	environment_id: Schema.optionalKey(ResourceId),
	resources: Schema.optionalKey(AutomationSessionInputs.fields.resources),
	vault_ids: Schema.optionalKey(AutomationSessionInputs.fields.vault_ids),
	mcp_server_credentials: Schema.optionalKey(AutomationSessionInputs.fields.mcp_server_credentials),
	machine_credentials: Schema.optionalKey(AutomationSessionInputs.fields.machine_credentials),
	custom_tools: Schema.optionalKey(AutomationSessionInputs.fields.custom_tools),
	approvals: Schema.optionalKey(AutomationSessionInputs.fields.approvals),
	prompt: Schema.optionalKey(AutomationTemplate),
	criteria: Schema.optionalKey(AutomationCriteria),
	timeout: Schema.optionalKey(
		PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_WORKFLOW_AGENT_TIMEOUT_SECONDS)),
	),
	then: Schema.optionalKey(
		Schema.Struct({
			done: AutomationTarget,
			needs_action: AutomationTarget,
			error: AutomationTarget,
			not_met: Schema.optionalKey(AutomationTarget),
		}),
	),
})

const AutomationResourceExits = {
	out: AutomationTarget,
	error: AutomationTarget,
}

const AutomationMemoryNode = {
	type: Schema.Literal("memory"),
	memory_store_id: ResourceId,
	path: AutomationTemplate,
}
const AutomationMemoryPrecondition = Schema.Union([
	Schema.Struct({ type: Schema.Literal("absent") }),
	Schema.Struct({ type: Schema.Literal("content_sha256"), content_sha256: AutomationTemplate }),
])

const AutomationArtifactNode = {
	type: Schema.Literal("artifact"),
	artifact_id: ResourceId,
}

export const AutomationResourceNode = Schema.Union([
	Schema.Struct({
		...AutomationMemoryNode,
		action: Schema.Literal("read"),
		then: Schema.Struct({ ...AutomationResourceExits, missing: AutomationTarget }),
	}),
	Schema.Struct({
		...AutomationMemoryNode,
		action: Schema.Literal("write"),
		content: MemoryContent,
		precondition: AutomationMemoryPrecondition,
		then: Schema.Struct({ ...AutomationResourceExits, conflict: AutomationTarget }),
	}),
	Schema.Struct({
		...AutomationMemoryNode,
		action: Schema.Literal("delete"),
		expected_content_sha256: AutomationTemplate,
		then: Schema.Struct({ ...AutomationResourceExits, conflict: AutomationTarget }),
	}),
	Schema.Struct({
		type: Schema.Literal("file"),
		action: Schema.Literal("read"),
		file_id: ResourceId,
		then: Schema.Struct(AutomationResourceExits),
	}),
	Schema.Struct({
		type: Schema.Literal("file"),
		action: Schema.Literal("write"),
		name: AutomationTemplate,
		mime_type: AutomationTemplate,
		content: Schema.String.check(
			Schema.isMaxLength(MAX_AUTOMATION_STORED_OUTPUT_BYTES),
			isWellFormedText,
		),
		then: Schema.Struct(AutomationResourceExits),
	}),
	Schema.Struct({
		...AutomationArtifactNode,
		action: Schema.Literal("read"),
		version: Schema.optionalKey(PositiveInt),
		path: AutomationTemplate,
		then: Schema.Struct({ ...AutomationResourceExits, missing: AutomationTarget }),
	}),
	Schema.Struct({
		...AutomationArtifactNode,
		action: Schema.Literal("save"),
		expected_version: Schema.Union([PositiveInt, AutomationTemplate]).annotate({
			description:
				"The version this save replaces: a whole number, or a template that resolves to one, such as {{nodes.read.output.version}}.",
		}),
		files: Schema.Array(
			Schema.Struct({
				path: AutomationTemplate,
				content: Schema.String.check(
					Schema.isMaxLength(MAX_AUTOMATION_STORED_OUTPUT_BYTES),
					isWellFormedText,
				),
			}),
		).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
		then: Schema.Struct({ ...AutomationResourceExits, conflict: AutomationTarget }),
	}),
	Schema.Struct({
		type: Schema.Literal("sessions"),
		agent_id: ResourceId,
		limit: PositiveInt.check(Schema.isLessThanOrEqualTo(50)),
		status: Schema.optionalKey(SessionStatus),
		then: Schema.Struct({ ...AutomationResourceExits, none: AutomationTarget }),
	}),
	Schema.Struct({
		type: Schema.Literal("message"),
		session_id: ResourceId,
		text: MessageText,
		then: Schema.Struct(AutomationResourceExits),
	}),
])
export type AutomationResourceNode = typeof AutomationResourceNode.Type

export const AutomationModelNode = Schema.Struct({
	type: Schema.Literal("model"),
	model: Schema.String.check(
		Schema.isMaxLength(MAX_AUTOMATION_MODEL_LENGTH),
		Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*(?:\/[a-zA-Z0-9][a-zA-Z0-9._:-]*)+$/, {
			expected: "a model ID such as provider/model",
		}),
	),
	provider_credential_id: ProviderCredentialId,
	prompt: AutomationTemplate,
	output_schema: Schema.optionalKey(Schema.JsonObject),
	then: Schema.Struct({ out: AutomationTarget, error: AutomationTarget }),
}).annotate({ identifier: "AutomationModelNode" })
export const AutomationConsolidateNode = Schema.Struct({
	type: Schema.Literal("consolidate"),
	agent_id: ResourceId.annotate({
		description:
			"The Agent whose Sessions are read. Each Session is read only past what an earlier run already folded in.",
	}),
	memory_store_id: ResourceId,
	path: MemoryPath.annotate({
		description: "The notes file the model rewrites, such as /notes.md.",
	}),
	model: AutomationModelNode.fields.model,
	provider_credential_id: ProviderCredentialId,
	max_cost_micro_usd: Schema.optionalKey(
		PositiveInt.annotate({
			description:
				"The step stops after the chunk that brings its model spend to this many micro-USD. Absent, it reads until no Session has anything new.",
		}),
	),
	then: Schema.Struct({
		out: AutomationTarget,
		none: AutomationTarget,
		conflict: AutomationTarget,
		error: AutomationTarget,
	}),
}).annotate({
	identifier: "AutomationConsolidateNode",
	description:
		"Folds what an Agent's Sessions said since the last run into a notes file, a chunk at a time. A change made to the file meanwhile is merged; one that cannot be merged goes to the model once more, then to the conflict exit.",
})
const InlineActionFields = {
	then: Schema.optionalKey(Schema.Never),
	guard: Schema.optionalKey(Schema.Never),
} as const

export const AutomationResourceAction = AutomationResourceNode.mapMembers(
	Tuple.map(Schema.fieldsAssign(InlineActionFields)),
)
export type AutomationResourceAction = typeof AutomationResourceAction.Type

export const AutomationChildBranch = Schema.Struct({
	automation_id: AutomationId,
	input: Schema.optionalKey(Schema.Json),
	timeout: Schema.optionalKey(
		PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_WAIT_SECONDS)),
	),
})
const AutomationChildNode = Schema.Struct({
	type: Schema.Literal("run"),
	...AutomationChildBranch.fields,
	then: Schema.Struct({ out: AutomationTarget, error: AutomationTarget }),
})

const AutomationParallelBranch = Schema.Union([
	Schema.Struct({ type: Schema.Literal("inline"), start: AutomationNodeId }),
	AutomationChildBranch.annotate({
		messageUnexpectedKey:
			"A parallel branch takes type: inline and start, or automation_id with an optional input and timeout",
	}),
])

export const AutomationParallelNode = Schema.Struct({
	type: Schema.Literal("parallel"),
	branches: Schema.Record(AutomationNodeId, AutomationParallelBranch).check(
		Schema.isMinProperties(2),
		Schema.isMaxProperties(MAX_AUTOMATION_PARALLEL_BRANCHES),
	),
	then: Schema.Struct({ out: AutomationTarget, error: AutomationTarget }),
}).annotate({
	identifier: "AutomationParallelNode",
	description: "Start the named branches concurrently, then join their outcomes.",
})

const AutomationTransformValue = Schema.Union([
	AutomationTemplate,
	Schema.Finite,
	Schema.Boolean,
	Schema.Null,
])

const MAX_TRANSFORM_FIELD_NAME_LENGTH = 128
const transformFieldControlCharacters = String.raw`\x00-\x1f\x7f` + "\u2028\u2029"
const transformFieldSpaces = " \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff"
const isTransformFieldName = (name: string): boolean => {
	const characters = Array.from(name)
	return (
		name.isWellFormed() &&
		name.trim() !== "" &&
		characters.length <= MAX_TRANSFORM_FIELD_NAME_LENGTH &&
		characters.every(
			(character) =>
				character >= " " &&
				character !== "\u007f" &&
				character !== "\u2028" &&
				character !== "\u2029",
		)
	)
}
const AutomationTransformFieldNames = Schema.makeFilter(
	(fields: Readonly<Record<string, typeof AutomationTransformValue.Type>>) =>
		Object.keys(fields).every(isTransformFieldName),
	{
		expected: `non-blank, single-line output field names of at most ${MAX_TRANSFORM_FIELD_NAME_LENGTH} characters`,
		toJsonSchema: () => ({
			propertyNames: {
				minLength: 1,
				maxLength: MAX_TRANSFORM_FIELD_NAME_LENGTH,
				pattern: `^[^${transformFieldControlCharacters}]*[^${transformFieldControlCharacters}${transformFieldSpaces}][^${transformFieldControlCharacters}]*$`,
			},
		}),
	},
)

export const AutomationTransformNode = Schema.Struct({
	type: Schema.Literal("transform"),
	items: AutomationTemplate,
	operation: Schema.Union([
		Schema.Struct({
			type: Schema.Literal("map"),
			fields: Schema.Record(Schema.String, AutomationTransformValue).check(
				AutomationTransformFieldNames,
				Schema.isMinProperties(1),
				Schema.isMaxProperties(MAX_AUTOMATION_TRANSFORM_FIELDS),
			),
		}),
		Schema.Struct({ type: Schema.Literal("filter"), where: AutomationCondition }),
	]),
	then: Schema.Struct({ out: AutomationTarget, error: AutomationTarget }),
}).annotate({
	identifier: "AutomationTransformNode",
	description: "Map fields or filter items in an input list without running a model or an action.",
})

const AutomationEachNode = Schema.Struct({
	type: Schema.Literal("each"),
	items: AutomationTemplate,
	max_items: Schema.optionalKey(
		PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_EACH_ITEMS)),
	),
	concurrency: Schema.optionalKey(
		PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_EACH_CONCURRENCY)),
	),
	do: Schema.Union([
		AutomationHttpNode.mapFields((fields) => ({ ...fields, ...InlineActionFields })),
		AutomationToolNode.mapFields((fields) => ({ ...fields, ...InlineActionFields })),
		AutomationCodeNode.mapFields((fields) => ({ ...fields, ...InlineActionFields })),
		AutomationChildNode.mapFields((fields) => ({ ...fields, ...InlineActionFields })),
		...AutomationResourceAction.members,
	]).annotate({
		description:
			"Run this HTTP, tool, script, resource, or child workflow action for each item. Resource results include each item's exit and output.",
	}),
	then: Schema.Struct({ out: AutomationTarget, error: AutomationTarget }),
}).annotate({ identifier: "AutomationEachNode" })

export const AutomationBatchNode = Schema.Struct({
	type: Schema.Literal("batch"),
	items: AutomationTemplate.annotate({
		description: "A template that renders a JSON list. Each item gets a Session of its own.",
	}),
	max_items: Schema.optionalKey(
		PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_BATCH_ITEMS)),
	),
	agent: AutomationAgentNode.fields.agent,
	environment_id: AutomationAgentNode.fields.environment_id,
	prompt: AutomationTemplate.annotate({
		description:
			"The message each item's Session starts with. {{trigger.item}} and {{trigger.index}} name the item, as in an each step.",
	}),
	concurrency: Schema.optionalKey(
		PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_BATCH_CONCURRENCY)).annotate({
			description: `How many items' Sessions run at once; ${DEFAULT_AUTOMATION_BATCH_CONCURRENCY} when absent. The next item starts as one finishes.`,
		}),
	),
	timeout: AutomationAgentNode.fields.timeout,
	item_spend_limit_micro_usd: Schema.optionalKey(
		SessionModelSpendLimit.annotate({
			description:
				"The model_spend_limit_micro_usd each item's Session starts with, in place of the Agent's default. Each item is held to it as a Session is to its own limit, so the batch's spend is bounded by about this times its items.",
		}),
	),
	output_schema: Schema.optionalKey(
		Schema.JsonObject.annotate({
			description: `A JSON Schema each item's reply must match. A reply that does not match is sent back once with the errors, and an item whose reply still does not match fails. The item's output is then the JSON value as text, up to ${MAX_BATCH_ITEM_JSON_LENGTH.toLocaleString("en-US")} characters.`,
		}),
	),
	then: Schema.Struct({ out: AutomationTarget, error: AutomationTarget }),
}).annotate({
	identifier: "AutomationBatchNode",
	description:
		"Spreads a list of up to 5,000 items over Sessions, a few at a time, and keeps each item's outcome. A run stopped partway goes on from the items not yet finished. The out exit is taken once every item has an outcome, failed ones included.",
})

const WAIT_SHAPE =
	"A wait step takes for (seconds) with then: { out }, or until: { signal, timeout } with then: { out, timed_out }"

const literalField = (member: Schema.Top, key: string): string | undefined => {
	const ast = member.ast
	if (ast._tag !== "Objects") {
		return undefined
	}
	const field = ast.propertySignatures.find((property) => property.name === key)?.type
	return field?._tag === "Literal" && typeof field.literal === "string" ? field.literal : undefined
}

/** Names each node type a union accepts, and the actions of a type that takes one, for a node that matches none. */
const nodeTypesMessage = (members: ReadonlyArray<Schema.Top>): string => {
	const actions = new Map<string, Array<string>>()
	for (const member of members) {
		const type = literalField(member, "type")
		if (type === undefined) {
			continue
		}
		const listed = actions.get(type) ?? []
		const action = literalField(member, "action")
		if (action !== undefined && !listed.includes(action)) {
			listed.push(action)
		}
		actions.set(type, listed)
	}
	const types = [...actions].map(([type, listed]) =>
		listed.length === 0 ? type : `${type} (action: ${listed.join(", ")})`,
	)
	return `Expected a workflow node whose type is one of: ${types.join(", ")}`
}

const automationNodeMembers = [
	AutomationModelNode,
	AutomationConsolidateNode,
	AutomationAgentNode,
	AutomationHttpNode,
	AutomationToolNode,
	AutomationCodeNode,
	AutomationEachNode,
	AutomationBatchNode,
	AutomationTransformNode,
	...AutomationResourceNode.members,
	AutomationChildNode,
	AutomationParallelNode,
	Schema.Struct({
		type: Schema.Literal("end"),
		result: Schema.optionalKey(AutomationTemplate),
	}),
	Schema.Struct({
		type: Schema.Literal("wait"),
		for: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_WAIT_SECONDS)).annotate({
			description: "Duration in seconds.",
		}),
		then: Schema.Struct({ out: AutomationTarget }),
	}).annotate({ messageUnexpectedKey: WAIT_SHAPE }),
	Schema.Struct({
		type: Schema.Literal("wait"),
		until: Schema.Struct({
			signal: AutomationNodeId,
			timeout: PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_WAIT_SECONDS)),
		}),
		then: Schema.Struct({ out: AutomationTarget, timed_out: AutomationTarget }),
	}).annotate({ messageUnexpectedKey: WAIT_SHAPE }),
	Schema.Struct({
		type: Schema.Literal("approve"),
		message: AutomationTemplate,
		timeout: Schema.optionalKey(
			PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_WAIT_SECONDS)),
		),
		then: Schema.Struct({
			approved: AutomationTarget,
			declined: AutomationTarget,
			timed_out: AutomationTarget,
		}),
	}).annotate({
		messageUnexpectedKey:
			"An approve step takes message, an optional timeout, and its exits under then: { approved, declined, timed_out }",
	}),
	Schema.Struct({
		type: Schema.Literal("if"),
		cases: Schema.Array(Schema.Struct({ when: AutomationCondition, then: AutomationTarget })).check(
			Schema.isMinLength(1),
			Schema.isMaxLength(MAX_AUTOMATION_IF_CASES),
		),
		else: AutomationTarget,
		repeat: Schema.optionalKey(AutomationRepeat),
	}),
	Schema.Struct({
		type: Schema.Literal("decide"),
		input: AutomationTemplate,
		question: AutomationQuestion,
		provider_credential_id: Schema.optionalKey(ProviderCredentialId),
		model: Schema.optionalKey(
			Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_AUTOMATION_MODEL_LENGTH)),
		),
		then: Schema.Record(AutomationNodeId, AutomationTarget),
		repeat: Schema.optionalKey(AutomationRepeat),
	}),
] as const

export const AutomationNode = Schema.Union(automationNodeMembers).annotate({
	identifier: "AutomationNode",
	message: nodeTypesMessage(automationNodeMembers),
})
export type AutomationNode = typeof AutomationNode.Type

export const AutomationNodes = Schema.Record(AutomationNodeId, AutomationNode)
export type AutomationNodes = typeof AutomationNodes.Type

export const AutomationConnections = Schema.Record(AutomationNodeId, StoredBaseUrl)
	.check(Schema.isMaxProperties(MAX_AUTOMATION_CONNECTIONS))
	.annotate({
		identifier: "AutomationConnections",
		description: "Named public HTTPS servers used by workflow tools.",
	})

export const AutomationRunBudget = Schema.Int.check(
	Schema.isGreaterThan(0),
	Schema.isLessThanOrEqualTo(MAX_QUERY_INTEGER),
).annotate({
	description:
		"The most one run may spend on models, in millionths of a US dollar, counting its model and decide steps, the Sessions its agent and batch steps start, those Sessions' subagents, and the runs its run and parallel steps start. A Session the run did not start is not counted, also when a message step writes to it, nor is a turn that starts after the run has ended. Once what the run has spent reaches it, each further model request is refused: a step fails and a Session's turn ends with budget_reached. Requests already sent finish and count, so the spend can pass the budget by the requests in flight. A request with no known price stops the next one with budget_unavailable. A run started by another run is also held to the budget of its own Automation.",
})

export const AutomationGraph = Schema.Struct({
	start: AutomationNodeId,
	nodes: AutomationNodes,
	connections: Schema.optionalKey(AutomationConnections),
	run_budget_micro_usd: Schema.optionalKey(AutomationRunBudget),
})
export type AutomationGraph = typeof AutomationGraph.Type

export const InboundBinding = Schema.Struct({
	id: InboundBindingId,
	type: InboundBindingType,
	catalog_source: Schema.optionalKey(Schema.String),
	verification_kind: Schema.optionalKey(Schema.Literal("hmac_header")),
	verification_scheme: Schema.optionalKey(Schema.Literal("shared_token")).annotate({
		description: "The selected scheme for a private webhook configured with a shared token.",
	}),
	automation_id: AutomationId,
	automation_status: Schema.optionalKey(AutomationSnapshot.fields.status).annotate({
		description:
			"Current target status on list and retrieve. Archived targets no longer accept deliveries.",
	}),
	path: Schema.String,
	event: Schema.optionalKey(Schema.String),
	source_account: Schema.optionalKey(Schema.String),
	needs_signing_secret: Schema.optionalKey(Schema.Boolean),
	subscription: Schema.optionalKey(Schema.Literals(["registering", "registered", "uncertain"])),
	metadata: ResourceMetadata.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
	created_at: Schema.NullOr(Schema.DateTimeUtc)
		.annotate({ description: "Creation time, when recorded by the server." })
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	updated_at: Schema.NullOr(Schema.DateTimeUtc)
		.annotate({ description: "Last update time, when recorded by the server." })
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
})
export type InboundBinding = typeof InboundBinding.Type
export const InboundBindingCreated = Schema.Struct({
	...InboundBinding.fields,
	signing_secret: Schema.optionalKey(Schema.String.annotate({ format: "password" })),
})
export type InboundBindingCreated = typeof InboundBindingCreated.Type
export const InboundBindingDeleted = Schema.Struct({
	id: InboundBindingId,
	type: Schema.Literal("inbound_binding_deleted"),
	subscription_cleanup: Schema.optionalKey(Schema.Literals(["removed", "uncertain"])),
})
export type InboundBindingDeleted = typeof InboundBindingDeleted.Type
export const InboundBindingPage = Schema.Struct({
	data: Schema.Array(InboundBinding),
	next_page: Schema.NullOr(InboundBindingId),
})
export type InboundBindingPage = typeof InboundBindingPage.Type
export const InboundSetup = Schema.Struct({
	status: Schema.Literals(["awaiting_challenge", "awaiting_confirmation", "ready", "expired"]),
	verification_token: Schema.optionalKey(Schema.String.annotate({ format: "password" })),
})
export type InboundSetup = typeof InboundSetup.Type

export const WORKSPACE_HEADER = "x-checkfu-workspace"
export const MAX_WORKSPACE_NAME_LENGTH = 256
export const MAX_WORKSPACE_DESCRIPTION_LENGTH = 1024

export const WorkspaceId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_WORKSPACE_ID_LENGTH),
	SinglePathSegmentCheck,
).pipe(Schema.brand("WorkspaceId"))
export type WorkspaceId = typeof WorkspaceId.Type

export const DEFAULT_WORKSPACE_ID: WorkspaceId = WorkspaceId.make("ws_default")

export const WorkspaceName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxCodePoints(MAX_WORKSPACE_NAME_LENGTH),
)

export const WorkspaceDescription = Schema.String.check(
	Schema.isMaxCodePoints(MAX_WORKSPACE_DESCRIPTION_LENGTH),
)

export const WorkspaceStatus = Schema.Literals(["active", "archived", "erasing", "erased"])
export type WorkspaceStatus = typeof WorkspaceStatus.Type

export const WorkspaceNewWork = Schema.Literals(["allowed", "paused"])

export const WorkspaceAdmissionReason = Schema.String.check(
	Schema.isPattern(/^[a-z0-9_]{1,64}$/u, { expected: "a reason code: a-z, 0-9 or _" }),
)

export const WorkspaceAdmission = Schema.Struct({
	new_work: WorkspaceNewWork.annotate({
		description: "Whether the workspace starts new turns, runs, and machines.",
	}),
	reason: Schema.NullOr(WorkspaceAdmissionReason).annotate({
		description: "Operator-supplied reason code for the last change.",
	}),
	changed_at: Schema.NullOr(Schema.DateTimeUtc).annotate({
		description: "When new_work or reason last changed. Null until the first change.",
	}),
	stop: Schema.NullOr(
		Schema.Struct({
			status: Schema.Literals(["in_progress", "completed"]),
			requested_at: Schema.DateTimeUtc,
			completed_at: Schema.NullOr(Schema.DateTimeUtc),
		}),
	).annotate({
		description:
			"The last stop of running work since the workspace was paused. Null when none was asked for; cleared when new work is allowed again.",
	}),
})

export const WorkspaceRequestsPerMinute = Schema.Literals(WORKSPACE_REQUESTS_PER_MINUTE)
export type WorkspaceRequestsPerMinute = typeof WorkspaceRequestsPerMinute.Type

export const WorkspaceMaxRunningSessions = Schema.Int.check(
	Schema.isBetween({ minimum: 1, maximum: MAX_WORKSPACE_RUNNING_SESSIONS }),
)

export const WorkspaceLimits = Schema.Struct({
	requests_per_minute: WorkspaceRequestsPerMinute.annotate({
		description:
			"API requests the workspace may make per minute before calls are refused with workspace_rate_limited. The default workspace always uses 3000.",
	}),
	max_running_sessions: WorkspaceMaxRunningSessions.annotate({
		description:
			"Sessions that may run a turn at once. What happens to a message that would start one more turn is up to its admission, or else to when_full.",
	}),
	when_full: Schema.Literals(["reject", "queue"])
		.annotate({
			description:
				"What a message or run sent through the API without admission does while max_running_sessions sessions run. reject (default) refuses it with workspace_concurrency_limited. queue lets it wait for a slot, as admission queue does.",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed("reject"))),
})
export type WorkspaceLimits = typeof WorkspaceLimits.Type

export const WorkspaceEventArchiveAfterTurns = Schema.NullOr(
	Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_EVENT_ARCHIVE_AFTER_TURNS })),
).annotate({
	description:
		"Settled turns each session keeps inline. When a turn ends, the tool calls, tool results and thinking of older turns move to cheaper storage, a few turns at a time; every event is still listed and read by sequence, and messages stay searchable. Null keeps every event inline.",
})

export const Workspace = Schema.Struct({
	id: WorkspaceId,
	type: Schema.Literal("workspace"),
	name: WorkspaceName,
	description: Schema.NullOr(WorkspaceDescription),
	status: WorkspaceStatus,
	is_default: Schema.Boolean,
	admission: WorkspaceAdmission,
	limits: WorkspaceLimits,
	event_archive_after_turns: WorkspaceEventArchiveAfterTurns.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(null)),
	),
	default_model: Schema.NullOr(WorkspaceModel)
		.annotate({
			description: `The model of agents whose model is "${WORKSPACE_DEFAULT_MODEL}". A session takes it when it opens and keeps it. Null when none is set.`,
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	default_fast_model: Schema.NullOr(WorkspaceModel)
		.annotate({
			description: `The model of agents whose model is "${WORKSPACE_FAST_MODEL}". A session takes it when it opens and keeps it. Null when none is set.`,
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	metadata: ResourceMetadata,
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
	archived_at: Schema.NullOr(Schema.DateTimeUtc),
})
export type Workspace = typeof Workspace.Type

export const ListWorkspacesResponse = Schema.Struct({
	data: Schema.Array(Workspace),
	next_page: Schema.NullOr(Schema.String),
})
export type ListWorkspacesResponse = typeof ListWorkspacesResponse.Type

export const DeletedWorkspace = Schema.Struct({
	id: WorkspaceId,
	type: Schema.Literal("workspace_deleted"),
})
export type DeletedWorkspace = typeof DeletedWorkspace.Type

export const MAX_API_KEY_ID_LENGTH = 128
export const MAX_API_KEY_NAME_LENGTH = 256

export const ApiKeyId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_API_KEY_ID_LENGTH),
	SinglePathSegmentCheck,
).pipe(Schema.brand("ApiKeyId"))
export type ApiKeyId = typeof ApiKeyId.Type

export const ApiKeyName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxCodePoints(MAX_API_KEY_NAME_LENGTH),
)

export const ApiKeyStatus = Schema.Literals(["active", "archived"])
export type ApiKeyStatus = typeof ApiKeyStatus.Type

/** What a named key may do: <group>:read for an operation that reads (GET), <group>:write for one that changes something. */
export const ApiKeyScope = Schema.String.check(
	Schema.isPattern(/^[a-z_]+:(?:read|write)$/u, {
		expected: "a scope such as sessions:read or agents:write",
	}),
)
export type ApiKeyScope = typeof ApiKeyScope.Type

export const ApiKey = Schema.Struct({
	created_by_member: Schema.optionalKey(Schema.NullOr(Schema.String)),
	member_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
	id: ApiKeyId,
	type: Schema.Literal("api_key"),
	name: ApiKeyName,
	hint: Schema.String.annotate({
		description: "The key's first characters, safe to show, to tell keys apart",
	}),
	status: ApiKeyStatus,
	workspace_id: Schema.optionalKey(
		Schema.NullOr(WorkspaceId).annotate({
			description: "Workspace ID this key is scoped to, or null when valid across all workspaces",
		}),
	),
	created_at: Schema.DateTimeUtc,
	archived_at: Schema.NullOr(Schema.DateTimeUtc),
	last_used_at: Schema.NullOr(Schema.DateTimeUtc)
		.annotate({
			description:
				"When the key last authenticated a request, recorded at most once an hour; null when it never has",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	expires_at: Schema.NullOr(Schema.DateTimeUtc)
		.annotate({
			description:
				"When the key stops working: a request with it is refused with `api_key_expired`. Null when it does not expire",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	scopes: Schema.NullOr(Schema.Array(ApiKeyScope))
		.annotate({
			description:
				"The scopes the key may use; a request outside them is refused with 403. Null when the key may use every scope",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	secret: Schema.optionalKey(
		Schema.String.annotate({
			format: "password",
			description: "The key itself. Returned only by the create call; store it now",
		}),
	),
})
export type ApiKey = typeof ApiKey.Type

export const ListApiKeysResponse = Schema.Struct({
	data: Schema.Array(ApiKey),
	next_page: Schema.NullOr(Schema.String),
})
export type ListApiKeysResponse = typeof ListApiKeysResponse.Type

export const MAX_BUDGET_ID_LENGTH = 128
export const MAX_BUDGET_NAME_LENGTH = 120

export const BudgetId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_BUDGET_ID_LENGTH),
	SinglePathSegmentCheck,
).pipe(Schema.brand("BudgetId"))
export type BudgetId = typeof BudgetId.Type

export const BudgetName = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxCodePoints(MAX_BUDGET_NAME_LENGTH),
)

export const BudgetScopeKind = Schema.Literals(["workspace", "agent", "session"])
export type BudgetScopeKind = typeof BudgetScopeKind.Type

export const BudgetMetric = Schema.Literals([
	"total_spend_micro_usd",
	"total_tokens",
	"machine_ms",
	"agent_ms",
	"storage_bytes",
])
export type BudgetMetric = typeof BudgetMetric.Type

export const BudgetWindowKind = Schema.Literals(["daily", "monthly", "lifetime"])
export type BudgetWindowKind = typeof BudgetWindowKind.Type

/** The soft_limit of a budget that sets none. */
export const defaultBudgetSoftLimit = (hardLimit: number): number =>
	Math.max(1, Math.floor(hardLimit * 0.8))

export const BudgetAction = Schema.Literals(["alert", "block"])
export type BudgetAction = typeof BudgetAction.Type

export const BudgetStatus = Schema.Literals(["active", "paused", "archived"])
export type BudgetStatus = typeof BudgetStatus.Type

/** What a change to a budget would do, as a dry run answers it. */
export const BudgetEffect = Schema.Struct({
	daily_average_units: Schema.optionalKey(
		Schema.NullOr(NonNegativeInt).annotate({
			description:
				"What the budget's scope used per day over the last seven days, in units of its metric. A scope whose first use is more recent is averaged over the UTC days since then, today included. Null for storage_bytes. Left out for a key without usage:read, because it is usage.",
		}),
	),
	reaches_limit_at: Schema.optionalKey(
		Schema.NullOr(Schema.DateTimeUtc).annotate({
			description:
				"When spend reaches hard_limit at that average. Null when it already has, when the window ends first, when nothing was used, and when the budget is not active. Left out together with daily_average_units, which it would give away.",
		}),
	),
	blocks_now: Schema.Boolean.annotate({
		description: "Whether the budget would refuse model requests as soon as the change is saved.",
	}),
	running_session_count: NonNegativeInt.annotate({
		description:
			"Running sessions whose next model request would be refused, counted up to 100. 0 unless blocks_now is true.",
	}),
	running_automation_run_count: NonNegativeInt.annotate({
		description:
			"Running automation runs a workspace budget would stop, counted up to 100. For another scope, the sessions they run are counted as sessions.",
	}),
	running_sessions: Schema.optionalKey(
		Schema.Array(SessionId).annotate({
			description:
				"The sessions running_session_count counts. Left out for a key without sessions:read, because the IDs name sessions it may not list.",
		}),
	),
	running_automation_runs: Schema.optionalKey(
		Schema.Array(Schema.String).annotate({
			description:
				"The runs running_automation_run_count counts. Left out for a key without automations:read, because the IDs name runs it may not list.",
		}),
	),
})
export type BudgetEffect = typeof BudgetEffect.Type

export const Budget = Schema.Struct({
	id: BudgetId,
	type: Schema.Literal("budget"),
	workspace_id: WorkspaceId,
	name: BudgetName,
	scope_kind: BudgetScopeKind,
	scope_resource_id: Schema.NullOr(Schema.String),
	metric: BudgetMetric,
	window_kind: BudgetWindowKind,
	soft_limit: NonNegativeInt,
	hard_limit: PositiveInt,
	action: BudgetAction,
	status: BudgetStatus,
	period_key: Schema.String,
	spent_units: NonNegativeInt,
	soft_threshold_reached: Schema.Boolean,
	hard_threshold_reached: Schema.Boolean,
	blocked_by_unpriced_request: Schema.Boolean.annotate({
		description:
			"A request of unknown price settled under this active blocking spend budget in the current window, so it admits no more requests until you raise its hard_limit, pause it or the window ends",
	}).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
	effect: Schema.optionalKey(BudgetEffect).annotate({
		description:
			"What the change would do. Present only in the answer to a create or update with dry_run.",
	}),
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
	archived_at: Schema.NullOr(Schema.DateTimeUtc),
})
export type Budget = typeof Budget.Type

/** Which budget ended a turn with budget_reached or budget_unavailable, and why. */
export const BudgetStop = Schema.Struct({
	reason: Schema.Literals(["limit_reached", "unpriced_request"]).annotate({
		description:
			"limit_reached: the spend reached the limit, or left too little for the next request under a run's limit. unpriced_request: a request whose price is not known counts under the limit, so what is left of it is not known.",
	}),
	budget: Schema.NullOr(
		Schema.Struct({ id: BudgetId, name: BudgetName, scope_kind: BudgetScopeKind }),
	).annotate({
		description:
			"The workspace budget that stopped the turn. Null when another limit stopped it, which limit names, or when the budget no longer held once the turn had ended.",
	}),
	limit: Schema.optionalKey(
		Schema.Literals(["workspace", "automation_run", "run", "session", "parent_session"]),
	).annotate({
		description:
			"Which limit stopped the turn. workspace: a budget of the workspace, named in budget. automation_run: the run_budget_micro_usd of the automation run the session works for, or of a run above it. run: the model_spend_limit_micro_usd of this run. session: the session's own model_spend_limit_micro_usd. parent_session: a limit of the session that started this one as a subagent. Older servers omit it.",
	}),
}).annotate({
	description:
		"What lets the work go on depends on limit and reason. workspace: a workspace admin raises the budget's hard_limit or pauses it, or its window ends. session: raise the session's limit after limit_reached, remove it after unpriced_request. automation_run: after limit_reached raise run_budget_micro_usd on the automation whose run is spent, after unpriced_request use a model with a known price or remove the field; then rerun, because a run keeps the limit it started with. run: start another run, after unpriced_request without the limit or with a model that has a known price. parent_session: the same as session or run, for the session that started this one: its own limit can be changed, the limit of its run cannot.",
})
export type BudgetStop = typeof BudgetStop.Type

/** How a run's final reply matched its output_schema. */
export const OutputGrade = Schema.Struct({
	status: Schema.Literals(["valid", "invalid"]).annotate({
		description: "valid: the final reply matched output_schema. invalid: it did not.",
	}),
	attempts: PositiveInt.annotate({
		description: "Replies checked: the first and one for each correction sent back.",
	}),
	errors: Schema.Array(Schema.String).annotate({
		description: "Why the final reply did not match, or empty when it did.",
	}),
})
export type OutputGrade = typeof OutputGrade.Type

export const ListBudgetsResponse = Schema.Struct({
	data: Schema.Array(Budget),
	next_page: Schema.NullOr(Schema.String),
})
export type ListBudgetsResponse = typeof ListBudgetsResponse.Type

export const UsageEntry = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("usage_entry"),
	workspace_id: WorkspaceId,
	session_id: Schema.NullOr(SessionId).annotate({
		description:
			"The session that made the request; null for a request made by an automation run or POST /v1/decisions.",
	}),
	agent_id: Schema.NullOr(AgentId).annotate({
		description:
			"The agent of the session that made the request; null for a request made by an automation run or POST /v1/decisions.",
	}),
	automation_id: Schema.NullOr(AutomationId).annotate({
		description: "The automation whose run made the request; null for a session's request.",
	}),
	automation_run_id: Schema.NullOr(ResourceId).annotate({
		description: "The automation run that made the request; null for a session's request.",
	}),
	model: Schema.String,
	input_tokens: NonNegativeInt,
	output_tokens: NonNegativeInt,
	total_tokens: NonNegativeInt,
	cost_micro_usd: NonNegativeInt.annotate({
		description:
			"The request's known cost in micro-USD; 0 when its price is not known (`unpriced`)",
	}),
	unpriced: Schema.Boolean.annotate({
		description:
			"No price was known for the request's model, such as on a custom provider, so its cost is not counted",
	}).pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
	occurred_at: Schema.DateTimeUtc,
})
export type UsageEntry = typeof UsageEntry.Type

export const UsageTotals = Schema.Struct({
	requests: NonNegativeInt,
	unpriced_requests: NonNegativeInt.annotate({
		description: "Requests with no known price, whose cost `cost_micro_usd` leaves out",
	}).pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
	input_tokens: NonNegativeInt,
	output_tokens: NonNegativeInt,
	total_tokens: NonNegativeInt,
	cost_micro_usd: NonNegativeInt.annotate({
		description: "The known cost in micro-USD: the sum over priced requests",
	}),
})
export type UsageTotals = typeof UsageTotals.Type

export const UsageGroupBy = Schema.Literals(["agent", "model", "session", "actor"])
export type UsageGroupBy = typeof UsageGroupBy.Type

export const UsageGroup = Schema.Struct({
	key: Schema.NullOr(Schema.String),
	...UsageTotals.fields,
})

export const UsageMachine = Schema.Struct({
	duration_ms: NonNegativeInt.annotate({
		description:
			"Milliseconds the sessions' machines spent running tool calls, and starting and setting up for them",
	}),
}).annotate({
	description:
		"Time the sessions' machines ran under the same filters as totals: each tool call's operations, and the start and setup it waited for. Time a machine sat idle between calls is not counted.",
})
export type UsageMachine = typeof UsageMachine.Type

export const UsageAgent = Schema.Struct({
	duration_ms: NonNegativeInt.annotate({
		description: "Milliseconds the sessions' turns spent running",
	}),
}).annotate({
	description:
		"Time the sessions' turns ran under the same filters as totals, from when each started running to when it stopped. Time a turn waited for an answer or to be admitted is not counted.",
})
export type UsageAgent = typeof UsageAgent.Type

export const UsageStorage = Schema.Struct({
	counted_on: Schema.DateTimeUtc.annotate({
		description: "Start of the UTC day the count was taken on",
	}),
	bytes: NonNegativeInt.annotate({
		description: "Bytes stored in all, the sum of the kinds below",
	}),
	files_bytes: NonNegativeInt.annotate({ description: "Bytes of the workspace's files" }),
	artifacts_bytes: NonNegativeInt.annotate({
		description: "Bytes of the current version of each of the workspace's artifacts",
	}),
	memories_bytes: NonNegativeInt.annotate({
		description: "Bytes of the memories in the workspace's memory stores",
	}),
}).annotate({
	description:
		"The workspace's stored bytes, counted once a day. Session workspace snapshots are not counted yet.",
})
export type UsageStorage = typeof UsageStorage.Type

export const ListUsageResponse = Schema.Struct({
	workspace_id: WorkspaceId,
	totals: UsageTotals,
	machine: UsageMachine.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ duration_ms: 0 }))),
	agent: UsageAgent.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ duration_ms: 0 }))),
	storage: Schema.NullOr(UsageStorage)
		.annotate({
			description:
				"The workspace's latest storage count at or before `to`. Null before the first count, and for a read filtered by agent, session, automation or actor, since storage belongs to the workspace.",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	groups: Schema.optionalKey(
		Schema.Array(UsageGroup).annotate({
			description:
				"Totals per group_by value, highest cost first, at most 100. Present only when group_by is set. A null key holds requests that have no such resource.",
		}),
	),
	groups_truncated: Schema.optionalKey(
		Schema.Literal(true).annotate({
			description:
				"True when more than 100 groups match, so that groups leaves some out; totals still counts them. Absent otherwise. Filter by agent_id, session_id or actor to read one that is left out.",
		}),
	),
	data: Schema.Array(UsageEntry),
	next_page: Schema.NullOr(Schema.String),
})
export type ListUsageResponse = typeof ListUsageResponse.Type

export const UsageSeriesGranularity = Schema.Literals(["hour", "day"])
export type UsageSeriesGranularity = typeof UsageSeriesGranularity.Type

export const UsageSeriesPoint = Schema.Struct({
	bucket_start: Schema.DateTimeUtc,
	...UsageTotals.fields,
	machine: UsageMachine.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ duration_ms: 0 }))),
	agent: UsageAgent.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ duration_ms: 0 }))),
	storage: Schema.NullOr(UsageStorage)
		.annotate({
			description:
				"The storage count taken on the day that starts in this bucket. Null when none was, and for a read filtered by agent, session or automation.",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
})
export type UsageSeriesPoint = typeof UsageSeriesPoint.Type

export const UsageSeriesResponse = Schema.Struct({
	workspace_id: WorkspaceId,
	granularity: UsageSeriesGranularity,
	totals: UsageTotals,
	machine: UsageMachine.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ duration_ms: 0 }))),
	agent: UsageAgent.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ duration_ms: 0 }))),
	buckets: Schema.Array(UsageSeriesPoint),
})
export type UsageSeriesResponse = typeof UsageSeriesResponse.Type

export const AuditRecordId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(128),
	SinglePathSegmentCheck,
).pipe(Schema.brand("AuditRecordId"))
export type AuditRecordId = typeof AuditRecordId.Type

export const AuditRecord = Schema.Struct({
	id: AuditRecordId,
	type: Schema.Literal("audit_record"),
	workspace_id: WorkspaceId,
	sequence: PositiveInt,
	action: Schema.String,
	actor_id: Schema.NullOr(Schema.String).annotate({
		description:
			'Who made the change: an API key ID, "root" for the deployment\'s root key, or a session ID for a session token. Null when the change was not made through an authenticated API request.',
	}),
	resource_id: Schema.String,
	detail: Schema.JsonObject,
	previous_head_hash: Schema.String,
	content_hash: Schema.String,
	head_hash: Schema.String,
	occurred_at: Schema.DateTimeUtc,
})
export type AuditRecord = typeof AuditRecord.Type

export const ListAuditResponse = Schema.Struct({
	data: Schema.Array(AuditRecord),
	next_page: Schema.NullOr(Schema.String),
})
export type ListAuditResponse = typeof ListAuditResponse.Type

export const AuditVerifyResponse = Schema.Struct({
	workspace_id: WorkspaceId,
	valid: Schema.Boolean,
	checked_records: NonNegativeInt,
	head_sequence: NonNegativeInt,
	head_hash: Schema.String,
	first_invalid_sequence: Schema.NullOr(PositiveInt),
	reason: Schema.NullOr(Schema.String),
})
export type AuditVerifyResponse = typeof AuditVerifyResponse.Type

export const AuditExportResponse = Schema.Struct({
	workspace_id: WorkspaceId,
	format: Schema.Literal("json"),
	head_sequence: NonNegativeInt,
	head_hash: Schema.String,
	records: Schema.Array(AuditRecord),
})
export type AuditExportResponse = typeof AuditExportResponse.Type
