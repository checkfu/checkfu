import { formatIssue } from "./RequestFields.ts"
import { RELEASE_VERSION } from "./ServerVersion.ts"
import { hasPublicHost, isHttpsServerAndPath } from "./WebhookUrl.ts"
import { MemberRole, RecordedActor } from "./SchemaPrimitives.ts"
import { RunGoalConfig } from "./RunGoal.ts"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as HttpApi from "effect/http-api/HttpApi"
import * as HttpApiClient from "effect/http-api/HttpApiClient"
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint"
import * as HttpApiGroup from "effect/http-api/HttpApiGroup"
import * as HttpApiMiddleware from "effect/http-api/HttpApiMiddleware"
import * as HttpApiSchema from "effect/http-api/HttpApiSchema"
import * as HttpApiSecurity from "effect/http-api/HttpApiSecurity"
import * as OpenApi from "effect/http-api/OpenApi"
import type * as HttpClient from "effect/http/HttpClient"
import type * as HttpClientError from "effect/http/HttpClientError"
import type { JsonSchema } from "effect/JsonSchema"
import type * as Redacted from "effect/Redacted"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SchemaIssue from "effect/SchemaIssue"
import { AutomationPlatformTriggers } from "./AutomationTriggers.ts"
import {
	AutomationRunIncoming,
	AutomationRunRecoveryBranch,
	AutomationStepPreview,
} from "./AutomationRuns.ts"
import {
	CustomWebhookVerificationKind,
	EndpointWebhookSource,
	GitHubWebhookEvents,
	LinearWebhookEvents,
	NotionWebhookEvents,
} from "./InboundSources.ts"
import { ERROR_TYPES, HANDLER_ERROR_TYPES } from "./ErrorCodes.ts"
import type { ErrorCode } from "./ErrorCodes.ts"
import { CLIENT_EVENT_ID_MAX_LENGTH } from "./IdempotencyKey.ts"
import {
	CredentialHostsInput,
	CredentialSend,
	CredentialSendInput,
	CredentialTargetsInput,
} from "./CredentialTarget.ts"
import * as SchemaGetter from "effect/SchemaGetter"
import { secretText } from "./Secret.ts"
import * as Struct from "effect/Struct"
import { ModelPricingSnapshot, ModelRequestUsage, SessionUsage } from "./ModelUsageLedger.ts"
export { ModelRequestUsage, SessionUsage } from "./ModelUsageLedger.ts"
import { SessionTurnTrace } from "./Traces.ts"
import { ExporterApi } from "./ExporterApi.ts"
import {
	RequestId as RequestIdSchema,
	ERRORS,
	BodyErrors,
	HandlerErrors,
	GuardedArchiveErrors,
	BudgetUpdateErrors,
	ErrorAccepted,
	ErrorCodeSchema,
	ErrorIndex,
} from "./ApiErrorSchemas.ts"
import type { ErrorStatus } from "./ApiErrorSchemas.ts"
/** Schema for a branded non-empty API request identifier. */
export const RequestId = RequestIdSchema
/** Branded string type representing an API request identifier. */
export type RequestId = typeof RequestId.Type
export { ERRORS, ErrorCodeField } from "./ApiErrorSchemas.ts"
export type { ErrorStatus } from "./ApiErrorSchemas.ts"
export { SessionTurnTrace } from "./Traces.ts"
import {
	MAX_MODEL_USAGE_PAGE_SIZE,
	MAX_EVENTS_BODY_BYTES,
	MAX_ISSUE_NOTE_LENGTH,
	MAX_MESSAGE_TEXT_LENGTH,
	MAX_MULTIPART_FILE_BYTES,
	MAX_FILE_NAME_LENGTH,
	MAX_SESSION_BODY_BYTES,
	MAX_PENDING_USER_MESSAGES,
	MAX_SCHEDULED_USER_MESSAGES,
	MAX_IMPORTED_MESSAGES_PER_CALL,
	MAX_SESSION_EVENTS_PER_BATCH,
	MAX_SESSION_INITIAL_MESSAGES_BYTES,
	MAX_QUERY_INTEGER,
	MAX_OUTPUT_HISTORY_PAGE_SIZE,
	MAX_SESSION_RUN_PAGE_SIZE,
	MAX_SESSION_RUN_DIFF_FILES,
	MAX_SESSION_RUN_PATCH_BYTES,
	MAX_SESSION_RUN_TOOL_CALLS,
	MAX_ACTIVITY_DAYS,
	MAX_ACTIVITY_INPUT_LENGTH,
	MAX_WORKSPACE_FILE_CONTENT_BYTES,
	MAX_CHANNEL_MESSAGE_FILES,
	MAX_OUTPUT_SCHEMA_LENGTH,
	MAX_OUTPUT_SCHEMA_RETRIES,
	MAX_EVAL_CASES,
	MAX_EVAL_GRADERS,
	MAX_EVAL_SET_BYTES,
	MIN_FILE_LIFETIME_SECONDS,
	MAX_FILE_LIFETIME_SECONDS,
	MAX_WORK_BODY_BYTES,
	FILE_PART_BYTES,
	FILE_UPLOAD_WINDOW_SECONDS,
	MAX_PART_UPLOAD_FILE_BYTES,
} from "./Limits.ts"
import {
	AgentDescription,
	AgentEffort,
	Actor,
	HistoryStoreConfig,
	TraceParent,
	AgentId,
	AgentModel,
	AgentModelWithCredential,
	AgentModelWithFallbacks,
	AgentName,
	AgentSnapshot,
	AgentSystem,
	AutomationPolling,
	AutomationIncomingTrigger,
	MAX_MEMORIES_PER_STORE,
	MAX_AUTOMATION_RESULT_LENGTH,
	MAX_AUTOMATION_CODE_LENGTH,
	MAX_AUTOMATION_CODE_TIMEOUT_SECONDS,
	MAX_AUTOMATION_QUESTION_LENGTH,
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
	ArtifactFile,
	ArtifactFilesInput,
	ArtifactVersionFilesInput,
	ArtifactId,
	ArtifactMount,
	SkillMount,
	FileMount,
	FILE_MOUNT_ROOT,
	ArtifactName,
	ArtifactPath,
	ArtifactContentType,
	FileId,
	FileName,
	MAX_FILE_BYTES,
	AutomationId,
	AutomationConnections,
	AutomationBatchNode,
	AutomationRunBudget,
	MAX_BATCH_RUN_ITEMS,
	MAX_WORKFLOW_AGENT_TIMEOUT_SECONDS,
	AutomationDescription,
	AutomationName,
	AutomationNodeId,
	AutomationNodes,
	AutomationOnceSchedule,
	MessageRepeat,
	AutomationRunError,
	AutomationRunFirstTurnStatus,
	AutomationRunOutcome,
	AutomationRunStatus,
	AutomationRunStep,
	AutomationHttpPreview,
	AutomationToolPreview,
	AutomationWorkflowUsage,
	DEFAULT_AUTOMATION_GRAPH,
	AutomationSchedule,
	CronExpression,
	AutomationLastRunOutcome,
	AutomationSnapshot,
	InboundBinding,
	InboundBindingCreated,
	InboundBindingDeleted,
	InboundBindingId,
	InboundBindingPage,
	InboundSetup,
	ContentSha256,
	CredentialDisplayName,
	CredentialId,
	CredentialAuth,
	CredentialSecret,
	CredentialSnapshot,
	MachineCredentialEnv,
	OAuthClient,
	OAuthClientDeleted,
	OAuthClientId,
	OAuthClientScopes,
	OAuthClientService,
	OAuthClientSettings,
	ProviderCredential,
	ProviderCredentialDeleted,
	ProviderCredentialId,
	ProviderCredentialProvider,
	ProviderWireFormat,
	EnvironmentConfigInput,
	EnvironmentConfigUpdateInput,
	DockerfileImportResult,
	ImportDockerfileBody,
	EnvironmentDescription,
	EnvironmentBuild,
	EnvironmentId,
	EnvironmentName,
	EnvironmentSnapshot,
	RunnerMounts,
	RunnerWorkItem,
	RunnerWorkResult,
	MAX_ARTIFACT_BODY_BYTES,
	MAX_INLINE_FILE_BYTES,
	MAX_INLINE_TOTAL_BYTES,
	NonNegativeInt,
	MAX_ARTIFACT_TOTAL_BYTES,
	MAX_ARTIFACT_FILE_BYTES,
	MAX_ARTIFACT_FILES,
	MAX_MCP_SERVERS,
	MAX_MCP_SERVER_URL_LENGTH,
	McpServer,
	MachineCredentialRequests,
	MAX_MCP_TOOL_NAME_LENGTH,
	McpServerUrl,
	MessageText,
	ModelUsage,
	DenyMessage,
	MAX_CUSTOM_TOOL_RESULT_LENGTH,
	MAX_IDENTIFIER_LENGTH,
	MAX_SESSION_INITIAL_EVENTS,
	CancelledEventIds,
	mayGrow,
	RequiresActionStopReason,
	IdleStopReason,
	StopReason,
	ToolConfirmationResult,
	GitHubRepositoryResource,
	MAX_SESSION_RESOURCES,
	AgentSkills,
	AgentSubagents,
	RequestedAgentSubagents,
	RequiresActionTimeoutSeconds,
	AgentGitIdentity,
	AgentDefaultModelSpendLimit,
	AgentMemoryStores,
	AgentMaxIdenticalToolCalls,
	AgentMaxToolCallsPerTurn,
	AgentStreamIdleTimeoutSeconds,
	AgentTurnTimeoutSeconds,
	MAX_AGENT_MEMORY_STORES,
	HandoffTools,
	MAX_HANDOFF_TOOLS,
	MIN_REQUIRES_ACTION_TIMEOUT_SECONDS,
	MAX_REQUIRES_ACTION_TIMEOUT_SECONDS,
	MAX_AGENT_SKILLS,
	MemoryStoreResource,
	MemoryContent,
	RecordedMemoryPath,
	MemoryId,
	MemoryIndexEntry,
	MemoryPath,
	MemorySnapshot,
	MemoryStoreDescription,
	MemoryStoreId,
	MemoryStoreName,
	MemoryStoreSnapshot,
	ResourceMetadata,
	ResourceMetadataInput,
	ResourceMetadataPatch,
	NonEmptyString,
	PositiveInt,
	RepositoryTokenText,
	ResourceId,
	Timezone,
	ResourceListCursor,
	SessionEventFields,
	SessionRemovedResources,
	TurnContext,
	TurnCost,
	SessionId,
	SessionResourceId,
	SessionSnapshot,
	SessionModelSpendLimit,
	RunModelSpendLimit,
	SessionStatus,
	SessionKey,
	SessionTitle,
	hasNoControlCharacters,
	isNotBlank,
	MAX_METADATA_KEY_LENGTH,
	MAX_METADATA_PAIRS,
	MAX_METADATA_VALUE_LENGTH,
	Sha256Hex,
	SystemMessageContent,
	TextBlocks,
	InputBlock,
	MAX_IMAGE_INPUT_BYTES,
	MAX_MESSAGE_IMAGES,
	VaultDisplayName,
	VaultId,
	VaultSnapshot,
	MAX_WEBHOOK_EVENT_TYPES,
	WebhookDeliveryId,
	WebhookDeliveryOutcome,
	WebhookDeliveryStatus,
	WebhookDescription,
	WebhookEndpointStatus,
	WebhookEventId,
	WebhookEventSubscription,
	WebhookFilters,
	WebhookId,
	WebhookUrl,
	AgentToolset,
	BROWSER_TOOL_NAMES,
	BrowserToolset,
	BUILTIN_TOOL_NAMES,
	BUILTIN_TOOL_SERVER,
	SUBAGENT_TOOL_NAMES,
	CustomTool,
	CustomToolName,
	CustomToolUrl,
	McpToolset,
	MAX_CUSTOM_TOOLS,
	MAX_OPENAPI_TOOLSETS,
	McpServerName,
	OpenApiBaseUrl,
	OpenApiDocumentUrl,
	OpenApiSelection,
	OpenApiOperation,
	MAX_OPENAPI_OPERATIONS,
	OpenApiToolset,
	MAX_CUSTOM_TOOL_INPUT_SCHEMA_LENGTH,
	GitHubRepositoryParams,
	MemoryStoreParams,
	ArtifactMountParams,
	SkillMountParams,
	FileMountParams,
	McpServerCredentialBindings,
	SessionVaultIds,
	AutomationRepositoryParams,
	AutomationSessionResource,
	AutomationSessionResourceInput,
	AutomationCustomTools,
	AutomationApprovals,
	AutomationSessionInputs,
	ApiKey,
	ApiKeyId,
	ApiKeyName,
	ApiKeyScope,
	AuditExportResponse,
	AuditVerifyResponse,
	Budget,
	BudgetEffect,
	BudgetAction,
	BudgetStop,
	OutputGrade,
	BudgetId,
	BudgetMetric,
	BudgetName,
	BudgetScopeKind,
	BudgetWindowKind,
	DeletedWorkspace,
	ListApiKeysResponse,
	ListAuditResponse,
	EvaluatedPermission,
	PermissionSource,
	ListBudgetsResponse,
	ListUsageResponse,
	ListWorkspacesResponse,
	UsageGroupBy,
	UsageSeriesGranularity,
	UsageSeriesResponse,
	WORKSPACE_DEFAULT_MODEL,
	WORKSPACE_FAST_MODEL,
	Workspace,
	WorkspaceAdmissionReason,
	WorkspaceDescription,
	WorkspaceEventArchiveAfterTurns,
	WorkspaceId,
	WorkspaceName,
	WorkspaceMaxRunningSessions,
	WorkspaceNewWork,
	WorkspaceRequestsPerMinute,
	AutomationQuestion,
	DecisionsResponse,
	MAX_DECISIONS_PER_REQUEST,
	MAX_AUTOMATION_MODEL_LENGTH,
} from "./Schemas.ts"
import type { SessionEventType } from "./Schemas.ts"

/** HTTP header name carrying the server-generated request identifier. */
export const REQUEST_ID_HEADER = "request-id"

const isErrorIndex = Schema.is(ErrorIndex)

/** Union of HTTP status codes returned by endpoint handlers. */
export type HandlerErrorStatus = keyof typeof HANDLER_ERROR_TYPES
/** Union of API error type strings produced by endpoint handlers. */
export type HandlerErrorType = (typeof HANDLER_ERROR_TYPES)[HandlerErrorStatus]
/** Union of all API error type strings across every HTTP error status. */
export type ApiErrorType = (typeof ERROR_TYPES)[ErrorStatus]

export { ERROR_CODES, ERROR_TYPES, HANDLER_ERROR_TYPES } from "./ErrorCodes.ts"
export type { ErrorCode } from "./ErrorCodes.ts"

/** Union of decoded API error envelope payloads across all HTTP error statuses. */
export type ApiError = (typeof ERRORS)[ErrorStatus]["Type"]
/** Union of decoded API error envelope payloads produced by endpoint handlers. */
export type HandlerError = (typeof ERRORS)[HandlerErrorStatus]["Type"]

interface ApiErrorExtra {
	readonly budget_effect?: BudgetEffect
	readonly code?: ErrorCode
	readonly resource_id?: string
	readonly automation_id?: AutomationId
	readonly accepted?: ReadonlyArray<unknown>
	readonly failed_index?: number
	readonly unconfirmed_index?: number
}

const makeError =
	<const S extends ErrorStatus>(status: S) =>
	(
		message: string,
		request_id: RequestId,
		{ code, resource_id, automation_id, budget_effect, ...extra }: ApiErrorExtra = {},
	) => ({
		type: "error" as const,
		error: {
			type: ERROR_TYPES[status],
			message,
			...(code === undefined ? {} : { code }),
			...((status === 404 || status === 409) && resource_id !== undefined ? { resource_id } : {}),
			...(status === 409 && budget_effect !== undefined ? { budget_effect } : {}),
			...(status === 409 && automation_id !== undefined ? { automation_id } : {}),
		},
		request_id: RequestId.make(request_id),
		...extra,
	})

type ErrorFactories = {
	readonly [S in ErrorStatus]: (
		message: string,
		request_id: RequestId,
		extra?: ApiErrorExtra,
	) => (typeof ERRORS)[S]["Type"]
}

const ERROR_FACTORIES = {
	400: makeError(400),
	401: makeError(401),
	403: makeError(403),
	404: makeError(404),
	406: makeError(406),
	409: makeError(409),
	413: makeError(413),
	415: makeError(415),
	429: makeError(429),
	500: makeError(500),
	503: makeError(503),
} satisfies ErrorFactories

/** Builds a typed API error envelope for the given HTTP status, message, and request ID. */
export const apiError = <S extends ErrorStatus>(
	status: S,
	message: string,
	request_id: RequestId,
	extra?: ApiErrorExtra,
): (typeof ERRORS)[S]["Type"] => ERROR_FACTORIES[status](message, request_id, extra)

const HANDLER_ERROR_STATUS_ENTRIES: ReadonlyArray<readonly [HandlerErrorType, HandlerErrorStatus]> =
	[
		[HANDLER_ERROR_TYPES[400], 400],
		[HANDLER_ERROR_TYPES[404], 404],
		[HANDLER_ERROR_TYPES[409], 409],
		[HANDLER_ERROR_TYPES[429], 429],
		[HANDLER_ERROR_TYPES[500], 500],
		[HANDLER_ERROR_TYPES[503], 503],
	]

const ALL_ERROR_STATUS_ENTRIES: ReadonlyArray<readonly [ApiErrorType, ErrorStatus]> = [
	...HANDLER_ERROR_STATUS_ENTRIES,
	[ERROR_TYPES[401], 401],
	[ERROR_TYPES[403], 403],
	[ERROR_TYPES[413], 413],
	[ERROR_TYPES[415], 415],
]

const HANDLER_ERROR_STATUS_BY_TYPE: ReadonlyMap<HandlerErrorType, HandlerErrorStatus> = new Map(
	HANDLER_ERROR_STATUS_ENTRIES,
)

/** Lookup map from API error type strings to their corresponding HTTP status codes. */
export const STATUS_OF_ERROR_TYPE: ReadonlyMap<string, ErrorStatus> = new Map(
	ALL_ERROR_STATUS_ENTRIES,
)

/** Tuple of all supported API error type string literals. */
export const API_ERROR_TYPE_LITERALS = [
	ERROR_TYPES[400],
	ERROR_TYPES[401],
	ERROR_TYPES[403],
	ERROR_TYPES[404],
	ERROR_TYPES[406],
	ERROR_TYPES[409],
	ERROR_TYPES[413],
	ERROR_TYPES[415],
	ERROR_TYPES[429],
	ERROR_TYPES[500],
	ERROR_TYPES[503],
] as const

/** Type guard that checks whether an unknown value is a recognized API error type string. */
export const isApiErrorType = (type: unknown): type is ApiErrorType =>
	typeof type === "string" && STATUS_OF_ERROR_TYPE.has(type)

/** Returns the HTTP status code for an API error type, defaulting to 500. */
export const statusOfErrorType = (type: ApiErrorType): ErrorStatus =>
	STATUS_OF_ERROR_TYPE.get(type) ?? 500

/** Returns the HTTP status code corresponding to a decoded API error envelope. */
export const statusOf = (error: ApiError): ErrorStatus => statusOfErrorType(error.error.type)

const HandlerErrorInput = Schema.Struct({
	type: Schema.Literal("error"),
	error: Schema.Struct({
		type: Schema.Literals([
			HANDLER_ERROR_TYPES[400],
			HANDLER_ERROR_TYPES[404],
			HANDLER_ERROR_TYPES[409],
			HANDLER_ERROR_TYPES[429],
			HANDLER_ERROR_TYPES[500],
			HANDLER_ERROR_TYPES[503],
		]),
		message: Schema.String,
		code: Schema.optional(ErrorCodeSchema),
		resource_id: Schema.optional(Schema.String),
		automation_id: Schema.optional(AutomationId),
		budget_effect: Schema.optional(Schema.toType(BudgetEffect)),
	}),
	accepted: Schema.optional(ErrorAccepted),
	failed_index: Schema.optional(ErrorIndex),
	unconfirmed_index: Schema.optional(ErrorIndex),
})

const decodeHandlerErrorInput = Schema.decodeUnknownOption(HandlerErrorInput)

/** Decodes an unknown error value into a normalized `HandlerError` envelope, or returns undefined. */
export const parseHandlerError = (
	err: unknown,
	request_id: RequestId,
): HandlerError | undefined => {
	const decoded = decodeHandlerErrorInput(err)
	if (Option.isNone(decoded)) {
		return undefined
	}
	const { error, accepted, failed_index, unconfirmed_index } = decoded.value
	const status = HANDLER_ERROR_STATUS_BY_TYPE.get(error.type) ?? 500
	return apiError(status, error.message, request_id, {
		...(error.code === undefined ? {} : { code: error.code }),
		...(error.resource_id === undefined ? {} : { resource_id: error.resource_id }),
		...(error.budget_effect === undefined ? {} : { budget_effect: error.budget_effect }),
		...(error.automation_id === undefined ? {} : { automation_id: error.automation_id }),
		...(accepted === undefined ? {} : { accepted }),
		...(failed_index === undefined ? {} : { failed_index }),
		...(unconfirmed_index === undefined ? {} : { unconfirmed_index }),
	})
}

/** Redacted summary of an API error envelope safe for structured logging. */
export interface LoggableApiFailure {
	readonly error_type: ApiErrorType | "unknown"
	readonly accepted_count?: number
	readonly failed_index?: number
	readonly unconfirmed_index?: number
}

/** Extracts a log-safe failure summary from an unknown error envelope, or returns null. */
export const redactApiErrorEnvelope = (error: unknown): LoggableApiFailure | null => {
	if (typeof error !== "object" || error === null || !("type" in error) || error.type !== "error") {
		return null
	}
	const nestedError =
		"error" in error && typeof error.error === "object" && error.error !== null
			? error.error
			: undefined
	const errorType: ApiErrorType | "unknown" =
		nestedError !== undefined && "type" in nestedError && isApiErrorType(nestedError.type)
			? nestedError.type
			: "unknown"
	const acceptedCount =
		"accepted" in error && Array.isArray(error.accepted) ? error.accepted.length : undefined
	const failedIndex =
		"failed_index" in error && isErrorIndex(error.failed_index) ? error.failed_index : undefined
	const unconfirmedIndex =
		"unconfirmed_index" in error && isErrorIndex(error.unconfirmed_index)
			? error.unconfirmed_index
			: undefined
	return {
		error_type: errorType,
		...(acceptedCount === undefined ? {} : { accepted_count: acceptedCount }),
		...(failedIndex === undefined ? {} : { failed_index: failedIndex }),
		...(unconfirmedIndex === undefined ? {} : { unconfirmed_index: unconfirmedIndex }),
	}
}

/** A download's answers: the whole file, one requested byte range, or 304 for a matching validator. */
const RANGED_DOWNLOAD = [
	HttpApiSchema.StreamUint8Array(),
	Schema.Uint8Array.pipe(
		HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
		HttpApiSchema.status(206),
	),
	HttpApiSchema.Empty(304).annotate({
		description: "The file matches the supplied validator",
	}),
] as const

const FILE_BYTES = { "*/*": { schema: { type: "string", format: "binary" } } }

/** Documents a download's bytes, which are sent as the file's own media type, and its 416, which has no body. */
const withDownloadAnswers = <O extends { readonly responses?: unknown }>(operation: O) => {
	const responses: unknown = operation.responses
	return {
		...operation,
		responses: {
			...(typeof responses === "object" ? responses : {}),
			200: {
				description: "The complete file; Content-Type names its media type",
				content: FILE_BYTES,
			},
			206: { description: "The requested byte range", content: FILE_BYTES },
			416: {
				description: "The requested range does not overlap the file.",
				headers: {
					"Content-Range": {
						description: "The complete file size in the form bytes */size.",
						schema: { type: "string" },
					},
				},
			},
		},
	}
}
/** Effect service tag identifying whether the caller used the root key, a named key or a session token. */
export class ApiCaller extends Context.Service<ApiCaller, "root" | "named" | "session">()(
	"@checkfu/api/ApiCaller",
) {}

/** HTTP API middleware enforcing bearer or API-key authentication and providing `ApiCaller`. */
export class Authentication extends HttpApiMiddleware.Service<
	Authentication,
	{ provides: ApiCaller }
>()("@checkfu/api/Authentication", {
	security: {
		bearer: HttpApiSecurity.bearer,
		apiKey: HttpApiSecurity.apiKey({ in: "header", key: "x-api-key" }),
	},
	error: [ERRORS[401], ERRORS[403], ERRORS[429], ERRORS[503]],
}) {}

/** HTTP API middleware resolving and validating the active workspace scope for a request. */
export class WorkspaceScope extends HttpApiMiddleware.Service<WorkspaceScope>()(
	"@checkfu/api/WorkspaceScope",
	{
		error: [ERRORS[400], ERRORS[403], ERRORS[404], ERRORS[409], ERRORS[429]],
	},
) {}

/** Effect service tag holding the redacted bearer credential of an authenticated runner. */
export class RunnerCredential extends Context.Service<
	RunnerCredential,
	Redacted.Redacted<string>
>()("@checkfu/api/RunnerCredential") {}

/** HTTP API middleware authenticating runner bearer keys and providing `RunnerCredential`. */
export class RunnerAuthentication extends HttpApiMiddleware.Service<
	RunnerAuthentication,
	{ provides: RunnerCredential }
>()("@checkfu/api/RunnerAuthentication", {
	security: { runnerKey: HttpApiSecurity.bearer },
	error: ERRORS[401],
}) {}

/** HTTP API middleware enforcing payload size limits on runner work endpoints. */
export class WorkBodyLimit extends HttpApiMiddleware.Service<WorkBodyLimit>()(
	"@checkfu/api/WorkBodyLimit",
	{ error: ERRORS[413] },
) {}

/** HTTP API middleware performing top-level request validation across all API groups. */
export class RequestValidation extends HttpApiMiddleware.Service<RequestValidation>()(
	"@checkfu/api/RequestValidation",
	{ error: [ERRORS[400], ERRORS[500]] },
) {}

/** HTTP API middleware enforcing payload size limits on agent mutation endpoints. */
export class AgentBodyLimit extends HttpApiMiddleware.Service<AgentBodyLimit>()(
	"@checkfu/api/AgentBodyLimit",
) {}

/** HTTP API middleware enforcing payload size limits on session event batch submissions. */
export class EventBatchBodyLimit extends HttpApiMiddleware.Service<EventBatchBodyLimit>()(
	"@checkfu/api/EventBatchBodyLimit",
) {}

/** HTTP API middleware enforcing payload size limits on artifact creation and version endpoints. */
export class ArtifactBodyLimit extends HttpApiMiddleware.Service<ArtifactBodyLimit>()(
	"@checkfu/api/ArtifactBodyLimit",
	{ error: ERRORS[413] },
) {}

/** HTTP API middleware enforcing payload size limits on file upload endpoints. */
export class FileBodyLimit extends HttpApiMiddleware.Service<FileBodyLimit>()(
	"@checkfu/api/FileBodyLimit",
	{ error: ERRORS[413] },
) {}

const MCP_SERVER_URL =
	/^(?:https:\/\/[^\s/?#@]+|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?)(?:[/?#]\S*)?$/u

/** Normalizes an MCP server URL string by parsing it and stripping any URL fragment. */
export const canonicalMcpServerUrl = (input: string): string => {
	const url = new URL(input)
	url.hash = ""
	return url.href
}

const McpServerUrlInput = Schema.String.check(
	Schema.makeFilter((input) => URL.canParse(input) || "a URL that can be parsed"),
	Schema.isMaxLength(MAX_MCP_SERVER_URL_LENGTH),
	Schema.isPattern(MCP_SERVER_URL, { expected: "an https:// URL of an MCP server" }),
).pipe(
	Schema.decodeTo(McpServerUrl, {
		decode: SchemaGetter.transform(canonicalMcpServerUrl),
		encode: SchemaGetter.passthrough(),
	}),
)

const distinct = <A>(key: (item: A) => string | undefined, twice: (key: string) => string) =>
	Schema.makeFilter<ReadonlyArray<A>>((items) => {
		const seen = new Set<string>()
		for (const item of items) {
			const name = key(item)
			if (name !== undefined) {
				if (seen.has(name)) {
					return twice(name)
				}
				seen.add(name)
			}
		}
		return true
	})

const notBuiltinServer = (kind: string) =>
	Schema.makeFilter(
		(name: string) =>
			name !== BUILTIN_TOOL_SERVER ||
			`The ${kind} name "${BUILTIN_TOOL_SERVER}" is reserved for built-in tools.`,
	)

const McpServersInput = Schema.Array(
	Schema.Struct({
		...McpServer.fields,
		name: McpServer.fields.name.check(notBuiltinServer("MCP server")),
		url: McpServerUrlInput,
	}),
).check(
	distinct(
		(server: McpServer) => server.name,
		(name) => `Two MCP servers are named "${name}".`,
	),
	Schema.isMaxLength(MAX_MCP_SERVERS),
)

/** Tool names reserved by the platform that cannot be claimed by custom tools. */
export const RESERVED_TOOL_NAMES: ReadonlyArray<string> = [
	...BUILTIN_TOOL_NAMES,
	"run_code",
	"tool_search",
	"subagent",
	...SUBAGENT_TOOL_NAMES,
	"request_connection",
]

const connectorConfigs = (kind: "mcp_toolset" | "openapi_toolset") =>
	Schema.optionalKey(
		McpToolset.fields.configs.schema.check(
			Schema.makeFilter((configs) => {
				const seen = new Set<string>()
				for (const config of configs) {
					const { match, name } = config
					const key = (match ?? "exact") + ":" + name
					if (seen.has(key)) {
						return `The ${kind} configures "${name}" twice.`
					}
					seen.add(key)
					if (match === undefined) {
						continue
					}
					if (config.enabled !== undefined || config.idempotent !== undefined) {
						return "Only an exact tool name can configure enabled or idempotent."
					}
					if (match === "prefix") {
						if (config.permission_policy === undefined) {
							return "A prefix needs a permission_policy."
						}
					} else {
						if (config.permission_policy !== undefined) {
							return "An exclusion uses the default permission policy."
						}
						if (!configs.some((item) => item.match === "prefix" && name.startsWith(item.name))) {
							return `The exclusion "${name}" matches no prefix.`
						}
						if (
							configs.some(
								(item) =>
									item.match === undefined &&
									item.name === name &&
									item.permission_policy !== undefined,
							)
						) {
							return `An exact policy already covers the exclusion "${name}".`
						}
					}
				}
				return true
			}),
		),
	)
const McpToolsetInput = Schema.Struct({
	...McpToolset.fields,
	configs: connectorConfigs("mcp_toolset"),
})

/** The addresses a tool declaration may name: a request's name public hosts, a saved draft's are read whatever their host. */
interface ToolAddresses {
	readonly custom: typeof CustomToolUrl
	readonly base: typeof OpenApiBaseUrl
	readonly document: typeof OpenApiDocumentUrl
	readonly accepts: (url: string) => boolean
}

const requestAddresses: ToolAddresses = {
	custom: CustomToolUrl,
	base: OpenApiBaseUrl,
	document: OpenApiDocumentUrl,
	accepts: hasPublicHost,
}

const draftAddresses: ToolAddresses = {
	custom: CustomTool.fields.url.schema,
	base: OpenApiToolset.fields.base_url,
	document: Schema.String.check(
		Schema.isMaxLength(MAX_MCP_SERVER_URL_LENGTH),
		Schema.makeFilter(isHttpsServerAndPath),
	),
	accepts: () => true,
}

const customToolInput = ({ custom }: ToolAddresses) =>
	Schema.Struct({
		...CustomTool.fields,
		url: Schema.optionalKey(custom),
		name: CustomToolName.check(
			Schema.makeFilter(
				(name) =>
					(!RESERVED_TOOL_NAMES.includes(name) && !name.startsWith("mcp__")) ||
					`The custom tool name "${name}" is taken by a built-in tool.`,
			),
		),
		input_schema: Schema.JsonObject.check(
			Schema.makeFilter(
				(schema) => schema["type"] === "object" || 'An input_schema must have type "object".',
			),
			Schema.makeFilter(
				(schema) =>
					JSON.stringify(schema).length <= MAX_CUSTOM_TOOL_INPUT_SCHEMA_LENGTH ||
					`An input_schema is at most ${MAX_CUSTOM_TOOL_INPUT_SCHEMA_LENGTH} characters of JSON.`,
			),
		),
	})

/** Maximum byte size allowed for an unfiltered OpenAPI document import (4 MiB). */
export const MAX_OPENAPI_DOCUMENT_BYTES = 4 * 1024 * 1024
/** Maximum byte size allowed for an OpenAPI document import with a non-empty include filter (16 MiB). */
export const MAX_SELECTED_OPENAPI_DOCUMENT_BYTES = 16 * 1024 * 1024

const openApiConfigs = connectorConfigs("openapi_toolset")

const OpenApiName = McpServerName.check(notBuiltinServer("openapi_toolset"))

const openApiImportFields = ({ base }: ToolAddresses) => ({
	type: Schema.Literal("openapi_toolset"),
	name: OpenApiName,
	base_url: Schema.optionalKey(
		base.annotate({
			description:
				"Where the API is served. Defaults to the document's first https server without variables.",
		}),
	),
	include: Schema.optionalKey(OpenApiSelection),
	default_config: OpenApiToolset.fields.default_config,
	configs: openApiConfigs,
})

const routingKey = (issue: SchemaIssue.Issue): readonly [PropertyKey, string] | undefined => {
	switch (issue._tag) {
		case "Composite":
			return issue.issues[0] === undefined ? undefined : routingKey(issue.issues[0])
		case "Encoding":
			return routingKey(issue.issue)
		case "Pointer":
			return issue.path.length === 1 && issue.path[0] !== undefined
				? [issue.path[0], issue.issue._tag]
				: undefined
		default:
			return undefined
	}
}

// Of an openapi_toolset that failed each of its forms, the one form its keys pick, or one refusal.
const OPENAPI_TOOLSET_FORM_KEYS = ["operations", "document", "document_url"] as const

const pickOpenApiForm = (issues: ReadonlyArray<SchemaIssue.Issue>): SchemaIssue.Issue => {
	const chosen = issues.filter((member, index) => {
		const found = routingKey(member)
		return !(
			(found?.[1] === "MissingKey" && found[0] === OPENAPI_TOOLSET_FORM_KEYS[index]) ||
			(found?.[1] === "UnexpectedKey" && OPENAPI_TOOLSET_FORM_KEYS.some((key) => key === found[0]))
		)
	})
	const [first] = chosen
	return first !== undefined && chosen.every((member) => formatIssue(member) === formatIssue(first))
		? first
		: new SchemaIssue.InvalidValue({
				message: "An openapi_toolset needs exactly one of operations, document or document_url.",
			})
}

// The union tries only the members of the tool's type: none for an unknown type, the three
// openapi_toolset forms for that type, and one member for every other type.
const routeToolIssue = (issue: SchemaIssue.Issue): SchemaIssue.Issue => {
	if (issue._tag !== "AnyOf") {
		return issue
	}
	if (issue.issues.length === 0) {
		return new SchemaIssue.Pointer(
			["type"],
			new SchemaIssue.InvalidValue({ message: `Expected one of ${TOOL_TYPES.join(", ")}` }),
		)
	}
	return issue.issues.length === OPENAPI_TOOLSET_FORM_KEYS.length
		? pickOpenApiForm(issue.issues)
		: issue
}

const openApiToolsetInputs = (urls: ToolAddresses) =>
	[
		Schema.Struct({
			operations: Schema.Array(
				Schema.Struct({
					...OpenApiOperation.fields,
					input_schema: Schema.optionalKey(
						Schema.JsonObject.annotate({
							description:
								"Types for the parameters and body. The stored input_schema is rebuilt from parameters and body, taking member types from here.",
						}),
					),
				}),
			).check(
				Schema.isMinLength(1),
				Schema.isMaxLength(MAX_OPENAPI_OPERATIONS),
				distinct(
					(operation: { readonly name: string }) => operation.name,
					(name) => `An openapi_toolset has two operations named "${name}".`,
				),
			),
			...Struct.omit(OpenApiToolset.fields, ["operations"]),
			base_url: urls.base,
			name: OpenApiName,
			configs: openApiConfigs,
		}).check(
			Schema.makeFilter(({ source, sign_in }) => {
				const addresses = [
					[["source", "base_url"], source?.base_url],
					[
						["source", "document_url"],
						source !== undefined && "document_url" in source ? source.document_url : undefined,
					],
					[["sign_in", "base_url"], sign_in?.base_url],
				] as const
				const found = addresses.find(([, url]) => url !== undefined && !urls.accepts(url))
				return found && { path: found[0], issue: "Use a public HTTPS address." }
			}),
		),
		Schema.Struct({
			document: Schema.JsonObject.annotate({
				description:
					"The API's Swagger 2.0, OpenAPI 3.0, or OpenAPI 3.1 document, read once when the version is created.",
			}),
			...openApiImportFields(urls),
		}),
		Schema.Struct({
			document_url: urls.document.annotate({
				description: `A public HTTPS URL serving an Swagger 2.0, OpenAPI 3.0, or OpenAPI 3.1 document. The limit is ${MAX_OPENAPI_DOCUMENT_BYTES} bytes, or ${MAX_SELECTED_OPENAPI_DOCUMENT_BYTES} bytes with a nonempty include operation or tag selection. It is read once when the version is created.`,
			}),
			...openApiImportFields(urls),
		}),
	] as const

const AgentToolsetInput = Schema.Struct({
	...AgentToolset.fields,
	configs: Schema.optionalKey(
		AgentToolset.fields.configs.schema.check(
			distinct(
				(config: { readonly name: string }) => config.name,
				(name) => `An agent_toolset configures "${name}" twice.`,
			),
		),
	),
})

const BrowserToolsetInput = Schema.Struct({
	...BrowserToolset.fields,
	configs: Schema.optionalKey(
		BrowserToolset.fields.configs.schema.check(
			distinct(
				(config: { readonly name: string }) => config.name,
				(name) => `A browser_toolset configures "${name}" twice.`,
			),
		),
	),
})

const TOOL_TYPES = [McpToolset, CustomTool, OpenApiToolset, AgentToolset, BrowserToolset].map(
	(member) => member.fields.type.literal,
)

const agentToolInput = (urls: ToolAddresses) =>
	Schema.Union([
		McpToolsetInput,
		customToolInput(urls),
		...openApiToolsetInputs(urls),
		AgentToolsetInput,
		BrowserToolsetInput,
	]).pipe(
		Schema.middlewareDecoding((decoded) => Effect.mapError(decoded, routeToolIssue)),
		Schema.middlewareEncoding((encoded) => Effect.mapError(encoded, routeToolIssue)),
	)

/** Schema for a single tool or toolset declaration accepted when creating or updating an agent. */
export const AgentToolInput = agentToolInput(requestAddresses)
/** Decoded type for a single agent tool or toolset input declaration. */
export type AgentToolInput = typeof AgentToolInput.Type

const agentToolsInput = (tool: typeof AgentToolInput) =>
	Schema.Array(tool).check(
		distinct(
			(tool: AgentToolInput) => (tool.type === "mcp_toolset" ? tool.mcp_server_name : undefined),
			(name) => `Two mcp_toolset entries name "${name}".`,
		),
		distinct(
			(tool: AgentToolInput) => (tool.type === "custom" ? tool.name : undefined),
			(name) => `Two custom tools are named "${name}".`,
		),
		distinct(
			(tool: AgentToolInput) => (tool.type === "openapi_toolset" ? tool.name : undefined),
			(name) => `Two openapi_toolset entries are named "${name}".`,
		),
		Schema.makeFilter(
			(tools: ReadonlyArray<AgentToolInput>) =>
				tools.filter((tool) => tool.type === "custom").length <= MAX_CUSTOM_TOOLS ||
				`An agent has at most ${MAX_CUSTOM_TOOLS} custom tools.`,
		),
		Schema.makeFilter(
			(tools: ReadonlyArray<AgentToolInput>) =>
				tools.filter((tool) => tool.type === "openapi_toolset").length <= MAX_OPENAPI_TOOLSETS ||
				`An agent has at most ${MAX_OPENAPI_TOOLSETS} openapi_toolset entries.`,
		),
		Schema.makeFilter(
			(tools: ReadonlyArray<AgentToolInput>) =>
				tools.filter((tool) => tool.type === "agent_toolset").length <= 1 ||
				"An agent has at most one agent_toolset entry.",
		),
		Schema.makeFilter(
			(tools: ReadonlyArray<AgentToolInput>) =>
				tools.filter((tool) => tool.type === "browser_toolset").length <= 1 ||
				"An agent has at most one browser_toolset entry.",
		),
		Schema.makeFilter((tools: ReadonlyArray<AgentToolInput>) => {
			if (!tools.some((tool) => tool.type === "browser_toolset")) {
				return true
			}
			const taken = tools.find(
				(tool) =>
					tool.type === "custom" &&
					(BROWSER_TOOL_NAMES as ReadonlyArray<string>).includes(tool.name),
			)
			return (
				taken === undefined ||
				taken.type !== "custom" ||
				`A custom tool cannot be named "${taken.name}" on an agent with a browser_toolset.`
			)
		}),
		Schema.isMaxLength(MAX_MCP_SERVERS + MAX_CUSTOM_TOOLS + MAX_OPENAPI_TOOLSETS + 2),
	)

const AgentToolsInput = agentToolsInput(AgentToolInput)

/** HTTP API middleware enforcing payload size limits on memory endpoints. */
export class MemoryBodyLimit extends HttpApiMiddleware.Service<MemoryBodyLimit>()(
	"@checkfu/api/MemoryBodyLimit",
) {}

/** Marks an endpoint whose body fields are all optional, so a request may leave the body out. */
export const OmittableBody = Context.Reference<boolean>("@checkfu/api/OmittableBody", {
	defaultValue: () => false,
})

const omittableBody = Context.make(OmittableBody, true).pipe(
	Context.add(OpenApi.Transform, (operation: { readonly requestBody?: object }) => ({
		...operation,
		requestBody: { ...operation.requestBody, required: false },
	})),
)

/** HTTP API middleware enforcing payload size limits on session, eval set, environment and automation endpoints. */
export class SessionBodyLimit extends HttpApiMiddleware.Service<SessionBodyLimit>()(
	"@checkfu/api/SessionBodyLimit",
) {}

const ModelIdInput = NonEmptyString.check(isNotBlank("Model ID"))
const ModelInput = Schema.Union([
	ModelIdInput,
	Schema.Struct({
		...AgentModelWithCredential.fields,
		id: ModelIdInput.annotate({
			description: `Model ID. "${WORKSPACE_DEFAULT_MODEL}" and "${WORKSPACE_FAST_MODEL}" name the workspace's default_model and default_fast_model: each session takes the model set when it opens. They take no provider_credential_id or fallbacks.`,
		}),
		provider_credential_id: Schema.optionalKey(Schema.NullOr(ProviderCredentialId)),
	}),
])

const RepliesOnlyInput = Schema.optionalKey(
	Schema.Boolean.annotate({
		description:
			"Run turns without advertising or executing Checkfu Session tools. Defaults to false.",
	}),
)

const HANDOFF_TOOLS_DESCRIPTION = `Tool names, custom tools included, that hand the work to a person. A run whose last successful tool call is one of them is marked handed_off. A name that is no platform, browser or custom tool of the agent is refused, unless the agent has MCP servers or OpenAPI toolsets, whose tool names are not known ahead. Up to ${MAX_HANDOFF_TOOLS}. Defaults to none.`
const REQUIRES_ACTION_TIMEOUT_DESCRIPTION = `How long a call may wait for a tool confirmation or a custom tool result, in seconds (${MIN_REQUIRES_ACTION_TIMEOUT_SECONDS} to ${MAX_REQUIRES_ACTION_TIMEOUT_SECONDS}). When it passes, the call does not run (a custom tool returns an error), the model is told nobody answered, and the turn goes on. A later answer is refused. Defaults to no limit.`

/** Request body schema for creating a new agent. */
export const CreateAgentBody = Schema.Struct({
	name: AgentName.check(isNotBlank("Agent name"), hasNoControlCharacters).annotate({
		description: "Human-readable agent name",
	}),
	replies_only: RepliesOnlyInput,
	model: ModelInput.annotate({
		description: "Model ID string or an object with an ID and optional provider credential",
	}),
	system: Schema.optionalKey(
		Schema.NullOr(AgentSystem).annotate({ description: "System prompt text" }),
	),
	description: Schema.optionalKey(
		Schema.NullOr(AgentDescription).annotate({ description: "Agent description" }),
	),
	metadata: Schema.optionalKey(
		ResourceMetadataInput.annotate({ description: "Up to 16 string key/value pairs" }),
	),
	mcp_servers: Schema.optionalKey(
		McpServersInput.annotate({
			description:
				"MCP servers whose tools the agent may use. Each tool is offered as mcp__<server>__<tool>. Without an mcp_toolset for a server, its calls ask for approval first, except those a catalog server marks as read-only.",
		}),
	),
	tools: Schema.optionalKey(
		AgentToolsInput.annotate({
			description:
				"Permission policies for MCP servers' tools (mcp_toolset), HTTP APIs described by an OpenAPI document (openapi_toolset), and custom tools the caller's application runs (custom).",
		}),
	),
	skills: Schema.optionalKey(
		AgentSkills.annotate({
			description: `Skills mounted into every session of this agent, up to ${MAX_AGENT_SKILLS}. A session's own skill resource for the same artifact replaces the agent's.`,
		}),
	),
	subagents: Schema.optionalKey(
		Schema.NullOr(RequestedAgentSubagents).annotate({
			description:
				"Let the agent delegate tasks to subagents. Each subagent is a copy of this agent or one of the listed agents. Defaults to null (off).",
		}),
	),
	requires_action_timeout_seconds: Schema.optionalKey(
		RequiresActionTimeoutSeconds.annotate({ description: REQUIRES_ACTION_TIMEOUT_DESCRIPTION }),
	),
	git_identity: Schema.optionalKey(AgentGitIdentity),
	default_model_spend_limit_micro_usd: Schema.optionalKey(AgentDefaultModelSpendLimit),
	memory_stores: Schema.optionalKey(
		AgentMemoryStores.annotate({
			description: `Memory stores mounted into every session of this agent, up to ${MAX_AGENT_MEMORY_STORES}. {"type":"default"} is the agent's own store, made the first time a session needs it. A session's own mount of the same store replaces the agent's.`,
		}),
	),
	turn_timeout_seconds: Schema.optionalKey(AgentTurnTimeoutSeconds),
	stream_idle_timeout_seconds: Schema.optionalKey(AgentStreamIdleTimeoutSeconds),
	max_identical_tool_calls: Schema.optionalKey(AgentMaxIdenticalToolCalls),
	max_tool_calls_per_turn: Schema.optionalKey(AgentMaxToolCallsPerTurn),
	handoff_tools: Schema.optionalKey(
		HandoffTools.annotate({ description: HANDOFF_TOOLS_DESCRIPTION }),
	),
})
/** Decoded request body type for creating a new agent. */
export type CreateAgentBody = typeof CreateAgentBody.Type

const REPLACEMENT_SUBAGENTS_DESCRIPTION = "Replacement subagent settings. null turns subagents off."

/** Request body schema for updating an agent and creating a new version. */
export const UpdateAgentBody = Schema.Struct({
	version: Schema.optionalKey(
		PositiveInt.annotate({
			description: "Apply the update only if the agent is still at this version",
		}),
	),
	target: Schema.optionalKey(
		Schema.Literals(["published", "draft"]).annotate({
			description:
				'"published" (the default) saves the change as a new version that new sessions use. "draft" keeps it on the agent without a new version, until a publish call or an experiment turns the draft into one; a draft itself never reaches a session.',
		}),
	),
	name: Schema.optionalKey(
		AgentName.check(isNotBlank("Agent name"), hasNoControlCharacters).annotate({
			description: "Updated agent name",
		}),
	),
	replies_only: RepliesOnlyInput,
	model: Schema.optionalKey(
		ModelInput.annotate({
			description:
				"Updated model ID string or an object with an ID and optional provider credential",
		}),
	),
	system: Schema.optionalKey(
		Schema.NullOr(AgentSystem).annotate({ description: "Updated system prompt text" }),
	),
	description: Schema.optionalKey(
		Schema.NullOr(AgentDescription).annotate({
			description: "Updated agent description",
		}),
	),
	metadata: Schema.optionalKey(
		Schema.NullOr(ResourceMetadataPatch).annotate({
			description:
				"Set or update keys. A null value removes a key and a null map clears all keys. The resulting map may contain up to 16 pairs.",
		}),
	),
	mcp_servers: Schema.optionalKey(
		McpServersInput.annotate({ description: "Replacement list of the agent's MCP servers" }),
	),
	tools: Schema.optionalKey(
		AgentToolsInput.annotate({ description: "Replacement list of the agent's tool declarations" }),
	),
	skills: Schema.optionalKey(
		AgentSkills.annotate({ description: "Replacement list of the agent's skills" }),
	),
	subagents: Schema.optionalKey(
		Schema.NullOr(RequestedAgentSubagents).annotate({
			description: REPLACEMENT_SUBAGENTS_DESCRIPTION,
		}),
	),
	requires_action_timeout_seconds: Schema.optionalKey(
		Schema.NullOr(RequiresActionTimeoutSeconds).annotate({
			description: `${REQUIRES_ACTION_TIMEOUT_DESCRIPTION} null removes the limit.`,
		}),
	),
	git_identity: Schema.optionalKey(
		Schema.NullOr(AgentGitIdentity).annotate({
			description: "Replacement git identity. null commits as Checkfu again.",
		}),
	),
	default_model_spend_limit_micro_usd: Schema.optionalKey(
		Schema.NullOr(AgentDefaultModelSpendLimit).annotate({
			description:
				"Replacement default model spend limit for new sessions, in millionths of a US dollar. null removes it.",
		}),
	),
	memory_stores: Schema.optionalKey(
		AgentMemoryStores.annotate({
			description: "Replacement list of the agent's memory stores. [] removes them.",
		}),
	),
	turn_timeout_seconds: Schema.optionalKey(
		Schema.NullOr(AgentTurnTimeoutSeconds).annotate({
			description:
				"Replacement turn time limit in seconds. null gives turns the deployment's limit again.",
		}),
	),
	stream_idle_timeout_seconds: Schema.optionalKey(
		Schema.NullOr(AgentStreamIdleTimeoutSeconds).annotate({
			description:
				"Replacement stream idle timeout in seconds. null gives turns the usual timeout again.",
		}),
	),
	max_identical_tool_calls: Schema.optionalKey(
		Schema.NullOr(AgentMaxIdenticalToolCalls).annotate({
			description: "Replacement limit of identical tool calls in a row. null turns it off.",
		}),
	),
	max_tool_calls_per_turn: Schema.optionalKey(
		Schema.NullOr(AgentMaxToolCallsPerTurn).annotate({
			description:
				"Replacement limit of tool calls in a turn. null gives turns the usual limit again.",
		}),
	),
	handoff_tools: Schema.optionalKey(
		HandoffTools.annotate({
			description: `Replacement list. ${HANDOFF_TOOLS_DESCRIPTION}`,
		}),
	),
})
/** Decoded request body type for updating an agent. */
export type UpdateAgentBody = typeof UpdateAgentBody.Type

/** The fields a draft changes: what an update sends, less its version check and its target. */
export const AgentDraftChanges = Schema.Struct({
	...Struct.omit(UpdateAgentBody.fields, ["version", "target"]),
	name: Schema.optionalKey(AgentName.annotate({ description: "Updated agent name" })),
	tools: Schema.optionalKey(
		agentToolsInput(agentToolInput(draftAddresses)).annotate({
			description: "Replacement list of the agent's tool declarations",
		}),
	),
	subagents: Schema.optionalKey(
		Schema.NullOr(AgentSubagents).annotate({ description: REPLACEMENT_SUBAGENTS_DESCRIPTION }),
	),
})
/** Decoded type of the fields a draft changes. */
export type AgentDraftChanges = typeof AgentDraftChanges.Type

/** A change to an agent that is saved but not published, so no session uses it. */
export const AgentDraft = Schema.Struct({
	base_version: PositiveInt.annotate({
		description: "The agent version the draft was last saved against",
	}),
	updated_at: Schema.DateTimeUtc,
	changes: AgentDraftChanges.annotate({
		description: "The fields the draft changes, as an update sends them",
	}),
}).annotate({ identifier: "AgentDraft" })
/** Decoded type of an agent's draft. */
export type AgentDraft = typeof AgentDraft.Type

/** Restore an earlier immutable version only while the expected head is current. */
export const RollbackAgentBody = Schema.Struct({
	version: PositiveInt.annotate({ description: "Current published version of the agent" }),
	to_version: PositiveInt.annotate({ description: "Earlier version to restore as a new version" }),
})
/** Input for restoring a published agent version. */
export type RollbackAgentBody = typeof RollbackAgentBody.Type

/** Request body schema for publishing an agent's draft. */
export const PublishAgentBody = Schema.Struct({
	version: Schema.optionalKey(
		PositiveInt.annotate({
			description: "Publish only if the agent is still at this version",
		}),
	),
})
/** Decoded request body type for publishing an agent's draft. */
export type PublishAgentBody = typeof PublishAgentBody.Type

const ENVIRONMENT_SECRETS =
	"Reading an environment returns env, so keep an API key or other secret in a vault's environment_variable credential instead."

/** Request body schema for creating a new execution environment. */
export const CreateEnvironmentBody = Schema.Struct({
	name: EnvironmentName.check(isNotBlank("Environment name"), hasNoControlCharacters).annotate({
		description: "Human-readable environment name",
	}),
	description: Schema.optionalKey(
		Schema.NullOr(EnvironmentDescription).annotate({
			description: "Environment description",
		}),
	),
	metadata: Schema.optionalKey(
		ResourceMetadataInput.annotate({ description: "Up to 16 string key/value pairs" }),
	),
	config: Schema.optionalKey(
		EnvironmentConfigInput.annotate({
			description: `Environment configuration. Omitted networking uses the default policy. ${ENVIRONMENT_SECRETS}`,
		}),
	),
})
/** Decoded request body type for creating a new execution environment. */
export type CreateEnvironmentBody = typeof CreateEnvironmentBody.Type

/** Request body schema for updating an existing execution environment. */
export const UpdateEnvironmentBody = Schema.Struct({
	version: Schema.optionalKey(
		PositiveInt.annotate({
			description: "Apply the update only if the environment is still at this version",
		}),
	),
	name: Schema.optionalKey(
		EnvironmentName.check(isNotBlank("Environment name"), hasNoControlCharacters).annotate({
			description: "Updated environment name",
		}),
	),
	description: Schema.optionalKey(
		Schema.NullOr(EnvironmentDescription).annotate({
			description: "Updated environment description",
		}),
	),
	metadata: Schema.optionalKey(
		ResourceMetadataPatch.annotate({
			description: "Set or update keys. A null or empty value removes a key.",
		}),
	),
	config: Schema.optionalKey(
		EnvironmentConfigUpdateInput.annotate({
			description: `The type, when given, must match the saved type; left out, the saved type is kept. Without networking, the saved networking policy is kept and packages, env, files or setup left out keep their saved values. With networking, the configuration is replaced, including its optional packages and setup. ${ENVIRONMENT_SECRETS}`,
		}),
	),
})
/** Decoded request body type for updating an execution environment. */
export type UpdateEnvironmentBody = typeof UpdateEnvironmentBody.Type

const ArtifactFilesField = ArtifactFilesInput.annotate({
	description: "Every file of the version; a new version replaces the whole set",
})

/** Schema identifying a source artifact version from which another artifact version is derived. */
export const ArtifactMadeFrom = Schema.Struct({
	artifact_id: ArtifactId,
	version: PositiveInt,
})
/** Decoded reference to a source artifact version used by `made_from`. */
export type ArtifactMadeFrom = typeof ArtifactMadeFrom.Type

const MadeFromField = Schema.optionalKey(
	ArtifactMadeFrom.annotate({
		description:
			"Start from another artifact version, such as a type. The source supplies its files and any capability declaration. Add files at new paths and leave out artifact.json. The copy survives changes to or deletion of the source",
	}),
)

/** Request body schema for creating a new versioned artifact. */
export const CreateArtifactBody = Schema.Struct({
	name: ArtifactName.check(hasNoControlCharacters).annotate({
		description: "Human-readable artifact name",
	}),
	files: Schema.optionalKey(
		ArtifactFilesField.annotate({
			description:
				"Every file of version 1, or with made_from the files to add to the source's. Send a small file's content inline, or name a file by its id. Required unless made_from is given",
		}),
	),
	made_from: MadeFromField,
})
/** Decoded request body type for creating a new artifact. */
export type CreateArtifactBody = typeof CreateArtifactBody.Type

/** Request body schema for publishing a new version of an existing artifact. */
export const CreateArtifactVersionBody = Schema.Struct({
	version: PositiveInt.annotate({
		description: "Current artifact version for optimistic concurrency",
	}),
	files: Schema.optionalKey(
		ArtifactVersionFilesInput.annotate({
			description:
				"Every file of the version, or with made_from the files to add to the source's; a new version replaces the whole set. Send a small file's content inline, name a file by its id, or keep a file of the current version by its sha256. Required unless made_from is given",
		}),
	),
	made_from: MadeFromField,
})
/** Decoded request body type for publishing a new artifact version. */
export type CreateArtifactVersionBody = typeof CreateArtifactVersionBody.Type

/** A stable name scoped to one agent. */
export const AgentProfileName = Schema.String.check(
	Schema.isPattern(/^[a-z][a-z0-9_-]{0,47}$/u, {
		expected: "a lowercase profile name up to 48 characters",
	}),
).annotate({ description: "Agent profile name" })
const AgentReference = Schema.Union([
	ResourceId,
	Schema.Struct({
		profile: Schema.optionalKey(AgentProfileName),
		type: Schema.Literal("agent"),
		id: ResourceId,
		version: Schema.optionalKey(PositiveInt),
	}),
])

/** Request body schema for creating a new memory store. */
export const CreateMemoryStoreBody = Schema.Struct({
	name: MemoryStoreName.check(isNotBlank("Memory store name"), hasNoControlCharacters).annotate({
		description: "Name shown to the agent",
	}),
	description: Schema.optionalKey(
		MemoryStoreDescription.annotate({
			description: "What the store holds. Shown to the agent.",
		}),
	),
	metadata: Schema.optionalKey(
		ResourceMetadataInput.annotate({ description: "Key-value metadata for the store." }),
	),
})

const ConfigurationPrecondition = Schema.optionalKey(
	Schema.Struct({
		type: Schema.Literal("configuration_sha256"),
		configuration_sha256: Sha256Hex,
	}).annotate({ description: "Apply only if the current configuration has this SHA-256." }),
)

/** Request body schema for updating a memory store's metadata or display fields. */
export const UpdateMemoryStoreBody = Schema.Struct({
	precondition: ConfigurationPrecondition,
	name: Schema.optionalKey(
		MemoryStoreName.check(isNotBlank("Memory store name"), hasNoControlCharacters).annotate({
			description: "New name",
		}),
	),
	description: Schema.optionalKey(
		MemoryStoreDescription.annotate({ description: "New description" }),
	),
	metadata: Schema.optionalKey(
		Schema.NullOr(ResourceMetadataPatch).annotate({
			description: "Patch metadata. Null values remove keys. A null map clears metadata.",
		}),
	),
})

/** Request body schema for creating a memory entry at a path inside a memory store. */
export const CreateMemoryBody = Schema.Struct({
	path: MemoryPath.annotate({ description: "Path inside the store, such as /notes/todo.md" }),
	content: MemoryContent.annotate({ description: "Text of the memory, up to 100 kB" }),
})

/** Request body schema for updating the content of an existing memory entry. */
export const UpdateMemoryBody = Schema.Struct({
	content: MemoryContent.annotate({ description: "New text of the memory" }),
	precondition: Schema.optionalKey(
		Schema.Struct({
			type: Schema.Literal("content_sha256"),
			content_sha256: ContentSha256,
		}).annotate({
			description: "Apply only if the stored content still has this SHA-256",
		}),
	),
})

/** Schema for a single memory entry returned when listing a memory store. */
export const MemoryListItem = Schema.Struct({
	...MemoryIndexEntry.fields,
	type: Schema.Literal("memory"),
	memory_store_id: MemoryStoreId,
})

/** Longest version ID a memory version may be named by. */
const MAX_MEMORY_VERSION_ID_LENGTH = 128

/** The ID of one saved version of a memory. */
export const MemoryVersionId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(MAX_MEMORY_VERSION_ID_LENGTH),
)

/** Schema for one saved version of a memory, without its content. */
export const MemoryVersionSummary = Schema.Struct({
	id: MemoryVersionId.annotate({ description: "Version ID" }),
	type: Schema.Literal("memory_version"),
	memory_id: MemoryId,
	memory_store_id: MemoryStoreId,
	path: RecordedMemoryPath,
	author: Schema.String.annotate({
		description:
			'Who saved this version: "api" for a call to the API, "session:<id>" for a session, or "automation_run:<id>" for a workflow step.',
	}),
	created_at: Schema.DateTimeUtc,
	redacted: Schema.Boolean.annotate({
		description: "True once the version's content has been hidden from reads",
	}),
	redaction_reason: Schema.NullOr(Schema.String).annotate({
		description: "Why the version was redacted, or null",
	}),
})

/** Schema for one saved version of a memory, with its content. */
export const MemoryVersion = Schema.Struct({
	...MemoryVersionSummary.fields,
	content: Schema.NullOr(MemoryContent).annotate({
		description:
			"The memory's text at this version. null when the version is redacted, or when the memory was deleted at it.",
	}),
})

/** Request body schema for redacting a memory. */
export const RedactMemoryBody = Schema.Struct({
	reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).annotate({
		description: "Why the content is hidden. Shown with the redacted version.",
	}),
	version_id: Schema.optionalKey(
		MemoryVersionId.annotate({
			description:
				"The version to redact. Defaults to the memory's latest version, whose live content is then replaced too.",
		}),
	),
})

/** Schema for a resource specification mounted when creating a session. */
export const CreateSessionResource = Schema.Union([
	GitHubRepositoryParams,
	MemoryStoreParams,
	ArtifactMountParams,
	SkillMountParams,
	FileMountParams,
])
/** Decoded type for a resource specification mounted when creating a session. */
export type CreateSessionResource = typeof CreateSessionResource.Type

const CreateSessionResources = Schema.Array(CreateSessionResource).check(
	Schema.isMaxLength(MAX_SESSION_RESOURCES),
)

const AutomationResourcesInput = Schema.toEncoded(
	Schema.Array(AutomationSessionResourceInput).check(Schema.isMaxLength(MAX_SESSION_RESOURCES)),
)
const AutomationVaultIdsInput = Schema.toEncoded(SessionVaultIds)
const AutomationCredentialBindingsInput = Schema.toEncoded(McpServerCredentialBindings)
const AutomationMachineCredentialsInput = Schema.toEncoded(MachineCredentialRequests)

const automationSessionFields = {
	resources: AutomationResourcesInput.annotate({
		description:
			"Repositories, memory stores, artifacts, skills and files to mount in each run's session. An automation stores no secrets, so a repository here cannot carry authorization_token: to mount a private repository, bind a prefix credential for its URL in machine_credentials. An artifact or skill without a version mounts the version that is current when the run starts.",
	}),
	vault_ids: AutomationVaultIdsInput.annotate({
		description:
			"Vaults whose credentials each run's session may use. Credentials are matched to the agent's MCP servers and openapi_toolsets when each run starts, so a rotated or added credential applies to the next run.",
	}),
	mcp_server_credentials: AutomationCredentialBindingsInput.annotate({
		description:
			"Explicit credentials for named servers. An explicit binding wins over vault matching.",
	}),
	machine_credentials: AutomationMachineCredentialsInput.annotate({
		description:
			"Credentials from the automation's vaults for each run's machine, as on session create. A prefix credential for https://github.com/<owner>/<repository> that sends Basic auth with username x-access-token clones and pushes a mounted private repository. Each is checked when a run starts, so an archived credential refuses the run.",
	}),
	custom_tools: AutomationCustomTools.annotate({
		description:
			"What a run's session does when the agent calls a custom tool. refuse (default) tells the agent nobody will answer. wait pauses the session with stop_reason requires_action until your application sends user.custom_tool_result, as in a session you start yourself.",
	}),
	approvals: AutomationApprovals.annotate({
		description:
			"What a run's session does when the agent calls an always_ask tool (MCP, OpenAPI or built-in). refuse (default) tells the agent nobody will approve it. wait pauses the session with stop_reason requires_action until your application sends user.tool_confirmation, as in a session you start yourself.",
	}),
}

const SessionAgentOverridesInput = Schema.Struct({
	model: Schema.optionalKey(
		Schema.Union([NonEmptyString, AgentModelWithFallbacks]).annotate({
			description:
				"Model to run instead of the Agent version's. It must use the Agent's provider credential when the Agent has one. The Agent version's fallbacks still apply unless this names its own.",
		}),
	),
	effort: Schema.optionalKey(
		AgentEffort.annotate({
			description: "Reasoning effort to use instead of the Agent version's.",
		}),
	),
	system: Schema.optionalKey(
		Schema.NullOr(AgentSystem).annotate({
			description: "System prompt to use instead of the Agent version's. Null runs without one.",
		}),
	),
	mcp_servers: Schema.optionalKey(
		McpServersInput.annotate({
			description:
				"MCP servers to use instead of the Agent version's, as a whole list. Each tool is offered as mcp__<server>__<tool>.",
		}),
	),
	tools: Schema.optionalKey(
		AgentToolsInput.annotate({
			description:
				"Tool declarations to use instead of the Agent version's, as a whole list, in the form an Agent takes.",
		}),
	),
})

const SessionAgentReference = Schema.Union([
	ResourceId,
	Schema.Struct({
		profile: Schema.optionalKey(AgentProfileName),
		type: Schema.Literal("agent"),
		id: ResourceId,
		version: Schema.optionalKey(PositiveInt),
		overrides: Schema.optionalKey(
			SessionAgentOverridesInput.annotate({
				description:
					"Settings for this session only. The Agent and its versions stay unchanged. mcp_servers and tools each replace the Agent version's whole list, and can be changed later with an update while no turn runs.",
			}),
		),
	}),
]).annotate({
	description:
		'Agent to run in the session. Pass an ID for the latest version or the active experiment split, or pass an object with type "agent", id, and either version or profile to select a published version, and overrides to change the model, reasoning effort, system prompt, MCP servers or tools for this session.',
})

const AutomationAgentReference = AgentReference.annotate({
	description:
		'Default Agent for agent nodes that do not select one. Pass an ID to pin the latest version (the baseline while an experiment runs), or pass an object with type "agent", id, and either version for a fixed pin or profile to resolve once per run.',
})

const MessageInput = Schema.Array(InputBlock)
	.check(Schema.isMinLength(1))
	.annotate({
		description: `Text blocks, and up to ${MAX_MESSAGE_IMAGES} PNG, JPEG, GIF or WebP images. A message needs text or at least one image. Text and images together take at most ${MAX_IMAGE_INPUT_BYTES} bytes as JSON with images in base64; send larger images as Files.`,
	})

/** Request body schema for creating a new agent session. */
export const CreateSessionBody = Schema.Struct({
	agent: SessionAgentReference,
	key: Schema.optionalKey(
		SessionKey.annotate({
			description:
				"Your own name for the session, such as a customer or thread ID. The first create with a key makes the session. A later create with the same key returns that session as it is now and applies nothing else from the request, except that, before the session's first turn, a repository's authorization_token is stored if it has none yet and initial_events start that turn. Once the key's session is archived or deleted, the next create with the key makes a new session with a new ID. Set if_exists to fail to refuse instead. With a key, an Idempotency-Key header is not read.",
		}),
	),
	if_exists: Schema.optionalKey(
		Schema.Literals(["return", "fail"]).annotate({
			description:
				"What a create with a key does when a session already holds the key: return it (the default), or fail with 409 and change nothing.",
		}),
	),
	model_spend_limit_micro_usd: Schema.optionalKey(SessionModelSpendLimit),
	initial_events: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				type: Schema.Literal("user.message"),
				content: MessageInput,
				actor: Schema.optionalKey(Actor),
			}),
		)
			.check(Schema.isMaxLength(MAX_SESSION_INITIAL_EVENTS))
			.annotate({
				description: `User messages to send in order when the session is created. Each message keeps its text blocks in order. The agent reads them joined with newlines, as one turn. Each combined message can contain up to ${MAX_MESSAGE_TEXT_LENGTH} UTF-16 code units. The JSON array of text block arrays can contain up to ${MAX_SESSION_INITIAL_MESSAGES_BYTES} UTF-8 bytes. The whole request body can contain up to ${MAX_SESSION_BODY_BYTES} UTF-8 bytes. Images in all initial messages together count against the ${MAX_IMAGE_INPUT_BYTES}-byte limit of one message.`,
			}),
	),
	environment_id: Schema.optionalKey(
		ResourceId.annotate({
			description:
				"Environment ID for the session. Defaults to the workspace's default environment when omitted.",
		}),
	),
	title: Schema.optionalKey(
		Schema.NullOr(SessionTitle.check(isNotBlank("Session title"))).annotate({
			description: "Optional session title",
		}),
	),
	vault_ids: Schema.optionalKey(
		SessionVaultIds.annotate({
			description:
				"Vaults whose credentials the session may use. An MCP server with exactly one matching credential across them is bound to it, and so is an openapi_toolset with exactly one prefix-scope credential covering its base_url. More than one match refuses the request until mcp_server_credentials names one.",
		}),
	),
	connect: Schema.optionalKey(
		Schema.Struct({
			vault_id: VaultId.annotate({
				description: "The vault an account is saved in: one of the session's vault_ids.",
			}),
			return_url: Schema.optionalKey(
				Schema.String.check(Schema.isMaxLength(2048)).annotate({
					description:
						"Public HTTPS URL the browser is sent to after an account is saved, with status=connected, service, vault_id and credential_id added to its query.",
				}),
			),
		}).annotate({
			description:
				"Let the agent offer to connect an account. An API key needs the vaults:write scope for this. The agent's request_connection tool returns a link that works for 15 minutes; the agent gives it to the person, and the tool's result event carries it. The account is saved in vault_id, and the next turn can use it. Everyone who talks to the session can get the link, so use a vault that belongs to that person.",
		}),
	),
	mcp_server_credentials: Schema.optionalKey(
		McpServerCredentialBindings.annotate({
			description:
				"Explicit credentials for named servers. An explicit binding wins over vault matching.",
		}),
	),
	machine_credentials: Schema.optionalKey(
		MachineCredentialRequests.annotate({
			description:
				"Credentials with a prefix scope from the session's vaults, for the session's machine. A request from the machine's command line tools that matches a credential's scope is sent with that credential, added outside the machine; the token never enters the machine. With env, the machine gets that variable set to a placeholder for tools that expect a token variable. Every active environment_variable credential in vault_ids is added with its name as env, unless a credential here sets that variable. A mounted repository given its own token keeps that token; a request to a mounted repository without one is sent with the credential whose scope covers it.",
		}),
	),
	resources: Schema.optionalKey(
		CreateSessionResources.annotate({
			description:
				"Repositories, memory stores, artifacts, skills and files to mount in the session's workspace",
		}),
	),
	metadata: Schema.optionalKey(
		ResourceMetadataInput.annotate({ description: "Key-value metadata for the session." }),
	),
})
/** Decoded request body type for creating a new agent session. */
export type CreateSessionBody = typeof CreateSessionBody.Type

/** Schema for capability scopes granted to a browser-safe session token. */
export const SessionTokenScope = Schema.Literals([
	"events:read",
	"events:write",
	"actions:respond",
	"processes:write",
])
/** Union of capability scopes granted to a session token. */
export type SessionTokenScope = typeof SessionTokenScope.Type

/** Endpoint annotation: the scopes that let a session token call the endpoint. Endpoints without it refuse session tokens. */
export class SessionTokenAccess extends Context.Service<
	SessionTokenAccess,
	ReadonlyArray<SessionTokenScope>
>()("@checkfu/api/SessionTokenAccess") {}

/** Who may call an operation: the credential a request presents, or none for an operation anyone may call. */
export const ApiPrincipal = Schema.Literals([
	"root_key",
	"named_key",
	"session_token",
	"runner_key",
	"callback_token",
	"vendor_signature",
	"connect_link",
	"download_link",
	"invite_token",
	"anyone",
])
/** One kind of caller an operation accepts. */
export type ApiPrincipal = typeof ApiPrincipal.Type

/** Endpoint annotation: the callers it accepts besides session tokens, which SessionTokenAccess admits. */
export class ApiAccess extends Context.Service<
	ApiAccess,
	ReadonlyArray<Exclude<ApiPrincipal, "session_token">>
>()("@checkfu/api/ApiAccess") {}

/** The scope a named key needs for an operation: its group's read scope for a GET, its write scope otherwise. */
export const operationScope = (
	group: { readonly identifier: string },
	endpoint: { readonly method: string },
): string => `${group.identifier}:${endpoint.method === "GET" ? "read" : "write"}`

/** Every caller an endpoint accepts, or none when it declares no access. */
export const endpointAccess = (
	endpoint: HttpApiEndpoint.Top,
): ReadonlyArray<ApiPrincipal> | undefined =>
	Option.match(Context.getOption(endpoint.annotations, ApiAccess), {
		onNone: () => undefined,
		onSome: (principals) =>
			Option.isSome(Context.getOption(endpoint.annotations, SessionTokenAccess))
				? [...principals, "session_token"]
				: principals,
	})

/** Request body schema for minting a scoped session token. */
export const CreateSessionTokenBody = Schema.Struct({
	scopes: Schema.optionalKey(
		Schema.Array(SessionTokenScope).check(Schema.isMinLength(1)).annotate({
			description:
				"Scoped capabilities granted to the browser-safe session token, at least one. Left out, all session event scopes.",
		}),
	),
	ttl_seconds: Schema.optionalKey(
		Schema.Int.check(
			Schema.isGreaterThanOrEqualTo(60),
			Schema.isLessThanOrEqualTo(86_400),
		).annotate({
			description: "Token lifetime in seconds (60 to 86400, default 3600).",
		}),
	),
	actor: Schema.optionalKey(
		Actor.annotate({
			description:
				"The person the token speaks for. Its messages, runs and answers are recorded for that person, and naming anyone else is refused with 403. Left out, the token can name no one, and cannot answer for a turn that was started for a person.",
		}),
	),
})
/** Decoded request body type for minting a scoped session token. */
export type CreateSessionTokenBody = typeof CreateSessionTokenBody.Type

/** Response schema for a newly minted scoped session token. */
export const SessionTokenResource = Schema.Struct({
	type: Schema.Literal("session_token"),
	token: Schema.String.annotate({
		description: "Browser-safe HMAC-SHA256 bearer token prefixed with ses_tok_.",
	}),
	session_id: SessionId,
	scopes: Schema.Array(SessionTokenScope),
	expires_at: Schema.DateTimeUtcFromString,
})
/** Decoded response type for a minted scoped session token. */
export type SessionTokenResource = typeof SessionTokenResource.Type

/** Response schema for revoking a session's tokens. */
export const SessionTokenRevocationResource = Schema.Struct({
	type: Schema.Literal("session_token_revocation"),
	session_id: SessionId,
	not_before: Schema.DateTimeUtcFromString.annotate({
		description:
			"Tokens of this session minted before this time answer 401; one minted from now on works.",
	}),
})
/** Decoded response type for revoking a session's tokens. */
export type SessionTokenRevocationResource = typeof SessionTokenRevocationResource.Type

/** Response schema for the live view links of a session's browser. */
export const SessionBrowserLiveViewResource = Schema.Struct({
	type: Schema.Literal("session_browser_live_view"),
	url: Schema.String.annotate({
		description:
			"A page a person opens or embeds to watch and use the tab the agent is on. It is a bearer credential: do not store it or show it to the agent.",
	}),
	expires_at: Schema.DateTimeUtcFromString.annotate({
		description: "When the link stops accepting new connections. Ask again for a fresh link.",
	}),
	tabs: Schema.Array(
		Schema.Struct({
			id: Schema.String,
			url: Schema.String.annotate({
				description: "This tab's own live view, a bearer credential like the first.",
			}),
			page_url: Schema.NullOr(Schema.String).annotate({
				description: "The address of the page the tab shows.",
			}),
			title: Schema.NullOr(Schema.String).annotate({ description: "The page's title." }),
		}),
	)
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed([])))
		.annotate({ description: "The open tabs. The first is the one url shows." }),
})
/** Decoded response type for the live view link of a session's browser. */
export type SessionBrowserLiveViewResource = typeof SessionBrowserLiveViewResource.Type

/** What a message sent while a turn is running does. */
export const WhileRunning = Schema.Literals(["queue", "steer"]).annotate({
	description:
		"What the message does when a turn is running. queue (default) holds it for the next turn. steer shows it to the running turn before its next model call. A message with images, or one the running turn can no longer read, queues.",
})
/** Decoded choice for a message sent while a turn is running. */
export type WhileRunning = typeof WhileRunning.Type

/** Schema for what a message does when the workspace already runs as many sessions as it may. */
export const Admission = Schema.Literals(["reject", "queue"]).annotate({
	description:
		"What the message does when it would start a turn while the workspace already runs max_running_sessions sessions. Left out, the workspace's limits.when_full decides, which is reject unless changed. reject answers 429 workspace_concurrency_limited. queue accepts it and starts its turn when a slot frees, in the order sessions joined the line. A message that waits an hour is dropped with a session.error of type admission_timeout.",
})
/** Decoded choice for a message that meets the workspace's running-session limit. */
export type Admission = typeof Admission.Type

/** One message of a conversation brought into a session from elsewhere. */
export const ImportedMessage = Schema.Struct({
	role: Schema.Literals(["user", "assistant"]),
	content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: MessageText })).check(
		Schema.isMinLength(1),
	),
	at: Schema.optionalKey(
		Schema.DateTimeUtc.annotate({
			description:
				"When the message was written, no earlier than the message before it. Defaults to the time of the import.",
		}),
	),
})

/** Request body schema for importing an existing conversation into a session. */
export const ImportSessionHistoryBody = Schema.Struct({
	messages: Schema.Array(ImportedMessage)
		.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_IMPORTED_MESSAGES_PER_CALL))
		.annotate({
			description: `The conversation, oldest first, up to ${MAX_IMPORTED_MESSAGES_PER_CALL} messages a call.`,
		}),
	append: Schema.Boolean.annotate({
		description:
			"false starts the import: the messages become the start of a session that has no turn yet. true adds them after the previous call's, and needs that call's cursor.",
	}),
	summary: Schema.optionalKey(
		MessageText.annotate({
			description:
				"With append false: what the conversation was about, given to the agent before the newest imported messages it keeps in context.",
		}),
	),
	cursor: Schema.optionalKey(
		Schema.String.annotate({
			description: "With append true: the cursor the previous call answered.",
		}),
	),
})
/** Decoded request body type for importing session history. */
export type ImportSessionHistoryBody = typeof ImportSessionHistoryBody.Type

/** Response schema for one call of a session history import. */
export const SessionHistoryImportResource = Schema.Struct({
	type: Schema.Literal("session_history_import"),
	session_id: SessionId,
	imported: NonNegativeInt.annotate({ description: "Messages imported so far, by every call." }),
	cursor: Schema.String.annotate({
		description: "Send it with append true to import the next messages.",
	}),
}).annotate({ identifier: "SessionHistoryImportResource" })
/** Decoded response type for one call of a session history import. */
export type SessionHistoryImportResource = typeof SessionHistoryImportResource.Type

/** Request body schema for submitting a prompt run to a session. */
export const CreateSessionRunBody = Schema.Struct({
	prompt: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH),
	).annotate({
		description: "User prompt to submit to the session.",
	}),
	actor: Schema.optionalKey(Actor),
	traceparent: Schema.optionalKey(TraceParent),
	wait: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"When true, holds the request until the run settles or timeout_ms passes, then returns the run as it stands. A run still running or queued when the time is up is returned with that status: retrieve it by ID to follow it.",
		}),
	),
	timeout_ms: Schema.optionalKey(
		Schema.Int.check(
			Schema.isGreaterThanOrEqualTo(100),
			Schema.isLessThanOrEqualTo(120_000),
		).annotate({
			description: "Maximum wait time in milliseconds when wait is true (default 30000).",
		}),
	),
	while_running: Schema.optionalKey(WhileRunning),
	admission: Schema.optionalKey(Admission),
	output_schema: Schema.optionalKey(
		Schema.JsonObject.annotate({
			description:
				"A JSON Schema the agent's final reply must match. The agent is told to end with only a JSON value of this shape, the reply is checked, and the parsed value is returned as the run's output.",
		}).check(
			Schema.makeFilter(
				(schema) =>
					JSON.stringify(schema).length <= MAX_OUTPUT_SCHEMA_LENGTH ||
					`An output_schema is at most ${MAX_OUTPUT_SCHEMA_LENGTH} characters of JSON.`,
			),
		),
	),
	output_schema_retries: Schema.optionalKey(
		Schema.Int.check(
			Schema.isGreaterThanOrEqualTo(0),
			Schema.isLessThanOrEqualTo(MAX_OUTPUT_SCHEMA_RETRIES),
		).annotate({
			description: `How many times a reply that does not match output_schema is sent back to the agent with the errors, in the same run (default 0, at most ${MAX_OUTPUT_SCHEMA_RETRIES}).`,
		}),
	),
	verify: Schema.optionalKey(
		Schema.Struct({
			command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)).annotate({
				description: "A shell command, such as a test command.",
			}),
			timeout_seconds: Schema.optionalKey(
				Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600 })).annotate({
					description: "How long the command may run (default 120, at most 600).",
				}),
			),
			cwd: Schema.optionalKey(
				Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)).annotate({
					description: "Where it runs (default /workspace).",
				}),
			),
			env: Schema.optionalKey(
				Schema.Record(
					Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)),
					Schema.String.check(Schema.isMaxLength(4096)),
				).annotate({ description: "Variables set for the command." }),
			),
		}).annotate({
			description:
				"A command run in the session's machine after the agent's final reply, in the workspace it left, before the run completes. Its result is the run's verification; it never changes how the run ended. Cannot be combined with while_running: steer.",
		}),
	),
	model_spend_limit_micro_usd: Schema.optionalKey(RunModelSpendLimit),
})
/** Decoded request body type for submitting a prompt run to a session. */
export type CreateSessionRunBody = typeof CreateSessionRunBody.Type

/** Request body schema for a run that needs no session kept after it. */
export const CreateStatelessRunBody = Schema.Struct({
	agent: CreateSessionBody.fields.agent,
	environment_id: CreateSessionBody.fields.environment_id,
	model_spend_limit_micro_usd: CreateSessionRunBody.fields.model_spend_limit_micro_usd,
	prompt: CreateSessionRunBody.fields.prompt,
	output_schema: CreateSessionRunBody.fields.output_schema,
	output_schema_retries: CreateSessionRunBody.fields.output_schema_retries,
	timeout_ms: CreateSessionRunBody.fields.timeout_ms.annotate({
		description:
			"How long to wait for the run to settle, in milliseconds (default 30000). A run still going then is stopped.",
	}),
})
/** Decoded request body type for a run that needs no session kept after it. */
export type CreateStatelessRunBody = typeof CreateStatelessRunBody.Type

const SessionRunError = Schema.Struct({ type: Schema.String, message: Schema.String })

const SessionRunWarning = Schema.optionalKey(
	Schema.NullOr(
		Schema.Struct({
			...SessionRunError.fields,
			mcp_server_name: Schema.optionalKey(Schema.String),
		}),
	).annotate({
		description:
			"The last error the run went on after, such as an MCP server that did not answer, so that its tools were missing. Null when there was none, and for a failed run, whose error says what ended it. The run's session.error events list them all.",
	}),
)

const SessionRunBudgetStop = Schema.optionalKey(
	BudgetStop.annotate({
		description:
			"The budget or spend limit that stopped the run, as on its session.status_idle event. Left out when a limit could not be read, and for every other run.",
	}),
)

/** Schema for one tool call in a session run's summary. */
export const SessionRunToolCall = Schema.Struct({
	id: Schema.String.annotate({ description: "The ID of the tool call's event." }),
	type: Schema.Literals(["agent.tool_use", "agent.mcp_tool_use", "agent.custom_tool_use"]),
	name: Schema.String,
	mcp_server_name: Schema.optionalKey(Schema.String),
	is_error: Schema.NullOr(Schema.Boolean).annotate({
		description: "Whether the call's result was an error. Null while the call has no result.",
	}),
})
/** Decoded type for one tool call in a session run's summary. */
export type SessionRunToolCall = typeof SessionRunToolCall.Type

/** Statuses a session run moves through. */
export const SessionRunStatus = Schema.Literals([
	"queued",
	"running",
	"requires_action",
	"completed",
	"stopped",
	"failed",
]).annotate({
	description:
		"queued: its messages wait for the running turn to end. running: the agent is working. requires_action: paused until the calls in stop_reason.event_ids are answered. completed: the agent ended its turn or refused. stopped: an interrupt, a spend limit or archiving the session ended it, or the session was archived before it started. A fork stops its copy of a run that had not ended. failed: an error ended it.",
})
/** Decoded status of a session run. */
export type SessionRunStatus = typeof SessionRunStatus.Type

/** Response schema for a session run: one turn of the session and its outcome. */
export const SessionRunResource = Schema.Struct({
	type: Schema.Literal("session_run"),
	id: Schema.String,
	session_id: SessionId,
	turn: PositiveInt,
	status: mayGrow(SessionRunStatus),
	actor: Schema.NullOr(RecordedActor)
		.annotate({
			description:
				"The person the run is for: the actor of the message that started it. Null when that message named no one.",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	stop_reason: Schema.NullOr(Schema.Union([RequiresActionStopReason, StopReason])).annotate({
		description:
			"Why the run stopped, as on its session.status_idle event. Null while it is queued or running, and when the session was terminated. For a failed run, error holds the reason.",
	}),
	budget_stop: SessionRunBudgetStop,
	held_by: Schema.optionalKey(
		Schema.NullOr(StopReason).annotate({
			description:
				"Why a queued run does not start by itself: the stop reason of the run before it. It starts when the session gets another message; after a spend stop, raise the limit first. Null for every other run.",
		}),
	),
	text: Schema.NullOr(Schema.String).annotate({
		description:
			"The text of the last message the agent wrote in the run. Null while it is queued or running, or when the agent wrote none.",
	}),
	usage: Schema.NullOr(ModelUsage).annotate({
		description:
			"Tokens the run's model requests used. A requires_action run reports the turn so far. Null while it is queued or running.",
	}),
	cost: Schema.optionalKey(
		Schema.NullOr(TurnCost).annotate({
			description:
				"What the run has cost, as on its session.status_idle event. Null while it is queued or running.",
		}),
	),
	context: Schema.optionalKey(
		Schema.NullOr(TurnContext).annotate({
			description:
				"How full the conversation's context is after the run, as on its session.status_idle event. Null while the run is queued or running, when none of its model requests reported its tokens, when the session was terminated, and for a run that ended before the server was upgraded to a version that records it.",
		}),
	),
	tool_calls: Schema.Array(SessionRunToolCall).annotate({
		description: `The tool calls the run made, oldest first, up to ${MAX_SESSION_RUN_TOOL_CALLS}. tool_call_count counts them all.`,
	}),
	tool_call_count: NonNegativeInt,
	handed_off: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))).annotate({
		description:
			"Whether the run completed with its last successful tool call to one of the agent's handoff_tools, handing the work to a person.",
	}),
	error: Schema.NullOr(SessionRunError).annotate({
		description:
			"The error that ended a failed run, as on its session.error event. A POST /v1/runs run that was stopped at its timeout_ms has type timeout.",
	}),
	warning: SessionRunWarning,
	first_event_seq: Schema.NullOr(PositiveInt).annotate({
		description: "The sequence number of the run's first event.",
	}),
	last_event_seq: Schema.NullOr(PositiveInt).annotate({
		description:
			"The sequence number of the run's latest event. A message sent while the run was going belongs to the run that reads it, so two runs' ranges can overlap.",
	}),
	started_at: Schema.NullOr(Schema.DateTimeUtc),
	completed_at: Schema.NullOr(Schema.DateTimeUtc).annotate({
		description:
			"When the run last stopped. Null while it is queued or running, and for a fork's copy of a run that had not stopped.",
	}),
	output: Schema.NullOr(Schema.Json).annotate({
		description:
			"The agent's final reply parsed as JSON, when the run asked for output_schema and the reply matched it. Null otherwise.",
	}),
	output_grade: Schema.NullOr(OutputGrade).annotate({
		description:
			"How the final reply measured against output_schema. Null when the run asked for none or has not completed.",
	}),
	verification: Schema.NullOr(
		Schema.Struct({
			status: Schema.Literals(["passed", "failed", "timed_out", "error"]).annotate({
				description:
					"passed: exit code 0. failed: another exit code. timed_out: stopped at timeout_seconds. error: the command could not be run.",
			}),
			exit_code: Schema.NullOr(Schema.Int),
			duration_ms: Schema.Int,
			output_excerpt: Schema.String.annotate({
				description:
					"The last 4000 characters of what the command printed, standard error included.",
			}),
		}),
	)
		.annotate({
			description:
				"What the run's verify step found. Null when the run asked for none or has not completed.",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
}).annotate({ identifier: "SessionRunResource" })
/** Decoded response type for a session run. */
export type SessionRunResource = typeof SessionRunResource.Type

/** One settled run in the workspace's run index. */
export const RunIndexItem = Schema.Struct({
	type: Schema.Literal("run"),
	id: Schema.String,
	session_id: SessionId,
	agent_id: AgentId,
	agent_version: PositiveInt,
	turn: PositiveInt,
	status: mayGrow(SessionRunStatus),
	stop_reason: Schema.NullOr(Schema.String).annotate({
		description: "The type of the stop reason on the run's session.status_idle event.",
	}),
	error_type: Schema.NullOr(Schema.String).annotate({
		description: "The type of the session.error that ended a failed run.",
	}),
	actor: Schema.NullOr(Schema.String).annotate({
		description:
			"The person the run is for: the actor its opening message named. Null when it named no one.",
	}),
	cost_micro_usd: NonNegativeInt.annotate({
		description:
			"What the run's priced model requests cost, in millionths of a US dollar. Requests with no known price are left out and counted in unpriced_requests.",
	}),
	unpriced_requests: NonNegativeInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))).annotate(
		{
			description:
				"The run's model requests with no known price. When it is above 0, cost_micro_usd is not the run's whole cost.",
		},
	),
	input_tokens: NonNegativeInt,
	output_tokens: NonNegativeInt,
	tool_calls: NonNegativeInt,
	started_at: Schema.NullOr(Schema.DateTimeUtc),
	finished_at: Schema.DateTimeUtc,
	first_token_ms: Schema.NullOr(NonNegativeInt).annotate({
		description: "Milliseconds from the run's start to its model's first streamed output.",
	}),
	first_tool_ms: Schema.NullOr(NonNegativeInt).annotate({
		description:
			"Milliseconds from the run's start to its first tool call. Null when it made none.",
	}),
	handed_off: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))).annotate({
		description:
			"Whether the run completed with its last successful tool call to one of its agent version's handoff_tools, handing the work to a person.",
	}),
}).annotate({ identifier: "RunIndexItem" })
/** A decoded run in the workspace's run index. */
export type RunIndexItem = typeof RunIndexItem.Type

/** What GET /v1/runs groups runs by. */
export const RunIndexGroupBy = Schema.Literals([
	"agent",
	"version",
	"status",
	"error_type",
	"actor",
	"day",
])
/** A value GET /v1/runs groups runs by. */
export type RunIndexGroupBy = typeof RunIndexGroupBy.Type

/** The runs that share one group_by value, and how they went. */
export const RunIndexGroup = Schema.Struct({
	key: Schema.NullOr(Schema.String).annotate({
		description:
			"The agent ID, agent_id:version, status, error type, actor, or UTC day (YYYY-MM-DD). Null holds runs with no such value, such as runs that did not fail when grouping by error type, or runs whose message named no one when grouping by actor.",
	}),
	runs: NonNegativeInt,
	completed: NonNegativeInt,
	failed: NonNegativeInt,
	cost_micro_usd: NonNegativeInt,
	unpriced_requests: NonNegativeInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))).annotate(
		{
			description:
				"Model requests of these runs with no known price, which cost_micro_usd leaves out.",
		},
	),
	p50_duration_ms: Schema.NullOr(NonNegativeInt),
	p90_duration_ms: Schema.NullOr(NonNegativeInt),
	p90_first_token_ms: Schema.NullOr(NonNegativeInt),
}).annotate({ identifier: "RunIndexGroup" })
/** Decoded runs per group_by value. */
export type RunIndexGroup = typeof RunIndexGroup.Type

/** Response of GET /v1/runs: runs newest first, and groups when group_by is set. */
export const ListRunIndexResponse = Schema.Struct({
	data: Schema.Array(RunIndexItem),
	next_page: Schema.NullOr(Schema.String).annotate({
		description: "Token for the next page, or null when there are no more results.",
	}),
	groups: Schema.optionalKey(
		Schema.Array(RunIndexGroup).annotate({
			description:
				"Runs per group_by value, most runs first, at most 100. Present only when group_by is set.",
		}),
	),
	groups_truncated: Schema.optionalKey(
		Schema.Literal(true).annotate({
			description:
				"True when more than 100 groups match, so that groups leaves some out. Absent otherwise. Filter by agent_id or actor to read one that is left out, or page through data to add up all of them.",
		}),
	),
})
/** A decoded answer of GET /v1/runs. */
export type ListRunIndexResponse = typeof ListRunIndexResponse.Type

/** A failure issue's ID. */
export const IssueId = Schema.String.check(
	Schema.isPattern(/^iss_[0-9a-f]{24}$/, { expected: "an issue ID" }),
).annotate({ description: "Issue ID" })
/** A decoded failure issue ID. */
export type IssueId = typeof IssueId.Type

/** Where a failure issue stands. */
export const IssueStatus = Schema.Literals(["open", "resolved", "ignored"]).annotate({
	description:
		"open: being looked at. resolved: fixed; the next failure reopens it. ignored: set aside; failures still count but never reopen it.",
})
/** A decoded failure issue status. */
export type IssueStatus = typeof IssueStatus.Type

/** One failed run of a failure issue. */
export const IssueExampleRun = Schema.Struct({
	run_id: Schema.String,
	session_id: SessionId,
	finished_at: Schema.DateTimeUtc,
}).annotate({ identifier: "IssueExampleRun" })

/** The failed runs of one error type in one agent version. */
export const IssueResource = Schema.Struct({
	type: Schema.Literal("issue"),
	id: IssueId,
	agent_id: AgentId,
	agent_version: PositiveInt,
	error_type: Schema.String,
	title: Schema.String,
	status: IssueStatus,
	resolution_note: Schema.NullOr(Schema.String).annotate({
		description:
			"The note of the last change of status that gave one. Kept when a resolved issue opens again at a new failure, so the open issue shows what was tried.",
	}),
	occurrences: NonNegativeInt.annotate({
		description: "Failed runs of this error type in this version still in the run index (90 days).",
	}),
	first_seen_at: Schema.DateTimeUtc,
	last_seen_at: Schema.DateTimeUtc,
	status_changed_at: Schema.NullOr(Schema.DateTimeUtc),
	created_at: Schema.DateTimeUtc,
	example_runs: Schema.Array(IssueExampleRun).annotate({
		description: "The newest failed runs, at most five.",
	}),
}).annotate({ identifier: "IssueResource" })
/** A decoded failure issue. */
export type IssueResource = typeof IssueResource.Type

/** Response of GET /v1/issues: issues with the newest failure first. */
export const ListIssuesResponse = Schema.Struct({
	data: Schema.Array(IssueResource),
	next_page: Schema.NullOr(Schema.String).annotate({
		description: "Token for the next page, or null when there are no more results.",
	}),
})
/** A decoded answer of GET /v1/issues. */
export type ListIssuesResponse = typeof ListIssuesResponse.Type

/** Request body schema for changing a failure issue's status. */
export const UpdateIssueBody = Schema.Struct({
	status: IssueStatus,
	resolution_note: Schema.optionalKey(
		Schema.NullOr(Schema.String.check(Schema.isMaxLength(MAX_ISSUE_NOTE_LENGTH))).annotate({
			description: `What was done, up to ${MAX_ISSUE_NOTE_LENGTH} characters. Left out, the note is kept; null clears it.`,
		}),
	),
})
/** Decoded request body type for changing a failure issue's status. */
export type UpdateIssueBody = typeof UpdateIssueBody.Type
/** Request body schema for sending one message to an agent. */
export const MessageAgentBody = Schema.Struct({
	input: MessageText.annotate({ description: "The message to send." }),
	key: Schema.optionalKey(
		SessionKey.annotate({
			description:
				"Your own name for the conversation. The first message with a key starts its session; a later one with the same key continues it. Without a key each message starts a new session.",
		}),
	),
	actor: Schema.optionalKey(Actor),
	wait: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"When true (the default), holds the request until the run settles, asks for an answer, or timeout_ms passes.",
		}),
	),
	timeout_ms: Schema.optionalKey(
		Schema.Int.check(
			Schema.isGreaterThanOrEqualTo(100),
			Schema.isLessThanOrEqualTo(120_000),
		).annotate({ description: "Maximum wait time in milliseconds (default 60000)." }),
	),
})
/** Decoded request body type for sending one message to an agent. */
export type MessageAgentBody = typeof MessageAgentBody.Type

/** Response schema for one message sent to an agent. */
export const AgentMessageResource = Schema.Struct({
	type: Schema.Literal("agent_message"),
	session_id: SessionId,
	run_id: Schema.String,
	status: mayGrow(SessionRunStatus).annotate({
		description:
			"completed: text is the answer. requires_action: the agent waits for a tool confirmation or result; the run says which. queued or running: the wait ended first; follow the run by ID.",
	}),
	text: Schema.NullOr(Schema.String).annotate({
		description: "The last message the agent wrote in the run, or null when it wrote none.",
	}),
	stop_reason: Schema.optionalKey(
		SessionRunResource.fields.stop_reason.annotate({
			description:
				"Why the run stopped or what it waits for, as on the run. Null after a normal reply, and while the run is queued or running.",
		}),
	),
	budget_stop: SessionRunBudgetStop,
	error: Schema.optionalKey(
		Schema.NullOr(SessionRunError).annotate({ description: "The error that ended a failed run." }),
	),
	warning: SessionRunWarning,
}).annotate({ identifier: "AgentMessageResource" })
/** Decoded response type for one message sent to an agent. */
export type AgentMessageResource = typeof AgentMessageResource.Type

/** An eval set's ID. */
export const EvalSetId = Schema.String.check(
	Schema.isPattern(/^evset_[0-9a-f]{24}$/, { expected: "an eval set ID" }),
).annotate({ description: "Eval set ID" })

/** An eval run's ID. */
export const EvalRunId = Schema.String.check(
	Schema.isPattern(/^evrun_[0-9a-f]{24}$/, { expected: "an eval run ID" }),
).annotate({ description: "Eval run ID" })

/** One case of an eval set: the message the agent is sent, and the reply it is graded against. */
export const EvalCase = Schema.Struct({
	id: Schema.String.check(
		Schema.isPattern(/^[A-Za-z0-9_.-]{1,64}$/, {
			expected: "1 to 64 letters, digits, '_', '.' or '-'",
		}),
	).annotate({ description: "The case's name, unique in its set." }),
	input: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH),
	).annotate({ description: "The message the agent is sent." }),
	expected: Schema.optionalKey(
		Schema.String.check(Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH)).annotate({
			description:
				"The reply the exact_match and contains graders compare with. A set with one of them needs it on every case.",
		}),
	),
})
/** One case of an eval set. */
export type EvalCase = typeof EvalCase.Type

/** How an eval set grades each case's reply. Every grader must pass for the case to pass. */
export const EvalGrader = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("exact_match"),
		case_sensitive: Schema.optionalKey(Schema.Boolean).annotate({
			description: "Compare letter case too (default true).",
		}),
	}).annotate({
		description:
			"The reply, without leading and trailing whitespace, equals the case's expected text.",
	}),
	Schema.Struct({
		type: Schema.Literal("contains"),
		case_sensitive: Schema.optionalKey(Schema.Boolean).annotate({
			description: "Compare letter case too (default true).",
		}),
	}).annotate({ description: "The reply contains the case's expected text." }),
	Schema.Struct({
		type: Schema.Literal("json_schema"),
		schema: CreateSessionRunBody.fields.output_schema.schema.annotate({
			description:
				"The JSON Schema the reply must match. The reply is the JSON value, or holds it in one fenced code block.",
		}),
	}).annotate({ description: "The reply is JSON that matches the schema." }),
	Schema.Struct({
		type: Schema.Literal("rubric"),
		rubric: Schema.String.check(
			Schema.isMinLength(1),
			Schema.isMaxLength(MAX_AUTOMATION_QUESTION_LENGTH),
		).annotate({ description: "What a good reply does, as a yes or no question would ask it." }),
		model: Schema.optionalKey(
			Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({
				description: "The decision model (default the deployment's).",
			}),
		),
		provider_credential_id: Schema.optionalKey(ProviderCredentialId),
	}).annotate({
		description:
			"The decision model reads the case's input, its expected text and the reply, and the case passes when it answers yes with a probability of at least 0.5.",
	}),
	Schema.Struct({
		type: Schema.Literal("code"),
		script: Schema.String.check(
			Schema.isMinLength(1),
			Schema.isMaxLength(MAX_AUTOMATION_CODE_LENGTH),
		).annotate({
			description:
				"JavaScript run in the workflow sandbox. It reads `trigger.input`, `trigger.expected` and `trigger.reply`, and returns true, or `{ passed, reason }`.",
		}),
		timeout: Schema.optionalKey(
			PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_AUTOMATION_CODE_TIMEOUT_SECONDS)).annotate({
				description: `Seconds the script may run, up to ${MAX_AUTOMATION_CODE_TIMEOUT_SECONDS} (default 5).`,
			}),
		),
	}).annotate({ description: "A script decides whether the reply passes." }),
])
/** One grader of an eval set. */
export type EvalGrader = typeof EvalGrader.Type

const evalCasesAndGraders = {
	cases: Schema.Array(EvalCase)
		.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_EVAL_CASES))
		.annotate({ description: `The set's cases, 1 to ${MAX_EVAL_CASES}, each id used once.` }),
	graders: Schema.Array(EvalGrader)
		.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_EVAL_GRADERS))
		.annotate({
			description: `How each reply is graded, 1 to ${MAX_EVAL_GRADERS} graders; a case passes when all do.`,
		}),
}

const uniqueEvalCaseIds = Schema.makeFilter(
	(body: { readonly cases?: ReadonlyArray<EvalCase> }) =>
		body.cases === undefined ||
		new Set(body.cases.map((one) => one.id)).size === body.cases.length ||
		"Each case id is used once.",
)

const withinEvalSetBytes = Schema.makeFilter(
	(body: { readonly cases?: unknown; readonly graders?: unknown }) =>
		new TextEncoder().encode(JSON.stringify([body.cases ?? null, body.graders ?? null]))
			.byteLength <= MAX_EVAL_SET_BYTES ||
		`An eval set's cases and graders are at most ${MAX_EVAL_SET_BYTES} bytes of JSON.`,
)

/** Request body schema for creating an eval set. */
export const CreateEvalSetBody = Schema.Struct({
	name: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(200),
		hasNoControlCharacters,
	).annotate({
		description: "The set's name.",
	}),
	...evalCasesAndGraders,
}).check(uniqueEvalCaseIds, withinEvalSetBytes)
/** Decoded request body type for creating an eval set. */
export type CreateEvalSetBody = typeof CreateEvalSetBody.Type

/** Where a suggested eval case came from: a failed run, or the newest run of a common shape of message. */
export const EvalSuggestionSource = Schema.Union([
	Schema.Struct({
		case_id: Schema.String,
		type: Schema.Literal("failed"),
		error_type: Schema.NullOr(Schema.String),
		session_id: SessionId,
		turn: PositiveInt,
	}).annotate({ description: "The run failed; the case has no expected reply." }),
	Schema.Struct({
		case_id: Schema.String,
		type: Schema.Literal("common"),
		runs: PositiveInt.annotate({
			description: "How many of the runs read began with a message of this shape.",
		}),
		session_id: SessionId,
		turn: PositiveInt,
	}).annotate({
		description: "The newest completed run of a common shape; its reply is the expected one.",
	}),
])

/** Response schema for eval cases suggested from an agent's recent runs. */
export const EvalSuggestions = Schema.Struct({
	type: Schema.Literal("eval_suggestions"),
	agent_id: AgentId,
	set: Schema.NullOr(CreateEvalSetBody).annotate({
		description:
			"A set ready to send to POST /v1/eval_sets as it is, or after editing; null when the runs read gave no case.",
	}),
	sources: Schema.Array(EvalSuggestionSource).annotate({
		description: "Where each case came from, by case id.",
	}),
})
/** Eval cases suggested from an agent's recent runs. */
export type EvalSuggestions = typeof EvalSuggestions.Type

/** Request body schema for changing an eval set. New cases or graders make a new version. */
export const UpdateEvalSetBody = Schema.Struct({
	name: Schema.optionalKey(
		CreateEvalSetBody.fields.name.annotate({ description: "A new name; the version stays." }),
	),
	cases: Schema.optionalKey(evalCasesAndGraders.cases),
	graders: Schema.optionalKey(evalCasesAndGraders.graders),
}).check(uniqueEvalCaseIds, withinEvalSetBytes)
/** Decoded request body type for changing an eval set. */
export type UpdateEvalSetBody = typeof UpdateEvalSetBody.Type

/** Response schema for one version of an eval set. */
export const EvalSetResource = Schema.Struct({
	type: Schema.Literal("eval_set"),
	id: EvalSetId,
	name: Schema.String,
	version: PositiveInt.annotate({
		description: "The version these cases and graders are. A change to either makes the next one.",
	}),
	cases: Schema.Array(EvalCase),
	graders: Schema.Array(EvalGrader),
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
})
/** One version of an eval set. */
export type EvalSetResource = typeof EvalSetResource.Type

/** Response schema confirming deletion of an eval set and its runs. */
export const EvalSetDeleted = Schema.Struct({
	id: EvalSetId,
	type: Schema.Literal("eval_set_deleted"),
})

/** Response schema for an eval set in a list. */
export const EvalSetSummary = Schema.Struct({
	type: Schema.Literal("eval_set_summary"),
	id: EvalSetId,
	name: Schema.String,
	version: PositiveInt,
	case_count: PositiveInt,
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
})
/** An eval set in a list. */
export type EvalSetSummary = typeof EvalSetSummary.Type

/** Request body schema for running an eval set against one agent version. */
export const CreateEvalRunBody = Schema.Struct({
	eval_set_id: EvalSetId,
	eval_set_version: Schema.optionalKey(
		PositiveInt.annotate({ description: "The version of the set to run (default its latest)." }),
	),
	agent_id: AgentId.annotate({ description: "The agent to run the cases against." }),
	agent_version: Schema.optionalKey(
		PositiveInt.annotate({ description: "The agent version to run (default its latest)." }),
	),
	environment_id: CreateSessionBody.fields.environment_id,
	system: Schema.optionalKey(
		AgentSystem.annotate({
			description:
				"Instructions each case runs with in place of the agent version's, to try a change before saving it as a version.",
		}),
	),
})
/** Decoded request body type for running an eval set. */
export type CreateEvalRunBody = typeof CreateEvalRunBody.Type

/** One grader's verdict on one case. */
export const EvalGrade = Schema.Struct({
	type: Schema.Literals([
		"exact_match",
		"contains",
		"json_schema",
		"rubric",
		"code",
		"run",
	]).annotate({
		description: "The grader, or run when the case's run did not complete.",
	}),
	passed: Schema.Boolean,
	reason: Schema.NullOr(Schema.String).annotate({ description: "Why it did not pass." }),
})
/** One grader's verdict on one case. */
export type EvalGrade = typeof EvalGrade.Type

/** One case's result in an eval run. */
export const EvalCaseResult = Schema.Struct({
	case_id: Schema.String,
	session_id: Schema.NullOr(SessionId).annotate({
		description:
			"The session the case ran in, kept so its events can be read. Null when it could not start.",
	}),
	run_status: Schema.NullOr(SessionRunStatus).annotate({
		description: "The status of the case's run. Null when it could not start.",
	}),
	passed: Schema.NullOr(Schema.Boolean).annotate({
		description:
			"True when the run completed and every grader passed. Null while the run is queued or running, or a grader is still to answer.",
	}),
	waiting_reason: Schema.optionalKey(Schema.String).annotate({
		description:
			"Why passed is still null: what kept a grader from answering when it was last asked, such as a refused key or a spent budget, or that the workspace is paused or archived. Left out otherwise.",
	}),
	grades: Schema.Array(EvalGrade),
	text: Schema.NullOr(Schema.String).annotate({ description: "The agent's final reply." }),
	latency_ms: Schema.NullOr(NonNegativeInt).annotate({
		description: "From the run's start to its stop.",
	}),
	usage: Schema.NullOr(ModelUsage),
	cost_micro_usd: Schema.NullOr(NonNegativeInt).annotate({
		description:
			"What the case's session spent on model requests, in micro US dollars. Null when the case could not start, or when its run used a model and the workspace's usage holds no request of it.",
	}),
	unpriced_requests: NonNegativeInt.annotate({
		description:
			"The case's model requests with no known price, at least 1 when the case's cost is not known. When it is above 0, cost_micro_usd is not the case's whole cost.",
	}).pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
})
/** One case's result in an eval run. */
export type EvalCaseResult = typeof EvalCaseResult.Type

/** The totals of an eval run. */
export const EvalRunSummary = Schema.Struct({
	cases: NonNegativeInt,
	settled: NonNegativeInt.annotate({ description: "Cases whose run has stopped." }),
	passed: NonNegativeInt,
	failed: NonNegativeInt.annotate({ description: "Settled cases that did not pass." }),
	pass_rate: Schema.NullOr(Schema.Finite).annotate({
		description: "passed divided by settled, from 0 to 1. Null before any case settles.",
	}),
	input_tokens: NonNegativeInt,
	output_tokens: NonNegativeInt,
	cost_micro_usd: NonNegativeInt,
	unpriced_requests: NonNegativeInt.annotate({
		description:
			"Model requests of the cases with no known price, which cost_micro_usd leaves out.",
	}).pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
	p50_latency_ms: Schema.NullOr(NonNegativeInt),
	p90_latency_ms: Schema.NullOr(NonNegativeInt),
})
/** The totals of an eval run. */
export type EvalRunSummary = typeof EvalRunSummary.Type

/** Response schema for an eval run. */
export const EvalRunResource = Schema.Struct({
	type: Schema.Literal("eval_run"),
	id: EvalRunId,
	eval_set_id: EvalSetId,
	eval_set_version: PositiveInt,
	agent_id: AgentId,
	agent_version: PositiveInt,
	system: Schema.NullOr(Schema.String)
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null)))
		.annotate({
			description:
				"The instructions the cases ran with in place of the agent version's, or null when they ran with the version's own.",
		}),
	status: Schema.Literals(["running", "completed"]).annotate({
		description: "completed once every case's run has stopped.",
	}),
	summary: EvalRunSummary,
	results: Schema.Array(EvalCaseResult),
	created_at: Schema.DateTimeUtc,
	completed_at: Schema.NullOr(Schema.DateTimeUtc),
})
/** An eval run. */
export type EvalRunResource = typeof EvalRunResource.Type

/** One eval run in a list: its totals once a read has found it completed, without each case's result. */
export const EvalRunListItem = Schema.Struct({
	type: Schema.Literal("eval_run"),
	id: EvalRunId,
	eval_set_id: EvalSetId,
	eval_set_version: PositiveInt,
	agent_id: AgentId,
	agent_version: PositiveInt,
	system: EvalRunResource.fields.system,
	status: EvalRunResource.fields.status.annotate({
		description:
			"completed once a read of the run has found every case's run stopped; read the run for where a running one stands.",
	}),
	summary: Schema.NullOr(EvalRunSummary).annotate({
		description: "The run's totals once it is completed, else null.",
	}),
	created_at: Schema.DateTimeUtc,
	completed_at: Schema.NullOr(Schema.DateTimeUtc),
})
/** One eval run in a list. */
export type EvalRunListItem = typeof EvalRunListItem.Type

/** One run of a comparison: the agent version it ran, the instructions it tried, and its summary. */
const EvalRunSide = Schema.Struct({
	eval_run_id: EvalRunId,
	agent_version: PositiveInt,
	system: EvalRunResource.fields.system,
	summary: EvalRunSummary,
})

/** Response schema for two runs of one eval set side by side. */
export const EvalRunComparison = Schema.Struct({
	type: Schema.Literal("eval_run_comparison"),
	eval_set_id: EvalSetId,
	base: EvalRunSide,
	other: EvalRunSide,
	better: Schema.Literals(["base", "other", "tie", "undecided"]).annotate({
		description:
			"The run that passes more of the cases both ran, tie when both pass as many, undecided while either is running.",
	}),
	cases: Schema.Array(
		Schema.Struct({
			case_id: Schema.String,
			base_passed: Schema.NullOr(Schema.Boolean),
			other_passed: Schema.NullOr(Schema.Boolean),
		}),
	).annotate({ description: "Every case of either run, by case id." }),
})
/** Two runs of one eval set side by side. */
export type EvalRunComparison = typeof EvalRunComparison.Type

/** An eval run a suggestion is judged by: where it stands and its totals once completed. */
export const InstructionTestRun = Schema.Struct({
	eval_run_id: EvalRunId,
	status: Schema.Literals(["running", "completed"]),
	summary: EvalRunSummary.annotate({ description: "The cases graded so far." }),
})

/** An instruction change suggested for an open failure issue, and how it did against the eval set. */
export const InstructionSuggestion = Schema.Struct({
	issue_id: IssueId,
	error_type: Schema.String,
	change: Schema.String.annotate({
		description: "The sentence added to the agent's instructions.",
	}),
	system: Schema.String.annotate({
		description: "The agent's instructions with the change added.",
	}),
	test: Schema.NullOr(
		Schema.Struct({
			...InstructionTestRun.fields,
			better: Schema.Literals(["suggestion", "current", "tie", "undecided"]).annotate({
				description:
					"Which passed more cases: the suggestion's run, or the run with the current instructions; undecided while either is running or there is none.",
			}),
		}),
	).annotate({ description: "The newest run of the eval set with these instructions, or null." }),
})

/** Response schema for the instruction changes suggested for an agent's open failure issues. */
export const InstructionSuggestions = Schema.Struct({
	type: Schema.Literal("instruction_suggestions"),
	agent_id: AgentId,
	agent_version: PositiveInt.annotate({ description: "The version the changes are made to." }),
	eval_set_id: Schema.NullOr(EvalSetId),
	baseline: Schema.NullOr(InstructionTestRun).annotate({
		description: "The newest run of the eval set with the version's own instructions, or null.",
	}),
	data: Schema.Array(InstructionSuggestion).annotate({
		description:
			"The suggestions, those whose runs passed the most cases first and untested ones last.",
	}),
})
/** Instruction changes suggested for an agent's open failure issues. */
export type InstructionSuggestions = typeof InstructionSuggestions.Type

/** Request body schema for testing an agent's suggested instruction changes against an eval set. */
export const TestInstructionSuggestionsBody = Schema.Struct({
	eval_set_id: EvalSetId,
	environment_id: CreateSessionBody.fields.environment_id,
})

/** Response schema for the workspace changes one session run saved. */
export const SessionRunDiffResource = Schema.Struct({
	type: Schema.Literal("session_run_diff"),
	run_id: Schema.String,
	session_id: SessionId,
	base_commit_id: Schema.NullOr(Schema.String).annotate({
		description:
			"The workspace commit the run started from. Null when no earlier run saved the workspace.",
	}),
	commit_id: Schema.NullOr(Schema.String).annotate({
		description:
			"The workspace commit saved by the end of the run. Null when the workspace has not been saved yet; equal to base_commit_id when the run changed nothing.",
	}),
	files: Schema.Array(
		Schema.Struct({
			path: Schema.String.annotate({ description: "Absolute path in the session's machine" }),
			status: Schema.Literals(["added", "modified", "deleted"]),
			size: Schema.NullOr(NonNegativeInt).annotate({
				description: "Bytes after the run, or null for a deleted file",
			}),
			previous_size: Schema.NullOr(NonNegativeInt).annotate({
				description: "Bytes before the run, or null for an added file",
			}),
		}),
	).annotate({
		description: `The files the run added, changed or deleted, by path, up to ${MAX_SESSION_RUN_DIFF_FILES}. file_count counts them all.`,
	}),
	file_count: NonNegativeInt,
	patch: Schema.String.annotate({
		description: `A unified diff of the changed text files, up to ${MAX_SESSION_RUN_PATCH_BYTES} bytes. Binary files and files too large to compare are listed in files only.`,
	}),
	patch_truncated: Schema.Boolean.annotate({
		description: "Whether the patch leaves out a changed text file because of its size limit",
	}),
}).annotate({ identifier: "SessionRunDiffResource" })
/** Decoded response type for a session run's workspace changes. */
export type SessionRunDiffResource = typeof SessionRunDiffResource.Type
const WorkspacePath = Schema.String.annotate({
	description: "Absolute path in the session's machine, such as /workspace/src",
})

const WorkspaceCommitQuery = Schema.optionalKey(
	Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
		description:
			"A commit ID from the workspace's commits: read the file as it was at that commit. Defaults to the latest save.",
	}),
)

/** Response schema for one entry of a directory in a session's saved workspace. */
export const SessionWorkspaceEntry = Schema.Struct({
	type: Schema.Literals(["file", "directory", "symlink"]),
	name: Schema.String,
	path: WorkspacePath,
	size: Schema.NullOr(NonNegativeInt).annotate({
		description: "Bytes of a file, the length of a symbolic link's target, or null for a directory",
	}),
}).annotate({ identifier: "SessionWorkspaceEntry" })
/** Decoded response type for an entry of a session's saved workspace. */
export type SessionWorkspaceEntry = typeof SessionWorkspaceEntry.Type

/** Response schema for a file read from a session's saved workspace. */
export const SessionWorkspaceFile = Schema.Struct({
	type: Schema.Literal("session_workspace_file"),
	path: WorkspacePath,
	size: NonNegativeInt,
	sha256: Schema.String.annotate({
		description: "The file's sha256. Send it as expected_sha256 to change only the file you read.",
	}),
	encoding: Schema.Literals(["utf8", "base64"]).annotate({
		description: "How content holds the file's bytes: utf8 for text, base64 for anything else",
	}),
	content: Schema.String,
}).annotate({ identifier: "SessionWorkspaceFile" })
/** Decoded response type for a file of a session's saved workspace. */
export type SessionWorkspaceFile = typeof SessionWorkspaceFile.Type

/** Response schema for a search of a session's saved workspace. */
export const SessionWorkspaceSearch = Schema.Struct({
	type: Schema.Literal("session_workspace_search"),
	matches: Schema.Array(
		Schema.Struct({
			path: WorkspacePath,
			line: PositiveInt,
			text: Schema.String.annotate({
				description: "The matching line, up to its first 500 characters",
			}),
		}),
	),
	truncated: Schema.Boolean.annotate({
		description:
			"Whether the search stopped before reading every file, because it reached limit or the bytes one search may read",
	}),
}).annotate({ identifier: "SessionWorkspaceSearch" })
/** Decoded response type for a search of a session's saved workspace. */
export type SessionWorkspaceSearch = typeof SessionWorkspaceSearch.Type

/** Response schema for one saved commit of a session's workspace. */
export const SessionWorkspaceCommit = Schema.Struct({
	type: Schema.Literal("session_workspace_commit"),
	id: Schema.String,
	message: Schema.String,
	created_at: Schema.DateTimeUtc,
}).annotate({ identifier: "SessionWorkspaceCommit" })
/** Decoded response type for a saved commit of a session's workspace. */
export type SessionWorkspaceCommit = typeof SessionWorkspaceCommit.Type

/** Largest file one request writes into a session's workspace. */
export const MAX_WORKSPACE_WRITE_BYTES = 1024 * 1024

const ExpectedCommit = Schema.String.annotate({
	description:
		"The workspace commit the caller last read. Refused with 409 when the workspace has moved on.",
})
const ExpectedSha256 = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)).annotate({
	description:
		"The sha256 the caller last read the file with. Refused with 409 when the file has changed, whatever else has.",
})

/** Request body schema for writing one file into a session's workspace. */
export const WriteWorkspaceFileBody = Schema.Struct({
	path: WorkspacePath.annotate({
		description: "Absolute path under /workspace, such as /workspace/input/data.json",
	}),
	content: Schema.String.annotate({
		description: `The file's content, at most ${MAX_WORKSPACE_WRITE_BYTES} bytes once decoded.`,
	}),
	encoding: Schema.optionalKey(
		Schema.Literals(["utf8", "base64"]).annotate({
			description: "How content is written: utf8 (default) or base64 for binary files.",
		}),
	),
	expected_commit: Schema.optionalKey(ExpectedCommit),
	expected_sha256: Schema.optionalKey(
		Schema.NullOr(ExpectedSha256).annotate({
			description:
				"The sha256 the caller last read the file with, or null to write only a new file. Refused with 409 when the file has changed, whatever else has.",
		}),
	),
})
/** Decoded request body type for writing one file into a session's workspace. */
export type WriteWorkspaceFileBody = typeof WriteWorkspaceFileBody.Type

/** Request body schema for moving one file of a session's workspace. */
export const MoveWorkspaceFileBody = Schema.Struct({
	from: WorkspacePath.annotate({ description: "Absolute path of the file, under /workspace" }),
	to: WorkspacePath.annotate({
		description: "Absolute path under /workspace to move it to, where nothing is yet",
	}),
	expected_commit: Schema.optionalKey(ExpectedCommit),
	expected_sha256: Schema.optionalKey(ExpectedSha256),
})
/** Decoded request body type for moving one file of a session's workspace. */
export type MoveWorkspaceFileBody = typeof MoveWorkspaceFileBody.Type

const ProcessId = Schema.String.check(
	Schema.isPattern(/^p[0-9a-f]{12}$/u, { expected: "a process ID" }),
)
const processState = {
	status: Schema.Literals(["running", "exited", "ended"]).annotate({
		description:
			"exited is a process that finished with exit_code; ended is one that was killed or lost before it could report a code.",
	}),
	exit_code: Schema.NullOr(Schema.Int).annotate({
		description: "The exit code of an exited process. 124 is one stopped at its max_seconds.",
	}),
}

/** Schema for a background process of a session's machine. */
export const SessionProcess = Schema.Struct({
	type: Schema.Literal("session_process"),
	id: ProcessId,
	command: Schema.String.annotate({ description: "The command's first 200 characters" }),
	started_by: Schema.Literals(["agent", "api"]),
	...processState,
})
/** Decoded background process of a session's machine. */
export type SessionProcess = typeof SessionProcess.Type

/** Response schema for listing a session's background processes. */
export const SessionProcessList = Schema.Struct({ data: Schema.Array(SessionProcess) })
/** Decoded response type for listing a session's background processes. */
export type SessionProcessList = typeof SessionProcessList.Type

/** The most seconds a process started through the API may ask to run. */
export const MAX_PROCESS_SECONDS = 86_400
/** How long a process started through the API runs when the request names no limit. */
export const DEFAULT_PROCESS_SECONDS = 3600

/** Request body schema for starting a background process in a session's machine. */
export const StartSessionProcessBody = Schema.Struct({
	command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(65_536)).annotate({
		description: "The command, run with bash as the agent's own commands are.",
	}),
	cwd: Schema.optionalKey(
		Schema.String.check(Schema.isPattern(/^\/[^\0]*$/u, { expected: "an absolute path" })).annotate(
			{
				description: "The directory to run in, /workspace when omitted.",
			},
		),
	),
	max_seconds: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_PROCESS_SECONDS })).annotate({
			description: `Seconds after which the process is stopped, ${DEFAULT_PROCESS_SECONDS} when omitted.`,
		}),
	),
})
/** Decoded request body type for starting a background process. */
export type StartSessionProcessBody = typeof StartSessionProcessBody.Type

/** Response schema for a background process that was started. */
export const SessionProcessStarted = Schema.Struct({
	type: Schema.Literal("session_process_started"),
	id: ProcessId,
})
/** Decoded response type for a background process that was started. */
export type SessionProcessStarted = typeof SessionProcessStarted.Type

/** Response schema for a part of a background process's output. */
export const SessionProcessOutput = Schema.Struct({
	type: Schema.Literal("session_process_output"),
	id: ProcessId,
	...processState,
	text: Schema.String.annotate({
		description: "Standard output and error from `after` on, at most 48 KiB in one answer",
	}),
	next: Schema.Int.annotate({ description: "Pass as `after` to read on from here" }),
	size: Schema.Int.annotate({ description: "Bytes of output so far" }),
})
/** Decoded response type for a part of a background process's output. */
export type SessionProcessOutput = typeof SessionProcessOutput.Type

/** Response schema for a background process that was stopped. */
export const SessionProcessStopped = Schema.Struct({
	type: Schema.Literal("session_process_stopped"),
	id: ProcessId,
})
/** Decoded response type for a background process that was stopped. */
export type SessionProcessStopped = typeof SessionProcessStopped.Type

/** Response schema for a file written into a session's workspace. */
export const SessionWorkspaceFileWritten = Schema.Struct({
	type: Schema.Literal("session_workspace_file_written"),
	path: Schema.String,
	bytes: Schema.Int,
	sha256: Schema.String,
	commit: Schema.NullOr(SessionWorkspaceCommit).annotate({
		description: "The workspace commit that holds the file.",
	}),
})
/** Decoded response type for a file written into a session's workspace. */
export type SessionWorkspaceFileWritten = typeof SessionWorkspaceFileWritten.Type

/** Response schema for a file deleted from a session's workspace. */
export const SessionWorkspaceFileDeleted = Schema.Struct({
	type: Schema.Literal("session_workspace_file_deleted"),
	path: Schema.String,
	commit: Schema.NullOr(SessionWorkspaceCommit).annotate({
		description: "The workspace commit without the file.",
	}),
})
/** Decoded response type for a file deleted from a session's workspace. */
export type SessionWorkspaceFileDeleted = typeof SessionWorkspaceFileDeleted.Type

/** Response schema for a file moved in a session's workspace. */
export const SessionWorkspaceFileMoved = Schema.Struct({
	type: Schema.Literal("session_workspace_file_moved"),
	from: Schema.String,
	to: Schema.String,
	commit: Schema.NullOr(SessionWorkspaceCommit).annotate({
		description: "The workspace commit that holds the file at its new path.",
	}),
})
/** Decoded response type for a file moved in a session's workspace. */
export type SessionWorkspaceFileMoved = typeof SessionWorkspaceFileMoved.Type

/** Request body schema for restoring a session's workspace to an earlier commit. */
export const RestoreSessionWorkspaceBody = Schema.Struct({
	commit_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
		description: "A commit of this session's workspace to put its files back to",
	}),
})
/** Decoded request body type for restoring a session's workspace. */
export type RestoreSessionWorkspaceBody = typeof RestoreSessionWorkspaceBody.Type

/** Request body schema for forking a session at an optional sequence number. */
export const ForkSessionBody = Schema.Struct({
	at_seq: Schema.optionalKey(
		Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
			description:
				"Optional event sequence number at which to branch the forked session. An artifact the source saved with read_write after the turn that had ended by then is read_only in the fork.",
		}),
	),
	title: Schema.optionalKey(
		Schema.NullOr(SessionTitle.check(isNotBlank("Session title"))).annotate({
			description: "Optional title for the forked session.",
		}),
	),
	overrides: Schema.optionalKey(
		SessionAgentOverridesInput.annotate({
			description:
				"What the fork runs instead of its source: model, reasoning effort, system prompt, MCP servers or tools, as on session create. Anything left out stays as the source has it. The source does not change.",
		}),
	),
	model_spend_limit_micro_usd: Schema.optionalKey(
		Schema.NullOr(SessionModelSpendLimit).annotate({
			description:
				"The fork's own model spend limit in micro-USD. Defaults to the source's; null for none.",
		}),
	),
})
/** Decoded request body type for forking a session. */
export type ForkSessionBody = typeof ForkSessionBody.Type

/** Request body schema for replaying one recorded turn of a session. */
export const ReplaySessionTurnBody = Schema.Struct({
	turn: PositiveInt.annotate({ description: "The turn to replay. It must have ended." }),
})
/** Decoded request body type for replaying a turn. */
export type ReplaySessionTurnBody = typeof ReplaySessionTurnBody.Type

/** Request body schema for updating a session's configuration, metadata, or spend limit. */
export const UpdateSessionBody = Schema.Struct({
	agent_version: Schema.optionalKey(
		PositiveInt.annotate({
			description:
				"Version of the session's Agent to run from the next turn on, newer or older. The Agent version's own Skills and memory stores change with it; what the session was given itself stays.",
		}),
	),
	title: Schema.optionalKey(
		Schema.NullOr(SessionTitle.check(isNotBlank("Session title"))).annotate({
			description: "New session title, or null to clear it",
		}),
	),
	metadata: Schema.optionalKey(
		Schema.NullOr(ResourceMetadataPatch).annotate({
			description: "Patch metadata. Null values remove keys. A null map clears metadata.",
		}),
	),
	mcp_servers: Schema.optionalKey(
		Schema.NullOr(McpServersInput).annotate({
			description:
				"MCP servers to use instead of the Agent version's from the next turn, as a whole list, or null to use the Agent version's again.",
		}),
	),
	tools: Schema.optionalKey(
		Schema.NullOr(AgentToolsInput).annotate({
			description:
				"Tool declarations to use instead of the Agent version's from the next turn, as a whole list, or null to use the Agent version's again.",
		}),
	),
	mcp_server_credentials: Schema.optionalKey(
		McpServerCredentialBindings.annotate({
			description:
				"Explicit credentials for named servers. Servers not named keep their credential while their URL stays the same; the others are matched again in the session's vaults.",
		}),
	),
	model_spend_limit_micro_usd: Schema.optionalKey(
		Schema.NullOr(SessionModelSpendLimit).annotate({
			description:
				"New model spend limit in millionths of one US dollar, or null to remove it. It applies to later requests billed through Checkfu; raising or removing it does not start a turn.",
		}),
	),
	effort: Schema.optionalKey(
		Schema.NullOr(AgentEffort).annotate({
			description:
				"How hard the model thinks from the next turn, or null to use the Agent version's level again. The conversation continues. A model without the level uses the nearest one it has.",
		}),
	),
})
/** Decoded request body type for updating a session. */
export type UpdateSessionBody = typeof UpdateSessionBody.Type

const AutomationInitialEvent = Schema.Struct({
	type: Schema.Literal("user.message"),
	content: Schema.Array(
		Schema.Struct({ type: Schema.Literal("text"), text: NonEmptyString }),
	).check(Schema.isMinLength(1)),
})

const AutomationInitialEvents = Schema.Array(AutomationInitialEvent).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(1),
)

const toolTargetsOf = (
	node: AutomationNodes[string],
): ReadonlyArray<readonly [path: ReadonlyArray<string>, url: string]> => {
	const [action, at] = node.type === "each" ? [node.do, ["do"]] : [node, []]
	switch (action.type) {
		case "tool":
			return [[[...at, "target", "url"], action.target.url]]
		case "code":
			return Object.entries(action.tools ?? {}).map(([name, { target }]) => [
				[...at, "tools", name, "target", "url"],
				target.url,
			])
		default:
			return []
	}
}

const PUBLIC_SERVER = "Use a public HTTPS address for the tool's server."
const PUBLIC_FEED = "Use a public HTTPS address for the polled feed."

const connectionHostProblem = (connections: Readonly<Record<string, string>>) => {
	const found = Object.entries(connections).find(([, url]) => !hasPublicHost(url))
	return found === undefined ? undefined : { path: [found[0]], issue: PUBLIC_SERVER }
}

const nodeHostProblem = (nodes: AutomationNodes) => {
	for (const [name, node] of Object.entries(nodes)) {
		for (const [path, url] of toolTargetsOf(node)) {
			if (!url.startsWith("connection:") && !hasPublicHost(url)) {
				return { path: [name, ...path], issue: PUBLIC_SERVER }
			}
		}
	}
	return undefined
}

const pollingHostProblem = (polling: AutomationPolling | null) =>
	polling === null || !("url" in polling) || hasPublicHost(polling.url)
		? undefined
		: { path: ["url"], issue: PUBLIC_FEED }

/** The addresses a definition sends. One already stored is read whatever its host, so only requests ask this. */
const definitionHostProblem = (definition: {
	readonly connections?: Readonly<Record<string, string>>
	readonly nodes?: AutomationNodes
	readonly polling?: AutomationPolling | null
}) => {
	const problems = [
		["connections", connectionHostProblem(definition.connections ?? {})],
		["nodes", nodeHostProblem(definition.nodes ?? {})],
		["polling", pollingHostProblem(definition.polling ?? null)],
	] as const
	for (const [field, problem] of problems) {
		if (problem !== undefined) {
			return { path: [field, ...problem.path], issue: problem.issue }
		}
	}
	return undefined
}

const automationGraphFields = {
	connections: Schema.optionalKey(AutomationConnections),
	run_budget_micro_usd: Schema.optionalKey(AutomationRunBudget),
	start: AutomationNodeId.annotate({
		description: "Name of the first workflow node. Supply start and nodes together.",
	}),
	nodes: AutomationNodes.annotate({
		description:
			"Workflow nodes keyed by name. Use agent to open a session: give it then to wait for its answer, or leave then out as the last step, and the run stays started once the session is open. Use model to generate text or structured output without a session, if to take the first matching branch, and decide to branch on a typed model answer. Use http and tool for actions, code for scripts that may call declared tools, transform to map or filter items, each for repeated actions, run to delegate to a child Automation, parallel to run and join inline paths or child Automations, wait for a delay or signal, approve to wait for a person's decision, up to its timeout in seconds or 24 hours when left out, and end to return a result. Use memory, file, and artifact to access workspace resources, sessions to read Session transcripts, and message to send to a Session. An exit names the next node or uses null to stop that branch. Text can reference trigger data such as {{trigger.body.path}} and earlier step output such as {{nodes.review.output}}. An each, batch or transform step reads its current item at {{trigger.item}}, or a field of it such as {{trigger.item.id}}.",
	}),
}

const automationTriggerFields = {
	platform_triggers: Schema.optionalKey(
		AutomationPlatformTriggers.annotate({
			description:
				"Platform events that start this automation. The run reads the ID of what changed at {{trigger.body.resource.id}}. file.created starts one run for each file. session.outputs_recorded starts one for each turn that saved files: it reads up to 50 of them, each with id and path, at {{trigger.body.files}} and their number at {{trigger.body.file_count}}. Send an empty list to clear them.",
		}),
	),
	polling: Schema.optionalKey(
		Schema.NullOr(AutomationPolling).annotate({
			description:
				"Poll a public HTTPS feed for pages of items and a cursor. Set the polling interval in seconds. Send null to disable polling.",
		}),
	),
}

/** Request body schema for creating a new automation workflow. */
export const CreateAutomationBody = Schema.Struct({
	name: AutomationName.check(isNotBlank("Automation name"), hasNoControlCharacters).annotate({
		description: "Human-readable automation name",
	}),
	description: Schema.optionalKey(
		Schema.NullOr(AutomationDescription).annotate({
			description: "What the automation is for, up to 2048 characters",
		}),
	),
	agent: Schema.optionalKey(AutomationAgentReference),
	environment_id: Schema.optionalKey(
		ResourceId.annotate({
			description:
				"Default Environment for agent nodes. An agent or batch node needs one, here or of its own: an automation does not use the workspace's default Environment.",
		}),
	),
	initial_events: Schema.optionalKey(
		AutomationInitialEvents.annotate({
			description: `Default prompt for agent nodes. Supply one text user.message event of up to ${MAX_MESSAGE_TEXT_LENGTH} UTF-16 code units after its text blocks are joined with newlines.`,
		}),
	),
	schedule: Schema.optionalKey(
		Schema.NullOr(AutomationSchedule).annotate({
			description:
				"Use a cron expression and an IANA timezone, or type once with a UTC timestamp in at. Workflows can fire once per minute if they start with a step other than an Agent step. An Automation that starts with an Agent step can fire once per clock hour. Omit the schedule or send null to leave this Automation unscheduled.",
		}),
	),
	resources: Schema.optionalKey(automationSessionFields.resources),
	vault_ids: Schema.optionalKey(automationSessionFields.vault_ids),
	mcp_server_credentials: Schema.optionalKey(automationSessionFields.mcp_server_credentials),
	machine_credentials: Schema.optionalKey(automationSessionFields.machine_credentials),
	custom_tools: Schema.optionalKey(automationSessionFields.custom_tools),
	approvals: Schema.optionalKey(automationSessionFields.approvals),
	metadata: Schema.optionalKey(
		ResourceMetadataInput.annotate({ description: "Key-value metadata for the automation." }),
	),
	start: Schema.optionalKey(automationGraphFields.start),
	nodes: Schema.optionalKey(automationGraphFields.nodes),
	connections: automationGraphFields.connections,
	run_budget_micro_usd: automationGraphFields.run_budget_micro_usd,
	platform_triggers: automationTriggerFields.platform_triggers,
	polling: automationTriggerFields.polling,
}).check(Schema.makeFilter(definitionHostProblem))
/** Decoded request body type for creating a new automation workflow. */
export type CreateAutomationBody = typeof CreateAutomationBody.Type

/** Request body schema for running one prompt over a list of items. */
export const CreateBatchRunBody = Schema.Struct({
	name: Schema.optionalKey(
		CreateAutomationBody.fields.name.annotate({
			description: 'Name of the automation that keeps the batch, "Batch run" when left out.',
		}),
	),
	agent: AutomationAgentReference.annotate({
		description:
			'The Agent that answers each item. Pass an ID for its latest version (the baseline while an experiment runs), or an object with type "agent", id, and a version or profile.',
	}),
	environment_id: ResourceId.annotate({ description: "The Environment of each item's Session." }),
	prompt: AutomationBatchNode.fields.prompt,
	items: Schema.Array(Schema.Json)
		.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_BATCH_RUN_ITEMS))
		.annotate({
			description: "The items, each a JSON value. Together they take up to 64 KiB as JSON.",
		}),
	output_schema: AutomationBatchNode.fields.output_schema,
	concurrency: AutomationBatchNode.fields.concurrency,
	timeout: Schema.optionalKey(
		PositiveInt.check(Schema.isLessThanOrEqualTo(MAX_WORKFLOW_AGENT_TIMEOUT_SECONDS)).annotate({
			description: "How many seconds an item's Session may take, 3600 when left out.",
		}),
	),
	item_spend_limit_micro_usd: AutomationBatchNode.fields.item_spend_limit_micro_usd,
	run_budget_micro_usd: automationGraphFields.run_budget_micro_usd,
})
/** Decoded request body type for running one prompt over a list of items. */
export type CreateBatchRunBody = typeof CreateBatchRunBody.Type

/** Schema for the editable automation definition stored inside a draft (without metadata). */
export const AutomationDraftDocument = CreateAutomationBody.mapFields(
	({ metadata: _metadata, ...definition }) => ({
		...definition,
		name: AutomationName.check(isNotBlank("Automation name")).annotate({
			description: "Human-readable automation name",
		}),
	}),
).annotate({
	identifier: "AutomationDraftDocument",
	description: "A complete workflow document: the fields of create without metadata.",
})
/** Decoded automation definition type stored inside a draft. */
export type AutomationDraftDocument = typeof AutomationDraftDocument.Type

const DraftRevision = {
	revision: NonNegativeInt.annotate({
		description:
			"The draft's current revision, as reading the draft returns it. Zero before the first save; a publish or a discard leaves an empty draft that counts on, so read it before the next save.",
	}),
}

const isPlainName = Schema.is(Schema.String.check(hasNoControlCharacters))

/** Request body schema for saving an automation draft revision. */
export const SaveAutomationDraftBody = Schema.Struct({
	...DraftRevision,
	base_revision: PositiveInt.annotate({
		description: "Published revision this draft was made from.",
	}),
	definition: AutomationDraftDocument,
}).check(
	Schema.makeFilter(({ definition }) =>
		isPlainName(definition.name)
			? undefined
			: {
					path: ["definition", "name"],
					issue: "Expected a name without line breaks or other control characters",
				},
	),
	Schema.makeFilter(({ definition }) => {
		const problem = definitionHostProblem(definition)
		return problem && { path: ["definition", ...problem.path], issue: problem.issue }
	}),
)
/** Decoded request body type for saving an automation draft revision. */
export type SaveAutomationDraftBody = typeof SaveAutomationDraftBody.Type

/** Request body schema for restoring an earlier published revision into an automation draft. */
export const RestoreAutomationDraftBody = Schema.Struct({
	...DraftRevision,
	base_revision: PositiveInt.annotate({ description: "Current published revision." }),
	source_revision: PositiveInt.annotate({ description: "Earlier published revision to restore." }),
})
/** Decoded request body type for restoring a published revision into a draft. */
export type RestoreAutomationDraftBody = typeof RestoreAutomationDraftBody.Type

const AutomationDraftResource = Schema.Struct({
	type: Schema.Literal("automation_draft"),
	automation_id: AutomationId,
	...DraftRevision,
	draft: Schema.Union([
		Schema.Struct({ status: Schema.Literal("empty") }),
		Schema.Struct({
			status: Schema.Literal("saved"),
			base_revision: PositiveInt,
			source_revision: Schema.optionalKey(PositiveInt),
			definition: AutomationDraftDocument,
		}),
	]),
}).annotate({ identifier: "AutomationDraftResource" })
/** Decoded resource type representing an automation's current draft state. */
export type AutomationDraft = typeof AutomationDraftResource.Type

const PublishAutomationDraftReceipt = Schema.Struct({
	automation_id: AutomationId,
	revision: PositiveInt,
	draft_revision: PositiveInt,
})

/** Request body schema for updating an automation's definition, schedule, triggers, or metadata. */
export const UpdateAutomationBody = Schema.Struct({
	revision: Schema.optionalKey(
		PositiveInt.annotate({
			description:
				"Current automation revision. If supplied, the update fails when the revision has changed.",
		}),
	),
	name: Schema.optionalKey(
		AutomationName.check(isNotBlank("Automation name"), hasNoControlCharacters).annotate({
			description: "New automation name",
		}),
	),
	description: Schema.optionalKey(
		Schema.NullOr(AutomationDescription).annotate({
			description:
				"New description. To clear it, send null for description in a JSON or YAML body on stdin; the --description flag always sends text.",
		}),
	),
	agent: Schema.optionalKey(
		Schema.NullOr(AgentReference).annotate({
			description:
				'New default Agent for agent nodes that do not select one: an ID to pin the latest version (the baseline while an experiment runs), or an object with type "agent", id, and version. Send null to clear it.',
		}),
	),
	environment_id: Schema.optionalKey(
		Schema.NullOr(ResourceId).annotate({
			description: "Default Environment. Send null to clear it.",
		}),
	),
	initial_events: Schema.optionalKey(
		Schema.NullOr(AutomationInitialEvents).annotate({
			description: "Default prompt. Supply one text user.message event or send null to clear it.",
		}),
	),
	schedule: Schema.optionalKey(
		Schema.NullOr(
			Schema.Union([
				Schema.Struct({
					type: Schema.optionalKey(Schema.Literal("cron")),
					expression: Schema.optionalKey(CronExpression),
					timezone: Schema.optionalKey(Timezone),
				}),
				AutomationOnceSchedule,
			]),
		).annotate({
			description:
				"New schedule or null to remove it. When editing a cron schedule, omitted fields keep their values. Supply both expression and timezone when adding a cron schedule. An active automation uses the new schedule for its next firing.",
		}),
	),
	resources: Schema.optionalKey(
		AutomationResourcesInput.annotate({
			description:
				"Resources for later runs' sessions, replacing the whole list. A run already started keeps its own.",
		}),
	),
	vault_ids: Schema.optionalKey(
		AutomationVaultIdsInput.annotate({
			description: "Vaults for later runs, replacing the whole list.",
		}),
	),
	mcp_server_credentials: Schema.optionalKey(
		AutomationCredentialBindingsInput.annotate({
			description: "Explicit credentials for later runs, replacing the whole list.",
		}),
	),
	machine_credentials: Schema.optionalKey(
		AutomationMachineCredentialsInput.annotate({
			description: "Machine credentials for later runs, replacing the whole list.",
		}),
	),
	custom_tools: Schema.optionalKey(automationSessionFields.custom_tools),
	approvals: Schema.optionalKey(automationSessionFields.approvals),
	metadata: Schema.optionalKey(
		Schema.NullOr(ResourceMetadataPatch).annotate({
			description: "Patch metadata. Null values remove keys. A null map clears metadata.",
		}),
	),
	start: Schema.optionalKey(automationGraphFields.start),
	nodes: Schema.optionalKey(automationGraphFields.nodes),
	connections: automationGraphFields.connections,
	run_budget_micro_usd: Schema.optionalKey(
		Schema.NullOr(AutomationRunBudget).annotate({
			description: "The most each later run may spend on models, or null to remove the budget.",
		}),
	),
	platform_triggers: automationTriggerFields.platform_triggers,
	polling: automationTriggerFields.polling,
}).check(Schema.makeFilter(definitionHostProblem))
/** Decoded request body type for updating an automation. */
export type UpdateAutomationBody = typeof UpdateAutomationBody.Type

/** Request body for unpausing an automation, optionally with a new schedule. */
export const UnpauseAutomationBody = Schema.Struct({
	schedule: UpdateAutomationBody.fields.schedule.annotate({
		description:
			"New schedule to unpause with, or null to unpause without one. An omitted schedule stays as it is.",
	}),
})
/** Decoded request body type for unpausing an automation. */
export type UnpauseAutomationBody = typeof UnpauseAutomationBody.Type

/** Schema for a caller-supplied idempotency identifier on a submitted session event. */
export const ClientEventId = Schema.String.check(
	Schema.isTrimmed(),
	Schema.isMinLength(1),
	Schema.isMaxLength(CLIENT_EVENT_ID_MAX_LENGTH),
)
/** String type for a caller-supplied session event identifier. */
export type ClientEventId = typeof ClientEventId.Type

const ToolUseEventId = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(2 * MAX_IDENTIFIER_LENGTH + "sevt__tool_".length),
)

/** Request body schema for submitting an ordered batch of events to a session. */
export const SendSessionEventsBody = Schema.Struct({
	events: Schema.Array(
		Schema.Union([
			Schema.Struct({
				id: Schema.optionalKey(ClientEventId),
				type: Schema.Literal("user.message"),
				content: MessageInput,
				actor: Schema.optionalKey(
					Actor.annotate({
						description:
							"The person the message is for, in your own words: a user ID, an email or a name, up to 200 characters. The turn the message starts is that person's: an answer to one of its calls that names another person is refused.",
					}),
				),
				traceparent: Schema.optionalKey(TraceParent),
				while_running: Schema.optionalKey(WhileRunning),
				admission: Schema.optionalKey(Admission),
				scheduled_for: Schema.optionalKey(
					Schema.String.check(
						Schema.isPattern(
							/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u,
							{ expected: "an RFC 3339 time such as 2026-12-20T09:00:00Z" },
						),
					).annotate({
						description: `When the message is sent: a time up to 30 days ahead. Until then it waits in the session's inputs, where it can be cancelled, and starts no turn. At most ${MAX_SCHEDULED_USER_MESSAGES} wait.`,
					}),
				),
				repeat: Schema.optionalKey(
					MessageRepeat.annotate({
						description:
							"Sends the message again and again, first at the next time that matches. It waits in the session's inputs under one ID with the time it is sent next, and cancelling that input ends it, as archiving or deleting the session does. Each message sent has an ID of its own. Times missed while the service could not run are sent once, and a time is skipped while the message before it still waits for its turn. A message that comes due while a turn waits for an approval or another answer ends that turn, as any message sent then does. It counts as one scheduled message. Not with scheduled_for, and not with a session token.",
					}),
				),
			}),
			Schema.Struct({
				id: Schema.optionalKey(ClientEventId),
				type: Schema.Literal("user.interrupt"),
				actor: Schema.optionalKey(
					Actor.annotate({
						description:
							"The person stopping the turn, in your own words. Anyone may stop any person's turn; the event records who did.",
					}),
				),
			}),
			Schema.Struct({
				id: Schema.optionalKey(ClientEventId),
				type: Schema.Literal("system.message"),
				content: SystemMessageContent.annotate({
					description: "Adds context to turns that start after this message.",
				}),
			}),
			Schema.Struct({
				id: Schema.optionalKey(ClientEventId),
				type: Schema.Literal("user.tool_confirmation"),
				tool_use_id: ToolUseEventId.annotate({
					description: "The agent.mcp_tool_use event that waits for this answer",
				}),
				result: ToolConfirmationResult,
				deny_message: Schema.optionalKey(
					Schema.NullOr(DenyMessage).annotate({
						description: "Why the call was denied. Null is equivalent to omitting the message.",
					}),
				),
				edited_input: Schema.optionalKey(
					Schema.JsonObject.annotate({
						description:
							"With result allow: the whole input to run the call with, in place of the agent's. Only for a tool of an MCP server or OpenAPI toolset, and checked against that tool's input schema. The agent is told the input was changed. A session token cannot send it.",
					}),
				),
				actor: Schema.optionalKey(
					Actor.annotate({
						description:
							"The person answering. Refused with 403 when the turn that waits for the answer was started for another person; an answer that names no one is taken.",
					}),
				),
			}),
			Schema.Struct({
				id: Schema.optionalKey(ClientEventId),
				type: Schema.Literal("user.custom_tool_result"),
				custom_tool_use_id: ToolUseEventId.annotate({
					description: "The agent.custom_tool_use event this result answers",
				}),
				content: Schema.Array(InputBlock)
					.check(Schema.isMaxLength(64))
					.annotate({
						description: `The result the model reads: text blocks of at most ${MAX_CUSTOM_TOOL_RESULT_LENGTH} characters in all, and up to ${MAX_MESSAGE_IMAGES} images. Text and images together take at most ${MAX_IMAGE_INPUT_BYTES} bytes as JSON with images in base64.`,
					}),
				is_error: Schema.optionalKey(Schema.Boolean),
				actor: Schema.optionalKey(
					Actor.annotate({
						description:
							"The person answering. Refused with 403 when the turn that waits for the answer was started for another person; an answer that names no one is taken.",
					}),
				),
			}),
			Schema.Struct({
				id: Schema.optionalKey(ClientEventId),
				type: Schema.Literal("user.answer"),
				question_id: ToolUseEventId.annotate({
					description:
						"The agent.custom_tool_use event of the ask_user call this answers. It is recorded as that call's user.custom_tool_result.",
				}),
				selection: Schema.Array(Schema.String.check(Schema.isMaxLength(200)))
					.check(Schema.isMaxLength(20))
					.annotate({ description: "The values of the options picked, in any order." }),
				text: Schema.optionalKey(
					Schema.String.check(Schema.isMaxLength(MAX_CUSTOM_TOOL_RESULT_LENGTH - 4096)).annotate({
						description: "The person's own words, when the question allows text.",
					}),
				),
				actor: Schema.optionalKey(
					Actor.annotate({
						description:
							"The person answering. Refused with 403 when the turn that waits for the answer was started for another person; an answer that names no one is taken.",
					}),
				),
			}),
		]),
	)
		.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_SESSION_EVENTS_PER_BATCH))
		.annotate({
			description: "Session events in submission order.",
		}),
})
/** Decoded request body type for submitting session events. */
export type SendSessionEventsBody = typeof SendSessionEventsBody.Type

/** Something in a saved definition that this deployment cannot give its sessions. */
export const ResourceWarning = Schema.Struct({
	type: Schema.Literal("browser_disabled").annotate({
		description:
			"browser_disabled: the definition asks for a browser, and this deployment gives sessions none (GET /health answers browser: disabled).",
	}),
	message: Schema.String,
})
/** Decoded type of one warning on a saved definition. */
export type ResourceWarning = typeof ResourceWarning.Type

const resourceWarnings = Schema.optionalKey(
	Schema.Array(ResourceWarning).annotate({
		description:
			"What this deployment cannot give the definition's sessions, left out when nothing. The definition is saved as sent, so it still works on a deployment that can.",
	}),
)

/** Response schema for an agent resource returned by the API. */
export const AgentResource = Schema.Struct({
	...Struct.omit(AgentSnapshot.fields, ["current_version_id"]),
	warnings: resourceWarnings,
	skills: AgentSnapshot.fields.skills.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
	subagents: AgentSnapshot.fields.subagents.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(null)),
	),
	draft: Schema.NullOr(AgentDraft).pipe(
		Schema.annotateKey({
			description:
				"The saved but unpublished change to this agent, or null. Sessions never use it.",
		}),
		Schema.withDecodingDefaultKey(Effect.succeed(null)),
	),
})
/** Decoded API resource type for an agent. */
export type Agent = typeof AgentResource.Type

const EnvironmentResource = Schema.Struct({
	...EnvironmentSnapshot.fields,
	warnings: resourceWarnings,
	runner_key: EnvironmentSnapshot.fields.runner_key.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(null)),
	),
})
/** Decoded API resource type for an execution environment. */
export type Environment = typeof EnvironmentResource.Type

/** Response schema returned once when minting a runner authentication key for an environment. */
export const RunnerKeyCreated = Schema.Struct({
	type: Schema.Literal("runner_key"),
	environment_id: EnvironmentId,
	key: NonEmptyString.annotate({
		format: "password",
		description:
			"Runner key (ckr_...). Shown once; it authenticates only this environment's runner and replaces any earlier key at once.",
	}),
	created_at: Schema.DateTimeUtc,
})
/** Decoded response type for a newly created runner authentication key. */
export type RunnerKeyCreated = typeof RunnerKeyCreated.Type

/** Response schema confirming deletion of an environment. */
export const EnvironmentDeleted = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("environment_deleted"),
})
/** Decoded response type confirming deletion of an environment. */
export type EnvironmentDeleted = typeof EnvironmentDeleted.Type

/** Response schema confirming deletion of a session. */
export const SessionDeleted = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("session_deleted"),
})
/** Decoded response type confirming deletion of a session. */
export type SessionDeleted = typeof SessionDeleted.Type

/** Built-in actions and mounted skills available to a session's message composer. */
export const SessionCommands = Schema.Struct({
	commands: Schema.Array(
		Schema.Union([
			Schema.Struct({
				kind: Schema.Literal("builtin"),
				name: Schema.Literals(["compact", "reset_context"]),
				description: Schema.String,
				route: Schema.String.annotate({ description: "POST to this path on the same API." }),
			}),
			Schema.Struct({
				kind: Schema.Literal("skill"),
				name: Schema.String,
				description: Schema.String,
			}),
		]),
	),
})
/** Decoded command menu for a session. */
export type SessionCommands = typeof SessionCommands.Type

/** Request body schema for compacting a session's context now. */
export const CompactSessionBody = Schema.Struct({
	instructions: Schema.optionalKey(
		Schema.String.check(
			Schema.isMinLength(1),
			Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH),
		).annotate({
			description: "What the summary should keep, for the model that writes it.",
		}),
	),
})
/** Decoded request body type for compacting a session's context now. */
export type CompactSessionBody = typeof CompactSessionBody.Type

/** Request body schema for starting a session's context over. */
export const ResetSessionContextBody = Schema.Struct({
	summary: Schema.optionalKey(
		Schema.String.check(
			Schema.isMinLength(1),
			Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH),
		).annotate({
			description: "The only thing the next turn's context starts from. Left out, it starts empty.",
		}),
	),
})
/** Decoded request body type for starting a session's context over. */
export type ResetSessionContextBody = typeof ResetSessionContextBody.Type

/** Response schema confirming a change to a session's context. */
export const SessionContextChanged = Schema.Struct({
	type: Schema.Literal("session_context_changed"),
	session_id: Schema.String,
	change: Schema.Literals(["compact", "reset"]),
	changed: Schema.Boolean.annotate({
		description:
			"False when a compaction changed nothing: nothing was old enough to summarize, or the context was reset while the summary was being written.",
	}),
})
/** Decoded response type confirming a change to a session's context. */
export type SessionContextChanged = typeof SessionContextChanged.Type

/** Response schema confirming removal of a resource mounted in a session. */
export const SessionResourceDeleted = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("session_resource_deleted"),
})
/** Decoded response type confirming removal of a session resource. */
export type SessionResourceDeleted = typeof SessionResourceDeleted.Type

/** Request body schema for creating a new credential vault. */
export const CreateVaultBody = Schema.Struct({
	display_name: VaultDisplayName.check(hasNoControlCharacters).annotate({
		description: "Human-readable vault name",
	}),
	metadata: Schema.optionalKey(
		ResourceMetadataInput.annotate({ description: "Key-value metadata for the vault." }),
	),
})
/** Decoded request body type for creating a credential vault. */
export type CreateVaultBody = typeof CreateVaultBody.Type

/** Request body schema for updating a vault's display name or metadata. */
export const UpdateVaultBody = Schema.Struct({
	precondition: ConfigurationPrecondition,
	display_name: Schema.optionalKey(
		Schema.NullOr(VaultDisplayName.check(hasNoControlCharacters)).annotate({
			description: "Updated vault name",
		}),
	),
	metadata: Schema.optionalKey(
		Schema.NullOr(ResourceMetadataPatch).annotate({
			description: "Patch metadata. Null values remove keys. A null map clears metadata.",
		}),
	),
})
/** Decoded request body type for updating a credential vault. */
export type UpdateVaultBody = typeof UpdateVaultBody.Type

const ScopedCredentialAuthInput = Schema.Struct({
	...CredentialAuth.fields,
	scope: Schema.Union([
		Schema.Struct({
			match: Schema.Literal("exact"),
			targets: Schema.Tuple([McpServerUrlInput]),
		}).annotate({
			description:
				"Match one MCP server URL exactly. A Session can find an exact match in an attached Vault.",
		}),
		Schema.Struct({ match: Schema.Literal("prefix"), targets: CredentialTargetsInput }).annotate({
			description:
				"Match one or more HTTPS URL prefixes. Select the credential explicitly for a named MCP server.",
		}),
	]),
	send: CredentialSendInput,
	token: CredentialSecret.annotate({
		description: "Token filled into the send rule, at least 8 characters. Never returned.",
	}),
}).annotate({ description: "The credential's fixed targets, send rule, and token" })

/** Schema for client authentication methods supported at an OAuth token endpoint. */
export const OAuthTokenEndpointAuth = Schema.Literals([
	"none",
	"client_secret_basic",
	"client_secret_post",
]).annotate({ description: "How the client authenticates at the token endpoint" })
/** Union of OAuth token endpoint client authentication methods. */
export type OAuthTokenEndpointAuth = typeof OAuthTokenEndpointAuth.Type

const OAuthEndpointInput = Schema.String.check(
	Schema.isMaxLength(MAX_MCP_SERVER_URL_LENGTH),
	Schema.isPattern(/^https:\/\//u, { expected: "an https:// URL" }),
	Schema.makeFilter((input) => URL.canParse(input) || "a URL that can be parsed"),
)

const OAuthRefreshInput = Schema.Struct({
	refresh_token: CredentialSecret.annotate({ description: "Refresh token. Never returned." }),
	token_endpoint: OAuthEndpointInput.annotate({
		description: "HTTPS token endpoint of the authorization server",
	}),
	client_id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)).annotate({
		description: "OAuth client ID used to refresh",
	}),
	client_secret: Schema.optionalKey(
		Schema.NullOr(CredentialSecret).annotate({
			description:
				"OAuth client secret. Required unless token_endpoint_auth is none. Never returned.",
		}),
	),
	token_endpoint_auth: OAuthTokenEndpointAuth,
	scope: Schema.optionalKey(
		Schema.NullOr(Schema.String.check(Schema.isMaxLength(8192))).annotate({
			description:
				"Space-separated scopes to request on refresh. When set, a refresh that grants any other scope is refused.",
		}),
	),
	resource: Schema.optionalKey(
		Schema.NullOr(OAuthEndpointInput).annotate({
			description: "Resource indicator sent with each refresh",
		}),
	),
}).annotate({ description: "How Checkfu refreshes the access token" })

const OAuthTokensInput = {
	access_token: CredentialSecret.annotate({
		description: "Access token sent as a bearer token to the MCP server. Never returned.",
	}),
	expires_at: Schema.optionalKey(
		Schema.NullOr(Schema.DateTimeUtc).annotate({
			description: "When the access token expires. Checkfu refreshes it shortly before this time.",
		}),
	),
	refresh: Schema.optionalKey(
		Schema.NullOr(OAuthRefreshInput).annotate({
			description: "Refresh settings. Without them the credential stops working at expires_at.",
		}),
	),
}

const OAuthCredentialAuthInput = Schema.Struct({
	type: Schema.Literal("mcp_oauth"),
	mcp_server_url: McpServerUrlInput,
	...OAuthTokensInput,
}).annotate({
	description:
		"OAuth tokens for one MCP server URL. Checkfu refreshes the access token before it expires and after the server rejects it.",
})

const ApiOAuthCredentialAuthInput = Schema.Struct({
	type: Schema.Literal("api_oauth"),
	scope: Schema.Struct({
		match: Schema.Literal("prefix"),
		targets: CredentialTargetsInput,
	}).annotate({ description: "HTTPS URL prefixes the access token is sent to" }),
	send: Schema.optionalKey(
		CredentialSendInput.annotate({
			description:
				"How the access token is attached to requests. Defaults to an Authorization: Bearer {token} header.",
		}),
	),
	...OAuthTokensInput,
	access_token: CredentialSecret.annotate({
		description: "Access token filled into the send rule. Never returned.",
	}),
}).annotate({
	description:
		"OAuth tokens for an HTTP API. Checkfu sends the access token to requests under the scope's prefixes, refreshes it before it expires and after the API rejects it.",
})

const OAuthTokens = Schema.Struct(OAuthTokensInput)
/** Decoded input type for OAuth access tokens, expiration, and optional refresh settings. */
export type OAuthTokens = typeof OAuthTokens.Type

const OAuthTokenReplacementInput = {
	access_token: OAuthTokensInput.access_token,
	expires_at: OAuthTokensInput.expires_at,
	refresh_token: Schema.optionalKey(
		CredentialSecret.annotate({
			description:
				"Replacement refresh token. Required when the credential has refresh settings. Never returned.",
		}),
	),
	client_secret: Schema.optionalKey(
		CredentialSecret.annotate({
			description:
				"Replacement client secret. Required unless token_endpoint_auth is none. Never returned.",
		}),
	),
}
const OAuthTokenReplacement = Schema.Struct(OAuthTokenReplacementInput)
/** Decoded input type for replacing OAuth tokens and secrets on an existing credential. */
export type OAuthTokenReplacement = typeof OAuthTokenReplacement.Type

const EnvironmentVariableCredentialAuthInput = Schema.Struct({
	type: Schema.Literal("environment_variable"),
	name: MachineCredentialEnv.annotate({
		description:
			"Environment variable set on the machine of every session that lists the vault. It holds a placeholder, never the token.",
	}),
	allowed_hosts: CredentialHostsInput,
	send: Schema.optionalKey(
		CredentialSendInput.annotate({
			description:
				"How the token is attached to requests to allowed_hosts. Defaults to an Authorization: Bearer {token} header.",
		}),
	),
	token: CredentialSecret.annotate({
		description:
			"Token added outside the machine to its requests to allowed_hosts, at least 8 characters. Never returned and never set on the machine.",
	}),
}).annotate({
	description:
		"A token for command line tools on the session's machine. The machine sees only a placeholder in the variable; the token is added to its HTTPS requests to allowed_hosts outside the machine.",
})

const CATALOG_ID_EXPECTED = "a catalog ID: a lowercase letter, then a-z, 0-9, _ or -"

const CatalogReference = Schema.String.check(
	Schema.isPattern(/^[a-z][a-z0-9_-]{0,79}$/u, { expected: CATALOG_ID_EXPECTED }),
)

/** Request body schema for creating a credential inside a vault. */
export const CreateCredentialBody = Schema.Struct({
	auth: Schema.Union([
		ScopedCredentialAuthInput,
		OAuthCredentialAuthInput,
		EnvironmentVariableCredentialAuthInput,
		ApiOAuthCredentialAuthInput,
	]),
	display_name: Schema.optionalKey(
		Schema.NullOr(CredentialDisplayName.check(hasNoControlCharacters)).annotate({
			description: "Human-readable credential name.",
		}),
	),
	metadata: Schema.optionalKey(
		ResourceMetadataInput.annotate({ description: "Key-value metadata for the credential." }),
	),
})
/** Decoded request body type for creating a vault credential. */
export type CreateCredentialBody = typeof CreateCredentialBody.Type

/** Request body schema for checking a catalog service's token and storing it in a vault. */
export const CreateCatalogCredentialBody = Schema.Struct({
	service: CatalogReference.annotate({ description: "Catalog entry ID" }),
	credential: CatalogReference.annotate({
		description: "ID of one of the entry's checkable API credentials",
	}),
	settings: Schema.optionalKey(
		Schema.Record(CatalogReference, Schema.String.check(Schema.isMaxLength(512))).annotate({
			description: "Values for the entry's API settings, by setting ID",
		}),
	),
	token: CredentialSecret.annotate({
		description: "Token checked with the service and then stored. Never returned.",
	}),
	display_name: Schema.optionalKey(
		Schema.NullOr(CredentialDisplayName.check(hasNoControlCharacters)).annotate({
			description:
				"Human-readable credential name. Defaults to the service's name, with the checked account in parentheses when the service reports one.",
		}),
	),
	metadata: Schema.optionalKey(
		ResourceMetadataInput.annotate({ description: "Key-value metadata for the credential." }),
	),
})
/** Decoded request body type for creating a credential from a catalog service's token. */
export type CreateCatalogCredentialBody = typeof CreateCatalogCredentialBody.Type

/** Request body schema for creating a vault connect session. */
export const CreateVaultConnectSessionBody = Schema.Struct({
	services: Schema.optionalKey(
		Schema.Array(CatalogReference).check(Schema.isMinLength(1), Schema.isMaxLength(32)).annotate({
			description:
				"Catalog entry IDs the end user may connect. Each needs a checkable API credential or a registered OAuth client that can sign in to it. Defaults to every such curated entry.",
		}),
	),
	return_url: Schema.optionalKey(
		Schema.String.check(Schema.isMaxLength(2048)).annotate({
			description:
				"Public HTTPS URL the browser is sent to after a credential is saved, with status=connected, service, vault_id and credential_id added to its query.",
		}),
	),
	expires_in_seconds: Schema.optionalKey(
		Schema.Int.check(Schema.isGreaterThanOrEqualTo(60), Schema.isLessThanOrEqualTo(3600)).annotate({
			description: "Lifetime of the link in seconds (60 to 3600, default 900).",
		}),
	),
})
/** Decoded request body type for creating a vault connect session. */
export type CreateVaultConnectSessionBody = typeof CreateVaultConnectSessionBody.Type

/** Response schema for a vault connect session: a short-lived link that saves into one vault. */
export const VaultConnectSession = Schema.Struct({
	type: Schema.Literal("vault_connect_session"),
	url: Schema.String.annotate({
		description:
			"Page to open in the end user's browser. Its signed token can only add a credential to this vault.",
	}),
	expires_at: Schema.DateTimeUtcFromString,
}).annotate({ identifier: "VaultConnectSession" })
/** Decoded response type for a vault connect session. */
export type VaultConnectSession = typeof VaultConnectSession.Type

/** Request body schema for calling one tool of a connected MCP server. */
export const CallVaultToolBody = Schema.Struct({
	mcp_server_url: McpServerUrlInput.pipe(
		Schema.annotateEncoded({
			description: "HTTPS address of the MCP server, on a host the credential is saved for.",
		}),
	),
	credential_id: CredentialId.annotate({
		description: "The credential in this vault the call is made with.",
	}),
	name: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_MCP_TOOL_NAME_LENGTH),
	).annotate({
		description: "The tool, as the server names it.",
	}),
	arguments: Schema.optionalKey(
		Schema.JsonObject.annotate({
			description: "The tool's arguments, up to 64 KiB. Defaults to none.",
		}),
	),
	allow_writes: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Call the tool even when its server does not mark it read-only. False when omitted. No agent's tool policy applies to this call.",
		}),
	),
})

/** Response schema for a direct tool call: what the server answered. */
export const VaultToolCallResult = Schema.Struct({
	type: Schema.Literal("vault_tool_call"),
	content: Schema.Array(
		Schema.Union([
			Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
			Schema.Struct({
				type: Schema.Literal("image"),
				data: Schema.String.annotate({ description: "The image's bytes in base64." }),
				mime_type: Schema.String,
			}),
		]),
	),
	structured_content: Schema.optionalKey(
		Schema.Json.annotate({
			description: "The server's structured result, when it sent one.",
		}),
	),
	is_error: Schema.Boolean.annotate({
		description: "The tool failed, or its answer did not arrive; content says which.",
	}),
}).annotate({ identifier: "VaultToolCallResult" })

/** Request body schema for rotating secrets or updating metadata on a vault credential. */
export const UpdateCredentialBody = Schema.Struct({
	token: Schema.optionalKey(
		CredentialSecret.annotate({
			description: "Replacement token, at least 8 characters. Never returned.",
		}),
	),
	display_name: Schema.optionalKey(
		Schema.NullOr(CredentialDisplayName.check(hasNoControlCharacters)).annotate({
			description: "Updated credential name, or null to clear it",
		}),
	),
	metadata: Schema.optionalKey(
		Schema.NullOr(ResourceMetadataPatch).annotate({
			description: "Patch metadata. Null values remove keys. A null map clears metadata.",
		}),
	),
	auth: Schema.optionalKey(
		Schema.Struct({
			type: Schema.Literals(["mcp_oauth", "api_oauth"]).annotate({
				description: "The credential's type, which cannot change",
			}),
			...OAuthTokenReplacementInput,
		}).annotate({
			description:
				"Replacement OAuth tokens for an mcp_oauth or api_oauth credential. They replace all earlier tokens; the targets, send rule and refresh settings stay fixed.",
			"x-forge-sensitive": true,
		}),
	),
}).check(
	Schema.makeFilter(
		({ token, auth }) =>
			token === undefined ||
			auth === undefined ||
			"Specify either token or auth for a credential update",
	),
)
/** Decoded request body type for updating a vault credential. */
export type UpdateCredentialBody = typeof UpdateCredentialBody.Type

/** Response schema for a credential vault returned by the API. */
export const VaultResource = VaultSnapshot.annotate({ identifier: "Vault" })
/** Decoded API resource type for a credential vault. */
export type Vault = typeof VaultResource.Type

/** Response schema for a scoped static-secret vault credential. */
export const CredentialResource = CredentialSnapshot.annotate({ identifier: "VaultCredential" })
/** Decoded API resource type for a scoped static-secret vault credential. */
export type ScopedVaultCredential = typeof CredentialResource.Type

/** Response schema for an OAuth vault credential targeting an MCP server. */
export const OAuthCredentialResource = Schema.Struct({
	...CredentialSnapshot.fields,
	auth: Schema.Struct({
		type: Schema.Literal("mcp_oauth"),
		mcp_server_url: McpServerUrl,
		expires_at: Schema.NullOr(Schema.DateTimeUtc).annotate({
			description: "When the current access token expires, or null when unknown",
		}),
		refresh: Schema.NullOr(
			Schema.Struct({
				token_endpoint: Schema.String,
				client_id: Schema.String,
				token_endpoint_auth: OAuthTokenEndpointAuth,
				scope: Schema.NullOr(Schema.String),
				resource: Schema.NullOr(Schema.String),
			}),
		).annotate({ description: "Refresh settings, or null when the token is not refreshed" }),
	}),
}).annotate({ identifier: "OAuthVaultCredential" })

/** Response schema for an OAuth vault credential sent to HTTP API address prefixes. */
export const ApiOAuthCredentialResource = Schema.Struct({
	...CredentialSnapshot.fields,
	auth: Schema.Struct({
		type: Schema.Literal("api_oauth"),
		scope: Schema.Struct({ match: Schema.Literal("prefix"), targets: Schema.Array(Schema.String) }),
		send: CredentialSend,
		expires_at: Schema.NullOr(Schema.DateTimeUtc).annotate({
			description: "When the current access token expires, or null when unknown",
		}),
		refresh: OAuthCredentialResource.fields.auth.fields.refresh,
	}),
}).annotate({ identifier: "ApiOAuthVaultCredential" })

/** Response schema for an environment-variable vault credential injected outside the sandbox. */
export const EnvironmentVariableCredentialResource = Schema.Struct({
	...CredentialSnapshot.fields,
	auth: Schema.Struct({
		type: Schema.Literal("environment_variable"),
		name: MachineCredentialEnv,
		allowed_hosts: Schema.Array(Schema.String),
		send: CredentialSend,
	}),
}).annotate({ identifier: "EnvironmentVariableVaultCredential" })

/** Union response schema covering all vault credential resource variants. */
export const CredentialResponse = Schema.Union([
	OAuthCredentialResource,
	ApiOAuthCredentialResource,
	EnvironmentVariableCredentialResource,
	CredentialResource,
])
/** Decoded API resource union type covering all vault credential variants. */
export type VaultCredential = typeof CredentialResponse.Type

/** Response schema confirming deletion of a credential vault. */
export const VaultDeleted = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("vault_deleted"),
})
/** Decoded response type confirming deletion of a credential vault. */
export type VaultDeleted = typeof VaultDeleted.Type

/** Response schema confirming deletion of a vault credential. */
export const CredentialDeleted = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("vault_credential_deleted"),
})
/** Decoded response type confirming deletion of a vault credential. */
export type CredentialDeleted = typeof CredentialDeleted.Type

const resourceTimestamps = {
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
}

/** Whether a mounted File can still be read: `deleted` once the File was deleted or its lifetime ended. */
export const SessionFileStatus = Schema.Literals(["available", "deleted"]).annotate({
	description:
		"`deleted` once the File was deleted or its lifetime ended: the session no longer sees it under its mount_path.",
})
/** Decoded type for whether a mounted File can still be read. */
export type SessionFileStatus = typeof SessionFileStatus.Type

/** Schema for a mounted session resource entry including timestamps. */
export const SessionResourceItem = Schema.Union([
	Schema.Struct({ ...GitHubRepositoryResource.fields, ...resourceTimestamps }),
	Schema.Struct({ ...MemoryStoreResource.fields, ...resourceTimestamps }),
	Schema.Struct({ ...ArtifactMount.fields, ...resourceTimestamps }),
	Schema.Struct({ ...SkillMount.fields, ...resourceTimestamps }),
	Schema.Struct({
		...FileMount.fields,
		file_status: SessionFileStatus.pipe(
			Schema.withDecodingDefaultKey(Effect.succeed("available" as const)),
		),
		...resourceTimestamps,
	}),
])
/** Decoded type for a mounted session resource entry. */
export type SessionResourceItem = typeof SessionResourceItem.Type

/** Request body schema for rotating the authorization token on a mounted repository resource. */
export const UpdateSessionResourceBody = Schema.Struct({
	authorization_token: RepositoryTokenText.annotate({
		description: "New GitHub token for the repository. Never returned.",
	}),
})

/** Response schema for a session resource including its pinned agent configuration and mounts. */
export const SessionResource = Schema.Struct({
	...Struct.omit(SessionSnapshot.fields, ["agent_id", "agent_version", "resources"]),
	vault_ids: SessionSnapshot.fields.vault_ids.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed([])),
	),
	metadata: SessionSnapshot.fields.metadata.pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
	agent: Schema.Struct({
		...Struct.pick(AgentResource.fields, [
			"id",
			"type",
			"version",
			"name",
			"model",
			"system",
			"description",
			"mcp_servers",
			"tools",
		]),
	}).annotate({ description: "The pinned agent configuration used by the session." }),
	resources: Schema.Array(SessionResourceItem),
})
/** Decoded API resource type for a session. */
export type Session = typeof SessionResource.Type

/** Response schema for a session update: the session, and what a move to another Agent version took from it. */
export const UpdatedSessionResource = Schema.Struct({
	...SessionResource.fields,
	removed_resources: Schema.optionalKey(SessionRemovedResources),
})

/** Response schema for an automation resource returned by the API. */
export const AutomationResource = Schema.Struct({
	...Struct.omit(AutomationSnapshot.fields, [
		"agent_id",
		"agent_version",
		"text",
		"runs",
		"activation",
		"upcoming",
	]),
	agent: Schema.NullOr(
		Schema.Struct({
			id: Schema.String,
			version: PositiveInt,
			profile: Schema.optionalKey(AgentProfileName),
		}),
	),
	initial_events: Schema.NullOr(AutomationInitialEvents),
	...AutomationSessionInputs.fields,
	approvals: AutomationApprovals,
	start: automationGraphFields.start.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_AUTOMATION_GRAPH.start)),
	),
	nodes: automationGraphFields.nodes.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_AUTOMATION_GRAPH.nodes)),
	),
	connections: automationGraphFields.connections,
	run_budget_micro_usd: automationGraphFields.run_budget_micro_usd,
	platform_triggers: Schema.optionalKey(AutomationPlatformTriggers),
	polling: Schema.optionalKey(AutomationPolling),
	triggers: Schema.optionalKey(
		Schema.Struct({
			manual: Schema.Literal(true),
			schedule: Schema.NullOr(AutomationSchedule),
			platform: AutomationPlatformTriggers,
			polling: Schema.Boolean,
			incoming: Schema.Array(AutomationIncomingTrigger),
		}).annotate({
			description: "The ways this automation can fire. Incoming bindings appear on retrieval.",
		}),
	),
	last_poll: Schema.optionalKey(
		Schema.Struct({
			at: Schema.DateTimeUtc,
			problem: Schema.NullOr(Schema.String),
		}),
	),
	last_run: Schema.optionalKey(
		Schema.Struct({
			id: ResourceId,
			run: PositiveInt,
			outcome: AutomationLastRunOutcome,
			ended_at: Schema.DateTimeUtc,
		}).annotate({
			description:
				"How the newest run that has ended did. A run whose last step is an agent ends as its session's first turn does: failed when the turn fails, cancelled when it is interrupted. Skipped firings do not count. Left out until a run has ended.",
		}),
	),
	run_count: Schema.Int.annotate({
		description: "The runs this automation has begun, including those that have not ended.",
	}),
	started_count: Schema.optionalKey(NonNegativeInt).annotate({
		description:
			"The runs that ended by handing over to an agent's Session. How the Session's turn ends does not change it.",
	}),
	skipped_count: Schema.optionalKey(NonNegativeInt).annotate({
		description: "The runs that ended with the status skipped.",
	}),
	workflow_usage: Schema.optionalKey(AutomationWorkflowUsage),
	upcoming_runs_at: Schema.Array(Schema.DateTimeUtc),
})
/** Decoded API resource type for an automation. */
export type Automation = typeof AutomationResource.Type

/** Response schema for a published immutable revision of an automation. */
export const AutomationVersionResource = Schema.Struct({
	...Struct.pick(AutomationResource.fields, [
		"name",
		"description",
		"agent",
		"environment_id",
		"initial_events",
		"schedule",
		"start",
		"nodes",
		"connections",
		"run_budget_micro_usd",
		"platform_triggers",
		"polling",
		"created_at",
	]),
	...AutomationSessionInputs.fields,
	approvals: AutomationApprovals,
	type: Schema.Literal("automation_version"),
	automation_id: AutomationId,
	revision: PositiveInt,
}).annotate({ identifier: "AutomationVersionResource" })
/** Decoded API resource type for a published automation revision. */
export type AutomationVersion = typeof AutomationVersionResource.Type

/** Schema recording the state of an automation run's initial session turn. */
export const AutomationRunFirstTurn = Schema.Struct({
	status: AutomationRunFirstTurnStatus,
	stop_reason: Schema.NullOr(IdleStopReason.fields.type),
	event_seq: PositiveInt,
	updated_at: Schema.DateTimeUtc,
})
/** Decoded type describing an automation run's initial session turn state. */
export type AutomationRunFirstTurn = typeof AutomationRunFirstTurn.Type

const AutomationRunWait = Schema.Struct({
	node: AutomationNodeId,
	kind: Schema.Literals(["delay", "approval", "signal"]),
	visit: Schema.optionalKey(PositiveInt),
	message: Schema.NullOr(Schema.String),
	absent_references: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
		description:
			"References in an approval's message that had no value when the run asked, such as trigger.body.amount, each as written in the message. The message has empty text in their place. A field that was sent as null or as an empty value is not listed. Left out when there are none. The approval can be answered as usual.",
	}),
	expires_at: Schema.DateTimeUtc.annotate({
		description:
			"When the wait ends by itself. An approve step or a wait for a signal then goes on by its timed_out exit, a guarded step by refused, a delay by out.",
	}),
})

// `succeeded` is the status a successful run reports, so a runs list reads it as the `completed` outcome.
const AutomationRunOutcomeQuery = Schema.Union([
	AutomationRunOutcome,
	Schema.Literal("succeeded").pipe(
		Schema.decodeTo(Schema.Literal("completed"), {
			decode: SchemaGetter.transform(() => "completed" as const),
			encode: SchemaGetter.transform(() => "succeeded" as const),
		}),
	),
]).annotate({
	description:
		"Filter by the workflow result or the original Session task result. The completed outcome includes successful workflows and successful original Session tasks; succeeded, the status such a run reports, means the same.",
})

/** One item of a batch step: its Session running, or the outcome it ended with. */
export const AutomationBatchItem = Schema.Union([
	Schema.Struct({
		index: Schema.Int,
		status: Schema.Literal("running"),
		session_id: SessionId,
	}),
	Schema.Struct({
		index: Schema.Int,
		status: Schema.Literal("done"),
		session_id: SessionId,
		output: Schema.String.annotate({
			description:
				"The item's reply, up to 2,048 characters. With an output_schema, the whole JSON value as text.",
		}),
	}),
	Schema.Struct({
		index: Schema.Int,
		status: Schema.Literal("failed"),
		session_id: Schema.NullOr(SessionId).annotate({
			description: "Null when the item's Session could not be started.",
		}),
		error: Schema.Struct({ type: Schema.String, message: Schema.String }),
	}),
]).annotate({ identifier: "AutomationBatchItem" })
/** A decoded batch item. */
export type AutomationBatchItem = typeof AutomationBatchItem.Type

/** A page of a batch step's items, in item order, and how many have started, run and ended. */
export const AutomationBatchItemList = Schema.Struct({
	data: Schema.Array(AutomationBatchItem),
	next_page: Schema.NullOr(Schema.String),
	visit: Schema.Int.annotate({ description: "The visit of the step these items belong to." }),
	summary: Schema.Struct({
		started: Schema.Int,
		running: Schema.Int,
		done: Schema.Int,
		failed: Schema.Int,
	}),
}).annotate({ identifier: "AutomationBatchItemList" })
/** A decoded page of batch items. */
export type AutomationBatchItemList = typeof AutomationBatchItemList.Type

/** Response schema for an automation run including steps, waits, trigger, and outcome. */
export const AutomationRunResource = Schema.Struct({
	id: ResourceId,
	type: Schema.Literal("automation_run"),
	automation_id: AutomationId,
	automation_name: Schema.optionalKey(
		AutomationName.annotate({ description: "Name of the automation when this run was accepted." }),
	),
	automation_revision: Schema.optionalKey(
		PositiveInt.annotate({
			description: "The Automation revision selected when this run was accepted.",
		}),
	),
	recovered_from: Schema.optionalKey(
		Schema.Struct({
			run_id: ResourceId,
			run: PositiveInt,
			node: AutomationNodeId,
			position: PositiveInt,
			branch: Schema.optionalKey(AutomationRunRecoveryBranch),
		}).annotate({
			description: "The original run and one-based step position used to resume the workflow.",
		}),
	),
	recoverable_step: Schema.optionalKey(
		Schema.Struct({
			node: AutomationNodeId,
			position: PositiveInt,
			branch: Schema.optionalKey(AutomationRunRecoveryBranch),
		}).annotate({
			description: "The failed step available for recovery when reading the run by ID or number.",
		}),
	),
	run: PositiveInt,
	status: AutomationRunStatus.annotate({
		description:
			"`queued` means the run was accepted. `running` means the workflow is executing steps. `waiting` means it paused for a delay, approval, or signal. `started` means the run opened its Session. `succeeded` means the workflow reached an end node. `skipped` means it followed a stop exit. `cancelled` means the run ended on request. `failed` means the run could not proceed.",
	}),
	wait: Schema.optionalKey(AutomationRunWait),
	branch_waits: Schema.optionalKey(
		Schema.Array(Schema.Struct({ ...AutomationRunWait.fields, branch_id: ResourceId })),
	),
	branch_steps: Schema.optionalKey(
		Schema.Struct({ branch_id: ResourceId, steps: Schema.Array(AutomationRunStep) }),
	),
	stored_outputs_available: Schema.optionalKey(Schema.Boolean).annotate({
		description:
			"Whether the finished run's recorded outputs are still available, including inline branch outputs.",
	}),
	steps: Schema.Array(AutomationRunStep)
		.annotate({
			description:
				"The nodes the run passed through, in order, with the exit each took. A decide step carries the probability the model gave each answer.",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
	trigger: Schema.Union([
		Schema.Struct({ type: Schema.Literal("schedule"), scheduled_at: Schema.DateTimeUtc }),
		Schema.Struct({ type: Schema.Literal("manual") }),
		Schema.Struct({ type: Schema.Literal("platform") }),
		Schema.Struct({ type: Schema.Literal("poll") }),
	]),
	incoming: Schema.optionalKey(
		AutomationRunIncoming.annotate({
			description: "The source and event of the run's retained incoming delivery.",
		}),
	),
	agent: Schema.NullOr(Schema.Struct({ id: Schema.String, version: PositiveInt })).annotate({
		description: "The Agent and version recorded for this run, if any.",
	}),
	session_id: Schema.NullOr(Schema.String),
	budget: Schema.optionalKey(
		Schema.Struct({
			limit_micro_usd: NonNegativeInt.annotate({
				description: "The run_budget_micro_usd the run started with.",
			}),
			spent_micro_usd: NonNegativeInt.annotate({
				description:
					"What counts toward the run's budget so far, in micro-USD: its model and decide steps, the Sessions its agent and batch steps started, their subagents, and the runs it started. A Session the run did not start is not counted, also when a message step writes to it, nor is a turn that starts after the run has ended.",
			}),
			unpriced_requests: NonNegativeInt.annotate({
				description:
					"Requests whose cost never became known. `spent_micro_usd` leaves them out, and `unpriced_micro_usd` counts them.",
			}),
			unpriced_micro_usd: Schema.NullOr(NonNegativeInt)
				.annotate({
					description:
						"The most the unpriced requests were expected to cost, in micro-USD. It counts toward the budget together with `spent_micro_usd`: once both reach the limit, further requests are refused with `budget_reached`. Null when it is not known for one of them; further requests are then refused with `budget_unavailable`.",
				})
				.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
		}).annotate({
			description:
				"The run's budget and its spend, when reading one run of an Automation with a run_budget_micro_usd.",
		}),
	),
	rerun_of: Schema.optionalKey(ResourceId),
	parent_run_id: Schema.optionalKey(ResourceId),
	result: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_AUTOMATION_RESULT_LENGTH))),
	error: Schema.NullOr(AutomationRunError),
	first_turn: Schema.optionalKey(
		AutomationRunFirstTurn.annotate({
			description:
				"Latest recorded state of the run's original task. Later Session turns do not change it.",
		}),
	),
	created_at: Schema.DateTimeUtc,
})
/** Decoded API resource type for an automation run. */
export type AutomationRun = typeof AutomationRunResource.Type

/** Schema for an inbound delivery payload captured by an automation run. */
export const AutomationDeliveryResource = Schema.Struct({
	source: Schema.String,
	event: Schema.NullOr(Schema.String),
	body: Schema.Json,
}).annotate({ identifier: "AutomationDelivery" })

const AutomationSamplePinResource = Schema.Struct({
	automation_id: AutomationId,
	revision: NonNegativeInt,
	sample: Schema.NullOr(
		Schema.Struct({
			run_id: ResourceId,
			run: PositiveInt,
			delivery: AutomationDeliveryResource,
		}),
	),
}).annotate({ identifier: "AutomationSamplePin" })

/** Response schema summarizing confidence-threshold calibration candidates for a decide node. */
export const AutomationDecisionCalibration = Schema.Struct({
	samples: NonNegativeInt,
	ignored: NonNegativeInt,
	suggested_sure_at: Schema.NullOr(Schema.Finite),
	candidates: Schema.Array(
		Schema.Struct({
			sure_at: Schema.Finite,
			accepted: NonNegativeInt,
			correct: NonNegativeInt,
			accuracy: Schema.NullOr(Schema.Finite),
			abstention: Schema.NullOr(Schema.Finite),
		}),
	),
}).annotate({ identifier: "AutomationDecisionCalibration" })

/** Request body schema for dry-running or previewing an automation workflow graph. */
export const TestAutomationBody = Schema.Struct({
	...automationGraphFields,
	automation_id: Schema.optionalKey(
		AutomationId.annotate({
			description: "Saved Automation whose stored state scripts without declared tools may read.",
		}),
	),
	step: Schema.optionalKey(AutomationStepPreview).annotate({
		description:
			"Preview one step with supplied sample outputs. This mode never calls a model or a workflow tool.",
	}),
	text: Schema.optionalKey(
		MessageText.annotate({
			description:
				"Default prompt for agent nodes without one. When the test reaches an agent node, the response shows it rendered against the sample.",
		}),
	),
	trigger: Schema.Struct({
		type: Schema.optionalKey(
			Schema.Literals(["manual", "schedule", "incoming", "platform", "poll"]),
		),
		source: Schema.optionalKey(Schema.String),
		event: Schema.optionalKey(Schema.String),
		scheduled_at: Schema.optionalKey(Schema.DateTimeUtc),
		body: Schema.Json,
	}).annotate({
		description:
			"Sample delivery to evaluate against: body is the trigger data, with optional type, source, event and scheduled_at.",
	}),
}).check(Schema.makeFilter(definitionHostProblem))
/** Decoded request body type for dry-running or previewing an automation. */
export type TestAutomationBody = typeof TestAutomationBody.Type

/** Response schema for an automation test or step preview run. */
export const AutomationTestResult = Schema.Struct({
	verdict: Schema.Literals(["agent", "ended", "failed", "waiting", "completed", "cancelled"]),
	steps: Schema.Array(AutomationRunStep),
	action: Schema.optionalKey(AutomationToolPreview),
	http_request: Schema.optionalKey(AutomationHttpPreview),
	text: Schema.NullOr(MessageText),
	model_prompt: Schema.optionalKey(
		Schema.String.check(Schema.isMaxLength(MAX_AUTOMATION_DECISION_INPUT_BYTES)),
	).annotate({
		description: "The rendered prompt in a successful selected Model step Preview.",
	}),
	result: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_AUTOMATION_RESULT_LENGTH))),
	absent_references: Schema.optionalKey(
		Schema.Array(Schema.Struct({ node: AutomationNodeId, path: Schema.String })),
	).annotate({
		description:
			"References in the previewed steps that name no field of the sample, such as a misspelled one, with the step and the path as written. Each renders as empty text. A field that is present with null or an empty value is not listed, nor is one that an exists condition asks about. A field of trigger.item is listed when no item has it. Left out when there are none.",
	}),
	error: Schema.NullOr(AutomationRunError),
}).annotate({ identifier: "AutomationTestResult" })

/** Response schema reporting readiness checks and problems across an automation's tool nodes. */
export const AutomationToolReadiness = Schema.Struct({
	checked: NonNegativeInt,
	problems: Schema.Array(Schema.Struct({ node: AutomationNodeId, problem: Schema.String })),
}).annotate({ identifier: "AutomationToolReadiness" })

/** Response schema returned with HTTP 201 when a manual automation run is queued. */
export const AutomationRunQueued = Schema.Struct({
	id: ResourceId,
	type: Schema.Literal("automation_run"),
	automation_id: AutomationId,
	run: PositiveInt,
	status: Schema.Literal("queued"),
	trigger: Schema.Struct({ type: Schema.Literal("manual") }),
	session_id: Schema.NullOr(SessionId).annotate({
		description:
			"The session the run opens, for an automation without a graph; null for a workflow, whose agent steps open their own sessions. Use the run ID to follow the workflow and its agent steps.",
	}),
}).pipe(HttpApiSchema.status(201))
/** Decoded response type for a newly queued manual automation run. */
export type AutomationRunQueued = typeof AutomationRunQueued.Type

const ArtifactCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** Response schema for an artifact resource including its current version's file list. */
export const ArtifactResource = Schema.Struct({
	id: ArtifactId,
	type: Schema.Literal("artifact"),
	name: Schema.String,
	version: PositiveInt.annotate({ description: "Current version" }),
	made_from: Schema.NullOr(ArtifactMadeFrom).annotate({
		description: "The artifact version this version's files were started from, or null",
	}),
	file_count: ArtifactCount,
	total_bytes: ArtifactCount,
	files: Schema.Array(ArtifactFile),
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
})
/** Decoded API resource type for an artifact with its files. */
export type Artifact = typeof ArtifactResource.Type

/** Response schema for an artifact summary without its individual file list. */
export const ArtifactSummaryResource = ArtifactResource.mapFields(
	({ files: _files, ...fields }) => fields,
)
/** Decoded API resource type for an artifact summary. */
export type ArtifactSummary = typeof ArtifactSummaryResource.Type

/** Response schema for a specific immutable version of an artifact including its files. */
export const ArtifactVersionResource = Schema.Struct({
	type: Schema.Literal("artifact_version"),
	artifact_id: Schema.String,
	version: PositiveInt,
	made_from: Schema.NullOr(ArtifactMadeFrom).annotate({
		description: "The artifact version this version's files were started from, or null",
	}),
	file_count: ArtifactCount,
	total_bytes: ArtifactCount,
	files: Schema.Array(ArtifactFile),
	created_at: Schema.DateTimeUtc,
})
/** Decoded API resource type for an artifact version with its files. */
export type ArtifactVersion = typeof ArtifactVersionResource.Type

/** Response schema for an artifact version summary without its file list. */
export const ArtifactVersionSummaryResource = ArtifactVersionResource.mapFields(
	({ files: _files, ...fields }) => fields,
)
/** Decoded API resource type for an artifact version summary. */
export type ArtifactVersionSummary = typeof ArtifactVersionSummaryResource.Type

const ArtifactSkillInspection = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		version: PositiveInt,
		name: Schema.String,
		description: Schema.String,
	}),
	Schema.Struct({ ok: Schema.Literal(false), version: PositiveInt, message: Schema.String }),
])

/** Response schema for a single file's content and metadata fetched from an artifact. */
export const ArtifactFileResource = Schema.Struct({
	type: Schema.Literal("artifact_file"),
	path: ArtifactPath,
	sha256: Sha256Hex,
	size: ArtifactCount,
	content_type: Schema.String,
	encoding: Schema.Literals(["utf8", "base64"]),
	content: Schema.String,
})
/** Decoded response type for an artifact file's content and metadata. */
export type ArtifactFileContent = typeof ArtifactFileResource.Type

/** Schema describing whether a stored file came from a direct upload or a session output. */
export const FileOrigin = Schema.Union([
	Schema.Struct({ type: Schema.Literal("upload") }),
	Schema.Struct({
		type: Schema.Literal("session"),
		session_id: SessionId,
		turn: PositiveInt,
		path: ArtifactPath,
	}),
]).annotate({
	description:
		"Where the file came from: an upload or a session. Session file paths are relative to the directory where they were saved.",
})

/** Response schema for a stored file resource returned by the API. */
export const FileResource = Schema.Struct({
	id: FileId,
	type: Schema.Literal("file"),
	filename: FileName,
	content_type: Schema.String,
	mime_type: Schema.optionalKey(
		Schema.String.annotate({
			description: "Deprecated: the same value as content_type, which is the field to read.",
			deprecated: true,
		}),
	),
	size: NonNegativeInt.annotate({ description: "Size in bytes" }),
	size_bytes: Schema.optionalKey(
		NonNegativeInt.annotate({
			description: "Deprecated: the same value as size, which is the field to read.",
			deprecated: true,
		}),
	),
	sha256: Sha256Hex,
	origin: FileOrigin,
	created_at: Schema.DateTimeUtc,
	expires_at: Schema.NullOr(Schema.DateTimeUtc)
		.annotate({
			description: "When the file is deleted automatically, or null when it is kept until deleted",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
})
/** Decoded API resource type for a stored file. */
export type File = typeof FileResource.Type

/** Request body that starts a file upload in parts. */
export const CreateFileUploadBody = Schema.Struct({
	filename: FileName.annotate({ description: "The file's name" }),
	content_type: Schema.optionalKey(
		ArtifactContentType.annotate({
			description: "Media type; inferred from the filename extension when omitted",
		}),
	),
	size: Schema.Int.check(
		Schema.isBetween({ minimum: 1, maximum: MAX_PART_UPLOAD_FILE_BYTES }),
	).annotate({
		description: `The file's exact size in bytes, at most ${MAX_PART_UPLOAD_FILE_BYTES}`,
	}),
	expires_in_seconds: Schema.optionalKey(
		Schema.Int.check(
			Schema.isBetween({ minimum: MIN_FILE_LIFETIME_SECONDS, maximum: MAX_FILE_LIFETIME_SECONDS }),
		).annotate({
			description: "Seconds after completion until the file is deleted automatically",
		}),
	),
})
/** Decoded request body that starts a file upload in parts. */
export type CreateFileUploadBody = typeof CreateFileUploadBody.Type

/** A file being uploaded in parts. */
export const FileUploadResource = Schema.Struct({
	id: FileId,
	type: Schema.Literal("file_upload"),
	filename: FileName,
	content_type: Schema.String,
	size: PositiveInt.annotate({ description: "The file's size in bytes" }),
	part_size: PositiveInt.annotate({
		description:
			"Bytes in every part but the last, which holds the rest. Part n covers bytes (n-1)*part_size up to n*part_size.",
	}),
	parts: PositiveInt.annotate({ description: "How many parts the file is sent in" }),
	uploaded_parts: Schema.Array(PositiveInt).annotate({
		description: "The parts received so far, in order; send the others to resume",
	}),
	expires_at: Schema.DateTimeUtc.annotate({
		description: "When an upload that was not completed is removed",
	}),
})
/** Decoded file upload in parts. */
export type FileUpload = typeof FileUploadResource.Type

/** Request body that completes a file upload in parts. */
export const CompleteFileUploadBody = Schema.Struct({
	sha256: Sha256Hex.annotate({
		description: "The SHA-256 of the whole file; the upload is refused when the parts differ",
	}),
})
/** Decoded request body that completes a file upload in parts. */
export type CompleteFileUploadBody = typeof CompleteFileUploadBody.Type

/** Response schema for the latest output capture recorded for a session. */
export const SessionOutputsResource = Schema.Struct({
	type: Schema.Literal("session_outputs"),
	session_id: SessionId,
	turn: NonNegativeInt.annotate({
		description: "The latest turn whose outputs were recorded, or 0 when none has been",
	}),
	status: Schema.Literals(["none", "saved", "skipped"]).annotate({
		description:
			"When saved, the listed files come from that turn. When skipped, the listed files come from the last turn that saved outputs",
	}),
	reason: Schema.NullOr(Schema.String).annotate({
		description: "Why the turn's outputs were skipped",
	}),
	files: Schema.Array(FileResource),
	skipped: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })).annotate({
		description: "Files and directories skipped while saving outputs, with a reason for each",
	}),
	recorded_at: Schema.NullOr(Schema.DateTimeUtc),
})
/** Decoded API resource type for a session's latest output capture. */
export type SessionOutputs = typeof SessionOutputsResource.Type

/** Response schema for a single turn's output capture entry in a session's output history. */
export const SessionOutputCapture = Schema.Struct({
	type: Schema.Literal("session_output_capture"),
	session_id: SessionId,
	turn: PositiveInt,
	status: Schema.Literals(["saved", "skipped"]),
	reason: Schema.NullOr(Schema.String),
	files: Schema.Array(FileResource).annotate({
		description:
			"Files saved by this capture that have not been deleted. Empty for a skipped capture.",
	}),
	skipped: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
	recorded_at: Schema.DateTimeUtc,
})

/** Response schema confirming deletion of a stored file. */
export const FileDeleted = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("file_deleted"),
})
/** Decoded response type confirming deletion of a stored file. */
export type FileDeleted = typeof FileDeleted.Type

/** Response schema confirming deletion of an artifact. */
export const ArtifactDeleted = Schema.Struct({
	id: Schema.String,
	type: Schema.Literal("artifact_deleted"),
})
/** Decoded response type confirming deletion of an artifact. */
export type ArtifactDeleted = typeof ArtifactDeleted.Type

/** Schema for the bounded non-empty list of event types subscribed by an outbound webhook. */
export const WebhookEventSubscriptions = Schema.Array(WebhookEventSubscription)
	.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_WEBHOOK_EVENT_TYPES))
	.annotate({
		description:
			'Subscribed event types (or ["*"] for all event types). An automation run emits automation_run.started when it starts, whatever started it, automation_run.waiting each time the run or one of its parallel branches starts to wait for an approval, a signal or a delay, and automation_run.succeeded, skipped, failed or cancelled when it ends. After automation_run.waiting, read the run: wait and branch_waits say what it waits for and until when. A run whose last step is an agent sends automation_run.succeeded once its session has started; first_turn on the run and last_run on the automation say how the turn of the agent ended. session.status_idled is sent when a turn ends or pauses for input, including tool approval.',
	})

/** Request body schema for registering a new outbound webhook endpoint. */
export const CreateWebhookBody = Schema.Struct({
	url: WebhookUrl.annotate({
		description: "Public HTTPS destination URL that receives signed webhook POST requests",
	}),
	description: Schema.optionalKey(
		WebhookDescription.annotate({
			description: "Optional human-readable description for this webhook endpoint",
		}),
	),
	event_types: WebhookEventSubscriptions,
	filters: Schema.optionalKey(
		WebhookFilters.annotate({
			description:
				"Limit the endpoint to the events of some agents, sessions and automations. An event must match every list that is set.",
		}),
	),
})
/** Decoded request body type for creating an outbound webhook endpoint. */
export type CreateWebhookBody = typeof CreateWebhookBody.Type

/** Request body schema for updating or reactivating an outbound webhook endpoint. */
export const UpdateWebhookBody = Schema.Struct({
	url: Schema.optionalKey(
		WebhookUrl.annotate({
			description: "New public HTTPS destination URL",
		}),
	),
	description: Schema.optionalKey(
		WebhookDescription.annotate({
			description: "Updated description for this webhook endpoint",
		}),
	),
	event_types: Schema.optionalKey(WebhookEventSubscriptions),
	filters: Schema.optionalKey(
		WebhookFilters.annotate({
			description:
				"Replace the limits on the endpoint (an empty object clears them) to the events of some agents, sessions and automations. An event must match every list that is set.",
		}),
	),
	reactivate: Schema.optionalKey(
		Schema.Boolean.annotate({
			description: "Set to true to reactivate a paused or auto-disabled endpoint",
		}),
	),
})
/** Decoded request body type for updating an outbound webhook endpoint. */
export type UpdateWebhookBody = typeof UpdateWebhookBody.Type

const WebhookCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** Response schema for an outbound webhook endpoint configuration. */
export const WebhookResource = Schema.Struct({
	id: WebhookId,
	type: Schema.Literal("webhook"),
	status: WebhookEndpointStatus,
	url: Schema.String,
	description: Schema.String,
	event_types: Schema.Array(Schema.String),
	filters: WebhookFilters.annotate({
		description:
			"The agents, sessions and automations the endpoint is limited to; empty when it receives the workspace's events.",
	}).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
	definition_revision: PositiveInt,
	secret_revision: PositiveInt,
	previous_secret_expires_at: Schema.NullOr(Schema.DateTimeUtc).annotate({
		description: "When the previous signing secret stops being sent after a rotation, or null",
	}),
	consecutive_failures: WebhookCount,
	last_failure_at: Schema.NullOr(Schema.DateTimeUtc),
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
})
/** Decoded API resource type for an outbound webhook endpoint. */
export type Webhook = typeof WebhookResource.Type

/** Response schema returned once on webhook creation, including the initial signing secret. */
export const WebhookCreatedResource = WebhookResource.mapFields((fields) => ({
	...fields,
	signing_secret: NonEmptyString.annotate({
		description:
			"Standard Webhooks signing secret (whsec_...). Shown once when the endpoint is created.",
	}),
}))
/** Decoded response type for a newly created outbound webhook endpoint. */
export type WebhookCreated = typeof WebhookCreatedResource.Type

/** Response schema returned once when rotating an outbound webhook's signing secret. */
export const WebhookSecretRotatedResource = WebhookResource.mapFields((fields) => ({
	...fields,
	signing_secret: NonEmptyString.annotate({
		description:
			"New Standard Webhooks signing secret (whsec_...). Shown once; the previous secret stays active for 24 hours.",
	}),
}))
/** Decoded response type for a webhook signing secret rotation. */
export type WebhookSecretRotated = typeof WebhookSecretRotatedResource.Type

/** Response schema confirming deletion of an outbound webhook endpoint. */
export const WebhookDeletedResource = Schema.Struct({
	id: WebhookId,
	type: Schema.Literal("webhook_deleted"),
})
/** Decoded response type confirming deletion of an outbound webhook endpoint. */
export type WebhookDeleted = typeof WebhookDeletedResource.Type

/** Response schema for a single outbound webhook delivery attempt record. */
export const WebhookDeliveryResource = Schema.Struct({
	id: WebhookDeliveryId,
	type: Schema.Literal("webhook_delivery"),
	webhook_id: WebhookId,
	event_id: WebhookEventId,
	event_type: Schema.String,
	status: WebhookDeliveryStatus,
	attempt_count: WebhookCount,
	max_attempts: PositiveInt,
	next_attempt_at: Schema.NullOr(Schema.DateTimeUtc),
	last_attempt_at: Schema.NullOr(Schema.DateTimeUtc),
	last_http_status: Schema.NullOr(Schema.Int),
	last_outcome: Schema.NullOr(WebhookDeliveryOutcome),
	last_error: Schema.NullOr(Schema.String),
	created_at: Schema.DateTimeUtc,
	updated_at: Schema.DateTimeUtc,
	completed_at: Schema.NullOr(Schema.DateTimeUtc),
})
/** Decoded API resource type for an outbound webhook delivery record. */
export type WebhookDelivery = typeof WebhookDeliveryResource.Type

/** Schema decoding a positive decimal path parameter string into an artifact version integer. */
export const ArtifactVersionFromString = Schema.String.check(
	Schema.isPattern(/^[1-9]\d{0,8}$/u, { expected: "a positive whole number" }),
)
	.annotate({ description: "Artifact version number" })
	.pipe(
		Schema.decodeTo(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999_999_999 })), {
			decode: SchemaGetter.transform(Number),
			encode: SchemaGetter.transform(String),
		}),
	)

const queuePosition = Schema.optionalKey(
	Schema.NullOr(PositiveInt).annotate({
		description:
			"The session's place in the workspace's line for a running slot; 1 is next. Null unless queue_reason is running_session_limit.",
	}),
)

/** Receipt schema returned when a `user.message` event is accepted by a session. */
export const UserMessageEventReceipt = Schema.Struct({
	type: Schema.Literal("user.message"),
	id: Schema.String,
	processed_at: Schema.NullOr(Schema.DateTimeUtc),
	turn: Schema.NullOr(PositiveInt).annotate({
		description:
			"The turn the message starts or joins. Null for a scheduled message: it runs as whatever turn comes next when its time arrives.",
	}),
	queued: Schema.Boolean,
	content: SessionEventFields["user.message"].content,
	scheduled_for: Schema.NullOr(Schema.DateTimeUtc)
		.annotate({
			description:
				"When a scheduled message is sent, or a repeating one is sent next; null for one sent now.",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	repeat: Schema.optionalKey(
		MessageRepeat.annotate({ description: "When a repeating message is sent. Absent on others." }),
	),
	queue_reason: Schema.optionalKey(
		Schema.NullOr(Schema.Literals(["running_turn", "running_session_limit"])).annotate({
			description:
				"What the message waits for. running_turn: the session's own turn to end. running_session_limit: a session of the workspace to go idle. Null when it started a turn, reached the running one, or is scheduled. Absent when the same message was sent before.",
		}),
	),
	queue_position: queuePosition,
})
/** Decoded receipt type for an accepted `user.message` session event. */
export type UserMessageEventReceipt = typeof UserMessageEventReceipt.Type

/** Schema for a message waiting behind a session's running turn. */
export const SessionQueuedInput = Schema.Struct({
	type: Schema.Literal("session_input"),
	can_steer: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Whether this waiting message can be offered to the running turn now. The turn may stop accepting messages before the request arrives.",
		}),
	),
	id: Schema.String.annotate({ description: "The ID of the message's user.message event." }),
	turn: Schema.NullOr(PositiveInt).annotate({
		description:
			"The turn the message joins when it starts. Null for a scheduled message: its turn is known once it is sent.",
	}),
	queued_at: Schema.DateTimeUtc,
	content: SessionEventFields["user.message"].content,
	scheduled_for: Schema.NullOr(Schema.DateTimeUtc)
		.annotate({
			description:
				"When a scheduled message is sent, or a repeating one is sent next; null for one waiting behind the running turn.",
		})
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	repeat: Schema.optionalKey(
		MessageRepeat.annotate({ description: "When a repeating message is sent. Absent on others." }),
	),
	queue_reason: Schema.optionalKey(
		Schema.NullOr(Schema.Literals(["running_turn", "running_session_limit", "held"])).annotate({
			description:
				"What the message waits for. running_turn: the session's own turn to end. running_session_limit: a session of the workspace to go idle. held: another message, because the turn before it was stopped. Null for a scheduled message.",
		}),
	),
	queue_position: queuePosition,
})
/** Decoded type for a message waiting behind a session's running turn. */
export type SessionQueuedInput = typeof SessionQueuedInput.Type

/** Schema answered when a queued message is taken back. */
export const SessionQueuedInputCancelled = Schema.Struct({
	type: Schema.Literal("session_input_cancelled"),
	id: Schema.String,
})
/** Decoded type answered when a queued message is taken back. */
export type SessionQueuedInputCancelled = typeof SessionQueuedInputCancelled.Type

/** Wire schema answered when a queued message is handed to the running turn. */
export const SessionQueuedInputSteered = Schema.Struct({
	type: Schema.Literal("session_input_steered"),
	id: Schema.String,
	turn: PositiveInt.annotate({ description: "The running turn the message joined." }),
})
/** Decoded type answered when a queued message is handed to the running turn. */
export type SessionQueuedInputSteered = typeof SessionQueuedInputSteered.Type

/** Receipt schema returned when a `user.interrupt` event is accepted by a session. */
export const UserInterruptEventReceipt = Schema.Struct({
	actor: Schema.optionalKey(Actor),
	type: Schema.Literal("user.interrupt"),
	id: Schema.String,
	processed_at: Schema.NullOr(Schema.DateTimeUtc),
})
/** Decoded receipt type for an accepted `user.interrupt` session event. */
export type UserInterruptEventReceipt = typeof UserInterruptEventReceipt.Type

/** Receipt schema returned when a `user.tool_confirmation` event is accepted by a session. */
export const UserToolConfirmationEventReceipt = Schema.Struct({
	actor: Schema.optionalKey(Actor),
	type: Schema.Literal("user.tool_confirmation"),
	id: Schema.String,
	processed_at: Schema.NullOr(Schema.DateTimeUtc),
	tool_use_id: ToolUseEventId,
	result: ToolConfirmationResult,
	deny_message: Schema.optionalKey(DenyMessage),
	edited_input: Schema.optionalKey(Schema.JsonObject),
})
/** Decoded receipt type for an accepted `user.tool_confirmation` session event. */
export type UserToolConfirmationEventReceipt = typeof UserToolConfirmationEventReceipt.Type

/** Receipt schema returned when a `user.custom_tool_result` event is accepted by a session. */
export const UserCustomToolResultEventReceipt = Schema.Struct({
	actor: Schema.optionalKey(Actor),
	type: Schema.Literal("user.custom_tool_result"),
	id: Schema.String,
	processed_at: Schema.NullOr(Schema.DateTimeUtc),
	custom_tool_use_id: ToolUseEventId,
	content: Schema.optionalKey(SessionEventFields["user.custom_tool_result"].content),
	is_error: Schema.optionalKey(Schema.Boolean),
})
/** Decoded receipt type for an accepted `user.custom_tool_result` session event. */
export type UserCustomToolResultEventReceipt = typeof UserCustomToolResultEventReceipt.Type

/** Receipt schema returned when a `system.message` event is accepted by a session. */
export const SystemMessageEventReceipt = Schema.Struct({
	type: Schema.Literal("system.message"),
	id: Schema.String,
	processed_at: Schema.DateTimeUtc,
	content: TextBlocks,
})

/** Union schema of receipts returned for individual submitted session events. */
export const SendSessionEventReceipt = Schema.Union([
	SystemMessageEventReceipt,
	UserMessageEventReceipt,
	UserInterruptEventReceipt,
	UserToolConfirmationEventReceipt,
	UserCustomToolResultEventReceipt,
]).annotate({ identifier: "SendSessionEventReceipt" })
/** Decoded union type of receipts for individual submitted session events. */
export type SendSessionEventReceipt = typeof SendSessionEventReceipt.Type

/** Response schema wrapping the ordered list of accepted session event receipts. */
export const SendSessionEventsResponse = Schema.Struct({
	data: Schema.Array(SendSessionEventReceipt),
})
/** Decoded response type returned after submitting a batch of session events. */
export type SendSessionEventsResponse = typeof SendSessionEventsResponse.Type

const wireSessionEvent = <const T extends SessionEventType, const F extends Schema.Struct.Fields>(
	type: T,
	fields: F,
) =>
	Schema.Struct({
		id: Schema.String,
		seq: PositiveInt,
		type: Schema.Literal(type),
		created_at: Schema.DateTimeUtc,
		processed_at: Schema.NullOr(Schema.DateTimeUtc),
		...fields,
	})

/** Wire schema for a `system.message` session event. */
export const SystemMessageSessionEvent = wireSessionEvent(
	"system.message",
	SessionEventFields["system.message"],
).annotate({ description: "Privileged context appended to the session's system instructions." })

/** Wire schema for a `user.message` session event. */
export const UserMessageSessionEvent = wireSessionEvent(
	"user.message",
	SessionEventFields["user.message"],
).annotate({
	description: "A user message in the session conversation, with text and image content blocks.",
})
/** Wire schema for a `user.interrupt` session event. */
export const UserInterruptSessionEvent = wireSessionEvent(
	"user.interrupt",
	SessionEventFields["user.interrupt"],
).annotate({ description: "An interrupt that stops the agent's current turn." })
/** Wire schema for a `user.message_cancelled` session event. */
export const UserMessageCancelledSessionEvent = wireSessionEvent(
	"user.message_cancelled",
	SessionEventFields["user.message_cancelled"],
).annotate({
	description:
		"A queued user.message was taken back before it joined a turn. That message is no longer in the log; a client that already showed it drops it.",
})
/** Wire schema for a `user.message_steered` session event. */
export const UserMessageSteeredSessionEvent = wireSessionEvent(
	"user.message_steered",
	SessionEventFields["user.message_steered"],
).annotate({
	description:
		"A queued user.message was handed to the running turn, which reads it before its next model call. The message no longer waits for a turn of its own.",
})
/** Wire schema for a `user.message_requeued` session event. */
export const UserMessageRequeuedSessionEvent = wireSessionEvent(
	"user.message_requeued",
	SessionEventFields["user.message_requeued"],
).annotate({
	description:
		"A user.message that was handed to the running turn came too late for that turn's answer, or the turn ended without one. The message waits for a later turn. It comes before the ending turn's session.status_idle.",
})
/** Wire schema for a `user.tool_confirmation` session event. */
export const UserToolConfirmationSessionEvent = wireSessionEvent("user.tool_confirmation", {
	...SessionEventFields["user.tool_confirmation"],
	tool_use_id: ToolUseEventId,
})
/** Wire schema for a `user.custom_tool_result` session event. */
export const UserCustomToolResultSessionEvent = wireSessionEvent("user.custom_tool_result", {
	...SessionEventFields["user.custom_tool_result"],
	custom_tool_use_id: ToolUseEventId,
})
/** Wire schema for an `agent.custom_tool_use` session event. */
export const AgentCustomToolUseSessionEvent = wireSessionEvent("agent.custom_tool_use", {
	...SessionEventFields["agent.custom_tool_use"],
	tool_use_id: ToolUseEventId,
})
/** Wire schema for a `session.status_running` session event. */
export const SessionStatusRunningEvent = wireSessionEvent(
	"session.status_running",
	SessionEventFields["session.status_running"],
).annotate({ description: "The agent is processing a turn." })
/** Wire schema for a `span.model_request_start` session event. */
export const SpanModelRequestStartEvent = wireSessionEvent(
	"span.model_request_start",
	SessionEventFields["span.model_request_start"],
).annotate({ description: "A model request started." })
const TOOL_CALL_RECORD =
	"A turn's calls come before its end event, whether the turn replied, failed or was interrupted."
/** Wire schema for an `agent.tool_use` session event. */
export const AgentToolUseSessionEvent = wireSessionEvent("agent.tool_use", {
	...SessionEventFields["agent.tool_use"],
	tool_use_id: ToolUseEventId,
}).annotate({ description: `The agent called a tool. ${TOOL_CALL_RECORD}` })
/** Wire schema for an `agent.tool_result` session event. */
export const AgentToolResultSessionEvent = wireSessionEvent("agent.tool_result", {
	...SessionEventFields["agent.tool_result"],
	tool_use_id: ToolUseEventId,
}).annotate({
	description: `The result of a tool call, including why the call was rejected when applicable. ${TOOL_CALL_RECORD}`,
})
/** Wire schema for an `agent.mcp_tool_use` session event. */
export const AgentMcpToolUseSessionEvent = wireSessionEvent("agent.mcp_tool_use", {
	...SessionEventFields["agent.mcp_tool_use"],
	tool_use_id: ToolUseEventId,
}).annotate({ description: `Records an MCP call the model made. ${TOOL_CALL_RECORD}` })
/** Wire schema for an `agent.mcp_tool_result` session event. */
export const AgentMcpToolResultSessionEvent = wireSessionEvent("agent.mcp_tool_result", {
	...SessionEventFields["agent.mcp_tool_result"],
	tool_use_id: ToolUseEventId,
	mcp_tool_use_id: Schema.optionalKey(ToolUseEventId),
}).annotate({
	description: `Records what an MCP call the model made returned, or, with rejected, why it did not run. ${TOOL_CALL_RECORD}`,
})
/** Wire schema for an `agent.thinking` session event. */
export const AgentThinkingSessionEvent = wireSessionEvent(
	"agent.thinking",
	SessionEventFields["agent.thinking"],
).annotate({ description: "The agent is thinking." })
/** Wire schema for an `agent.message` session event. */
export const AgentMessageSessionEvent = wireSessionEvent(
	"agent.message",
	SessionEventFields["agent.message"],
).annotate({ description: "The agent's response, with text content blocks." })
/** Wire schema for a `span.model_request_end` session event. */
export const SpanModelRequestEndEvent = wireSessionEvent("span.model_request_end", {
	...SessionEventFields["span.model_request_end"],
	start_event_id: Schema.optionalKey(NonEmptyString),
}).annotate({ description: "A model request finished. Includes token usage in model_usage." })
/** Wire schema for a `session.status_idle` session event. */
export const SessionStatusIdleEvent = wireSessionEvent("session.status_idle", {
	...SessionEventFields["session.status_idle"],
	stop_reason: Schema.Union([RequiresActionStopReason, StopReason]),
	stop_details: Schema.NullOr(
		Schema.Struct({
			type: Schema.Literal("refusal"),
			category: Schema.NullOr(Schema.String),
			explanation: Schema.NullOr(Schema.String),
		}),
	).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
	interrupted: Schema.optionalKey(
		Schema.Literal(true).annotate({
			description:
				"True when an interrupt ended the turn: a user.interrupt event, or a message sent while the turn waited for an answer. The stop_reason of such a turn is end_turn, as after a reply. Every other event omits it, and so do older servers.",
		}),
	),
	budget_stop: Schema.optionalKey(
		BudgetStop.annotate({
			description:
				"With stop_reason budget_reached or budget_unavailable, the budget or spend limit that stopped the turn and why. Left out when a limit could not be read, for other stops and by older servers.",
		}),
	),
	output_grade: Schema.optionalKey(
		OutputGrade.annotate({
			description:
				"Whether the reply matched the run's output_schema, as on the run. Left out for a run without output_schema, one that ended without a reply, and one from an older server.",
		}),
	),
	cancelled_event_ids: Schema.optionalKey(CancelledEventIds),
	usage: Schema.optionalKey(
		ModelUsage.annotate({
			description:
				"Tokens this turn's model requests used up to this event, summed over every span.model_request_end in the turn. A requires_action pause reports the turn so far; the idle event that ends the turn carries its total. Older servers may omit this field.",
		}),
	),
	cost: Schema.optionalKey(
		TurnCost.annotate({
			description:
				"What this turn has cost up to this event. The usage routes stay the source of truth.",
		}),
	),
	context: Schema.optionalKey(
		TurnContext.annotate({
			description:
				"How full the conversation's context is after this turn. Absent when no model request of the turn reported its tokens.",
		}),
	),
}).annotate({
	description:
		"The agent stopped processing a turn. An applied user.interrupt ends the turn with stop_reason.type end_turn. An output cap ends the turn with end_turn and a truncated agent.message. The limit of tool calls in one turn ends it with tool_limit; the next user.message continues the work. A pause or a change to its pending calls uses requires_action.",
})
/** Wire schema for a `session.error` session event. */
export const SessionErrorSessionEvent = wireSessionEvent(
	"session.error",
	SessionEventFields["session.error"],
).annotate({
	description:
		"An error occurred while processing a turn. Includes the error and its retry status.",
})
/** Wire schema for a `session.agent_updated` session event. */
export const SessionAgentUpdatedEvent = wireSessionEvent(
	"session.agent_updated",
	SessionEventFields["session.agent_updated"],
).annotate({
	description:
		"The session moved to another version of its Agent. Turns before this event ran on from_version, turns after it run on to_version.",
})
/** Wire schema for a `session.model_fallback` session event. */
export const SessionModelFallbackEvent = wireSessionEvent(
	"session.model_fallback",
	SessionEventFields["session.model_fallback"],
).annotate({
	description:
		"The provider of the turn's model stayed unavailable, so the rest of the turn runs on the next of its fallbacks.",
})

/** Wire schema for a `session.status_queued` session event. */
export const SessionStatusQueuedEvent = wireSessionEvent(
	"session.status_queued",
	SessionEventFields["session.status_queued"],
).annotate({
	description:
		"A message sent with admission queue waits for one of the workspace's running sessions to go idle. session.status_running follows when its turn starts, or a session.error of type admission_timeout after an hour.",
})

/** Wire schema for a `session.status_terminated` session event. */
export const SessionStatusTerminatedEvent = wireSessionEvent("session.status_terminated", {
	...SessionEventFields["session.status_terminated"],
	cancelled_event_ids: Schema.optionalKey(CancelledEventIds),
})
/** Wire schema for a `session.archived` session event. */
export const SessionArchivedEvent = wireSessionEvent(
	"session.archived",
	SessionEventFields["session.archived"],
)

/** Wire schema for a `session.subagent_idle` session event. */
export const SessionSubagentIdleEvent = wireSessionEvent(
	"session.subagent_idle",
	SessionEventFields["session.subagent_idle"],
).annotate({
	description:
		"A subagent this session started ended a turn. Read what it did from its own session. It does not start a turn of this session.",
})

/** Wire schema for a `session.machine_used` session event. */
export const SessionMachineUsedEvent = wireSessionEvent(
	"session.machine_used",
	SessionEventFields["session.machine_used"],
).annotate({
	description:
		"The session's machine worked outside a tool call. It counts as machine time, as a tool result's machine field does. Time close together is reported once, up to a minute later, so the event can arrive while the session is idle.",
})

/** Union schema of all persisted wire events emitted on a session event log. */
export const SessionEvent = Schema.Union([
	SystemMessageSessionEvent,
	UserMessageSessionEvent,
	UserInterruptSessionEvent,
	UserMessageCancelledSessionEvent,
	UserMessageSteeredSessionEvent,
	UserMessageRequeuedSessionEvent,
	UserToolConfirmationSessionEvent,
	UserCustomToolResultSessionEvent,
	SessionStatusRunningEvent,
	SpanModelRequestStartEvent,
	AgentToolUseSessionEvent,
	AgentToolResultSessionEvent,
	AgentMcpToolUseSessionEvent,
	AgentMcpToolResultSessionEvent,
	AgentCustomToolUseSessionEvent,
	AgentThinkingSessionEvent,
	AgentMessageSessionEvent,
	SpanModelRequestEndEvent,
	SessionStatusIdleEvent,
	SessionErrorSessionEvent,
	SessionModelFallbackEvent,
	SessionAgentUpdatedEvent,
	SessionStatusQueuedEvent,
	SessionStatusTerminatedEvent,
	SessionArchivedEvent,
	SessionSubagentIdleEvent,
	SessionMachineUsedEvent,
]).annotate({ identifier: "SessionEvent" })

/** Decoded union type of all persisted session wire events. */
export type SessionEvent = typeof SessionEvent.Type

/** An event of a type added to the API after this client version, with the event as sent under `raw`. */
export const UnknownSessionEvent = Schema.Struct({
	type: Schema.Literal("unknown_event"),
	id: NonEmptyString,
	seq: NonNegativeInt,
	event_type: NonEmptyString,
	raw: Schema.JsonObject,
})
/** Decoded type of an event whose type this client version does not know. */
export type UnknownSessionEvent = typeof UnknownSessionEvent.Type

/**
 * How an event of a later type is read. It refuses a type this version knows, so a known event with a broken
 * shape fails instead of passing as unknown.
 */
const LaterSessionEvent = Schema.StructWithRest(
	Schema.Struct({
		type: NonEmptyString.check(
			Schema.makeFilter((type: string) => !Object.hasOwn(SessionEventFields, type), {
				expected: "an event type this version does not know",
				toJsonSchema: () => ({ "x-forge-later-event": true }),
			}),
		),
		id: NonEmptyString,
		seq: NonNegativeInt,
	}),
	[Schema.Record(Schema.String, Schema.Json)],
).pipe(
	Schema.decodeTo(UnknownSessionEvent, {
		decode: SchemaGetter.transform((raw) => ({
			type: "unknown_event" as const,
			id: raw.id,
			seq: raw.seq,
			event_type: raw.type,
			raw,
		})),
		encode: SchemaGetter.transform((event) => ({
			...event.raw,
			type: event.event_type,
			id: event.id,
			seq: event.seq,
		})),
	}),
)

/**
 * A session event as a client reads it from a page or a stream: one of the known events, or an event of a type
 * a later release added, so a client keeps reading when the server is newer than it is. Generated types and
 * the API document write its first member only, the events that exist.
 */
export const SessionEventOrLater = Schema.Union([SessionEvent, LaterSessionEvent]).annotate({
	knownFirst: true,
})
/** Decoded type of a session event read by a client. */
export type SessionEventOrLater = typeof SessionEventOrLater.Type

const SessionPreviewType = Schema.Literals(["agent.message", "agent.thinking"])
/** Union of session event types that support incremental streaming previews. */
export type SessionPreviewType = typeof SessionPreviewType.Type

/** Schema for an incremental streaming preview frame (`event_start` or `event_delta`). */
export const SessionEventPreview = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("event_start"),
		event: Schema.Struct({ id: Schema.String, type: SessionPreviewType }),
	}),
	Schema.Struct({
		type: Schema.Literal("event_delta"),
		event_id: Schema.String,
		delta: Schema.Struct({
			type: Schema.Literal("content_delta"),
			index: NonNegativeInt.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
			content: Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
		}),
	}),
]).annotate({ identifier: "SessionEventPreview" })
/** Decoded type for an incremental session event preview frame. */
export type SessionEventPreview = typeof SessionEventPreview.Type

/** Union schema of persisted session events and incremental preview frames sent over SSE. */
export const SessionStreamEvent = Schema.Union([SessionEvent, SessionEventPreview])
/** Decoded union type of items emitted by a session event stream. */
export type SessionStreamEvent = typeof SessionStreamEvent.Type

const SessionEventInclude = Schema.optionalKey(
	Schema.Literal("thinking").annotate({
		description:
			"More to return with the events. thinking: the text of each finished agent.thinking event, in its content.",
	}),
)

const SessionPreviewTypes = Schema.Array(SessionPreviewType)
	.check(Schema.isMaxLength(100))
	.annotate({ description: "Event types to preview on this connection." })

const listResponse = <A extends Schema.Top>(resource: A) =>
	Schema.Struct({
		data: Schema.Array(resource),
		next_page: Schema.NullOr(Schema.String).annotate({
			description: "Token for the next page, or null when there are no more results.",
		}),
	})

/** Paginated response schema for listing session events. */
export const ListSessionEventsResponse = listResponse(SessionEventOrLater)
/** Decoded paginated response type for listing session events. */
export type ListSessionEventsResponse = typeof ListSessionEventsResponse.Type

const MemoryListPage = Schema.String.check(
	Schema.isMaxLength(2400),
	Schema.isPattern(/^[A-Za-z0-9_-]+$/u, { expected: "a page token from next_page" }),
).annotate({
	description: "Token from the previous response's next_page. Keep the same path filters.",
})

/** Paginated response schema for listing automation runs. */
export const ListAutomationRunsResponse = listResponse(AutomationRunResource)
/** Decoded paginated response type for listing automation runs. */
export type ListAutomationRunsResponse = typeof ListAutomationRunsResponse.Type

const VersionPage = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)).annotate({
	description: "Opaque cursor returned by the previous page.",
})

/** Paginated response schema for listing versions of an agent. */
export const ListAgentVersionsResponse = Schema.Struct({
	data: Schema.Array(AgentResource),
	next_page: Schema.NullOr(VersionPage),
})

/** Paginated response schema for listing versions of an artifact. */
export const ListArtifactVersionsResponse = Schema.Struct({
	data: Schema.Array(ArtifactVersionSummaryResource),
	next_page: Schema.NullOr(VersionPage),
})
/** Decoded paginated response type for listing artifact versions. */
export type ListArtifactVersionsResponse = typeof ListArtifactVersionsResponse.Type

/** Paginated response schema for listing agents. */
export const ListAgentsResponse = listResponse(AgentResource)
/** Decoded paginated response type for listing agents. */
export type ListAgentsResponse = typeof ListAgentsResponse.Type

/** Paginated response schema for listing environments. */
export const ListEnvironmentsResponse = listResponse(EnvironmentResource)
/** Paginated response schema for listing memory stores. */
export const ListMemoryStoresResponse = listResponse(MemoryStoreSnapshot)
/** Decoded paginated response type for listing environments. */
export type ListEnvironmentsResponse = typeof ListEnvironmentsResponse.Type

/** Paginated response schema for listing sessions with forward and reverse cursors. */
export const ListSessionsResponse = Schema.Struct({
	...listResponse(SessionResource).fields,
	prev_page: Schema.optionalKey(
		Schema.NullOr(Schema.String).annotate({
			description: "Token for the preceding page, or null on the first page.",
		}),
	),
})
/** Decoded paginated response type for listing sessions. */
export type ListSessionsResponse = typeof ListSessionsResponse.Type

/** Paginated response schema for listing stored files. */
export const ListFilesResponse = listResponse(FileResource)
/** Decoded paginated response type for listing stored files. */
export type ListFilesResponse = typeof ListFilesResponse.Type

/** Paginated response schema for listing artifact summaries. */
export const ListArtifactsResponse = listResponse(ArtifactSummaryResource)
/** Decoded paginated response type for listing artifact summaries. */
export type ListArtifactsResponse = typeof ListArtifactsResponse.Type

/** Paginated response schema for listing credential vaults. */
export const ListVaultsResponse = listResponse(VaultResource)
/** Decoded paginated response type for listing credential vaults. */
export type ListVaultsResponse = typeof ListVaultsResponse.Type

/** Paginated response schema for listing credentials within a vault. */
export const ListCredentialsResponse = listResponse(CredentialResponse)
/** Decoded paginated response type for listing vault credentials. */
export type ListCredentialsResponse = typeof ListCredentialsResponse.Type

/** Paginated response schema for listing automations. */
export const ListAutomationsResponse = listResponse(AutomationResource)
/** Decoded paginated response type for listing automations. */
export type ListAutomationsResponse = typeof ListAutomationsResponse.Type

/** Paginated response schema for listing outbound webhooks. */
export const ListWebhooksResponse = listResponse(WebhookResource)
/** Decoded paginated response type for listing outbound webhooks. */
export type ListWebhooksResponse = typeof ListWebhooksResponse.Type

/** Paginated response schema for listing outbound webhook deliveries. */
export const ListWebhookDeliveriesResponse = listResponse(WebhookDeliveryResource)
/** Decoded paginated response type for listing outbound webhook deliveries. */
export type ListWebhookDeliveriesResponse = typeof ListWebhookDeliveriesResponse.Type

/** Schema decoding a decimal query string into a bounded non-negative integer cursor. */
export const CursorFromString = Schema.String.check(
	Schema.isPattern(/^\d{1,15}$/u, { expected: "an event sequence number" }),
).pipe(
	Schema.decodeTo(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_QUERY_INTEGER })), {
		decode: SchemaGetter.transform(Number),
		encode: SchemaGetter.transform(String),
	}),
)

const EventListPage = Schema.String.check(
	Schema.isPattern(/^\d{1,15}$/u, { expected: "a page token from next_page" }),
).annotate({
	description: "Opaque pagination cursor from the previous response's next_page.",
})

const CALENDAR_DATE = String.raw`\d{4}-\d{2}-\d{2}`
const timeWithZone = (fractionDigits: number) =>
	String.raw`T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,${fractionDigits}})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)`

const isCalendarDate = (value: string) => {
	const date = value.slice(0, 10)
	return new Date(`${date}T00:00:00Z`).toJSON()?.startsWith(date) === true
}

const timeInput = (written: Schema.String, pattern: string, expected: string) =>
	Schema.optionalKey(
		written
			.check(
				Schema.isPattern(new RegExp(`^${pattern}$`, "u"), { expected }),
				Schema.makeFilter(isCalendarDate, { expected: `${expected}, on a day that exists` }),
			)
			.pipe(Schema.decodeTo(Schema.DateTimeUtcFromString)),
	)

/** A time or a day a list or a report is bounded by. A day is its first instant in UTC. */
const timeBound = (description: string) =>
	timeInput(
		Schema.String.annotate({ description }),
		`${CALENDAR_DATE}(?:${timeWithZone(9)})?`,
		"an RFC 3339 time with a time zone, such as 2026-12-18T00:00:00Z, or a date, such as 2026-12-18",
	)

const sessionCreationBound = (description: string) =>
	timeInput(
		Schema.String.annotate({ description, format: "date-time" }),
		`${CALENDAR_DATE}${timeWithZone(3)}`,
		"an RFC 3339 time with a time zone, such as 2026-12-18T00:00:00Z",
	)

const EventTimestampBound = timeBound(
	"An RFC 3339 UTC time or a date (its start in UTC), compared against the event's processed_at timestamp.",
)

/** Schema for an array of session event type literals used to filter event queries. */
export const SessionEventTypes = Schema.Array(
	Schema.Literals(SessionEvent.members.map((event) => event.fields.type.literal)),
)

const LIMIT_1_TO_100 = Schema.isPattern(/^(?:[1-9]\d?|100)$/u, {
	expected: "a whole number from 1 to 100",
})

const EventListLimitFromString = Schema.String.check(LIMIT_1_TO_100)
	.annotate({ description: "Maximum number of events to return (1-100)" })
	.pipe(
		Schema.decodeTo(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })), {
			decode: SchemaGetter.transform(Number),
			encode: SchemaGetter.transform(String),
		}),
	)

const SessionRunLimitFromString = Schema.String.check(LIMIT_1_TO_100)
	.annotate({
		description: `Maximum number of runs to return (1-${MAX_SESSION_RUN_PAGE_SIZE}, default 20)`,
	})
	.pipe(
		Schema.decodeTo(
			Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_SESSION_RUN_PAGE_SIZE })),
			{
				decode: SchemaGetter.transform(Number),
				encode: SchemaGetter.transform(String),
			},
		),
	)

const ListLimitFromString = Schema.String.check(LIMIT_1_TO_100)
	.annotate({ description: "Maximum number of results to return (1-100, default 50)" })
	.pipe(
		Schema.decodeTo(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })), {
			decode: SchemaGetter.transform(Number),
			encode: SchemaGetter.transform(String),
		}),
	)

const OutputHistoryLimitFromString = Schema.String.check(
	Schema.isPattern(/^(?:[1-9]|10)$/u, { expected: "a whole number from 1 to 10" }),
)
	.annotate({ description: "Maximum number of captures to return (1-10, default 10)" })
	.pipe(
		Schema.decodeTo(
			Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_OUTPUT_HISTORY_PAGE_SIZE })),
			{ decode: SchemaGetter.transform(Number), encode: SchemaGetter.transform(String) },
		),
	)

const ModelUsageLimitFromString = Schema.String.check(LIMIT_1_TO_100)
	.annotate({ description: "Maximum number of model requests to return (1-100, default 10)" })
	.pipe(
		Schema.decodeTo(
			Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_MODEL_USAGE_PAGE_SIZE })),
			{
				decode: SchemaGetter.transform(Number),
				encode: SchemaGetter.transform(String),
			},
		),
	)

const SessionResourceLimitFromString = Schema.String.check(
	Schema.isPattern(/^(?:[1-9]\d{0,2}|1000)$/u, { expected: "a whole number from 1 to 1000" }),
)
	.annotate({
		description: "Maximum resources to return (1–1000). Omit to return all remaining resources.",
	})
	.pipe(
		Schema.decodeTo(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 })), {
			decode: SchemaGetter.transform(Number),
			encode: SchemaGetter.transform(String),
		}),
	)

/** The cursor a list answers as next_page, sent back to read the page after it. */
const NextPage = Schema.String.annotate({
	description: "The next_page value of the previous page, to read the page after it.",
})

const sortOrder = Schema.Literals(["asc", "desc"]).annotate({
	description: "Sort order: asc (oldest first) or desc (newest first)",
})

const booleanQuery = (description: string) =>
	Schema.Literals(["true", "false"])
		.annotate({ description })
		.pipe(
			Schema.decodeTo(Schema.Boolean, {
				decode: SchemaGetter.transform((value) => value === "true"),
				encode: SchemaGetter.transform((value) => (value ? "true" : "false")),
			}),
		)

const positiveIntegerFromString = (description: string) =>
	Schema.String.check(Schema.isPattern(/^[1-9]\d{0,14}$/u, { expected: "a positive whole number" }))
		.annotate({ description })
		.pipe(
			Schema.decodeTo(
				Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_QUERY_INTEGER })),
				{
					decode: SchemaGetter.transform(Number),
					encode: SchemaGetter.transform(String),
				},
			),
		)

const RunNumberFromString = positiveIntegerFromString("Run number as a positive integer")
const AgentVersionFromString = positiveIntegerFromString(
	"Agent version. Omit to retrieve the latest version.",
)

const SessionAgentVersionFromString = positiveIntegerFromString(
	"Only sessions on this agent version when agent_id is set.",
)

const ArchiveVersionFromString = positiveIntegerFromString(
	"Expected version. The archive is refused if the resource changed or a live automation uses it.",
)
const ArchiveRevisionFromString = positiveIntegerFromString(
	"Expected revision. The archive is refused if the automation changed.",
)
const AutomationRevisionFromString = positiveIntegerFromString("Published Automation revision")

const resourceListQuery = {
	page: Schema.optionalKey(ResourceListCursor),
	limit: Schema.optionalKey(ListLimitFromString),
	order: Schema.optionalKey(
		Schema.Literals(["asc", "desc"]).annotate({
			description: "Sort order by creation: desc (newest first, the default) or asc",
		}),
	),
	include_archived: Schema.optionalKey(
		booleanQuery("Include archived results: true or false (default false)"),
	),
}

const { include_archived: _archivedArtifacts, ...artifactListQuery } = resourceListQuery

const resourceListCli = {
	intQueryParams: {
		limit: { min: 1, max: 100, metavar: "N" },
	},
}

const agentParams = { agent_id: AgentId.annotate({ description: "Agent ID" }) }
const agentKeyParams = {
	key: SessionKey.annotate({ description: "Your own name for the agent, up to 255 characters" }),
}
const environmentParams = {
	environment_id: EnvironmentId.annotate({ description: "Environment ID" }),
}
const sessionParams = { session_id: SessionId.annotate({ description: "Session ID" }) }
const automationParams = {
	automation_id: AutomationId.annotate({ description: "Automation ID" }),
}
const artifactParams = { artifact_id: ArtifactId.annotate({ description: "Artifact ID" }) }
const artifactVersionParams = { ...artifactParams, version: ArtifactVersionFromString }
const TurnFromString = Schema.String.check(
	Schema.isPattern(/^[1-9]\d{0,8}$/u, { expected: "a positive whole number" }),
)
	.annotate({ description: "Turn number" })
	.pipe(
		Schema.decodeTo(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 999_999_999 })), {
			decode: SchemaGetter.transform(Number),
			encode: SchemaGetter.transform(String),
		}),
	)
const sessionTurnParams = { ...sessionParams, turn: TurnFromString }
const memoryStoreParams = {
	memory_store_id: MemoryStoreId.annotate({ description: "Memory store ID" }),
}
const memoryParams = {
	...memoryStoreParams,
	memory_id: MemoryId.annotate({ description: "Memory ID" }),
}
const memoryVersionParams = {
	...memoryParams,
	version_id: MemoryVersionId.annotate({ description: "Memory version ID" }),
}
const vaultParams = { vault_id: VaultId.annotate({ description: "Vault ID" }) }
const credentialParams = {
	...vaultParams,
	credential_id: CredentialId.annotate({ description: "Credential ID" }),
}
const webhookParams = { webhook_id: WebhookId.annotate({ description: "Webhook ID" }) }
const webhookDeliveryParams = {
	...webhookParams,
	delivery_id: WebhookDeliveryId.annotate({ description: "Webhook delivery ID" }),
}
const webhookDeliveryListQuery = {
	status: Schema.optionalKey(
		WebhookDeliveryStatus.annotate({
			description:
				"Only deliveries with this status: pending, succeeded, failed or skipped. After an outage, list the failed and the skipped ones to redeliver them.",
		}),
	),
	page: Schema.optionalKey(ResourceListCursor),
	limit: Schema.optionalKey(ListLimitFromString),
}
const sessionResourceParams = {
	...sessionParams,
	resource_id: SessionResourceId.annotate({ description: "Session resource ID" }),
}

const IdempotencyHeaders = Schema.Struct({
	"idempotency-key": Schema.optionalKey(
		ClientEventId.annotate({
			description: "Optional Idempotency-Key header for safe retries",
		}),
	),
})

export { RELEASE_VERSION }

const Health = HttpApiGroup.make("health").add(
	HttpApiEndpoint.get("health", "/health", {
		success: Schema.Struct({
			status: Schema.Literal("ok"),
			version: Schema.String.annotate({
				description: "The release this server runs, such as 0.0.8.",
			}).pipe(Schema.withDecodingDefaultKey(Effect.succeed("unknown"))),
			browser: Schema.Literals(["enabled", "disabled", "unknown"])
				.annotate({
					description:
						"Whether sessions on this deployment get a browser: enabled when it was deployed with CHECKFU_BROWSER_ENABLED=true. unknown from a server too old to say.",
				})
				.pipe(Schema.withDecodingDefaultKey(Effect.succeed("unknown" as const))),
		}),
	})
		.annotate(OpenApi.Summary, "Health check")
		.annotate(OpenApi.Override, { "x-forge-skip": true }),
)

const CallerKeys = HttpApiGroup.make("caller_keys").add(
	HttpApiEndpoint.get("jwks", "/.well-known/jwks.json", {
		success: Schema.Struct({
			keys: Schema.Array(
				Schema.Struct({
					kty: Schema.Literal("OKP"),
					crv: Schema.Literal("Ed25519"),
					x: Schema.String,
					kid: Schema.String,
					alg: Schema.Literal("EdDSA"),
					use: Schema.Literal("sig"),
				}),
			),
		}),
	})
		.annotate(OpenApi.Summary, "Caller token keys")
		.annotate(
			OpenApi.Description,
			"Public keys that verify the X-Checkfu-Caller token sent with tool calls that ask for one.",
		)
		.annotate(OpenApi.Override, { "x-forge-skip": true }),
)

const ToolCallbacks = HttpApiGroup.make("tool_callbacks").add(
	HttpApiEndpoint.post("answer", "/v1/sessions/:session_id/tool_callbacks/:custom_tool_use_id", {
		params: {
			...sessionParams,
			custom_tool_use_id: ToolUseEventId.annotate({
				description: "The agent.custom_tool_use event this result answers",
			}),
		},
		headers: Schema.Struct({
			authorization: Schema.String.annotate({
				description: "Bearer and the callback_token sent with the call.",
			}),
		}),
		payload: Schema.Struct({
			content: Schema.Array(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }))
				.check(Schema.isMinLength(1), Schema.isMaxLength(64))
				.annotate({
					description: `The result the model reads: text blocks of at most ${MAX_CUSTOM_TOOL_RESULT_LENGTH} characters in all.`,
				}),
			is_error: Schema.optionalKey(Schema.Boolean),
		}),
		success: Schema.Struct({ type: Schema.Literal("tool_callback_accepted") }),
		error: [...BodyErrors, ERRORS[401]],
	})
		.annotate(OpenApi.Summary, "Answer a custom tool call later")
		.annotate(
			OpenApi.Description,
			"A custom tool's url that answered 202 posts the call's result here once, with the callback_token it was sent. It is refused after the call was answered, after the agent's requires_action_timeout_seconds, or once the session moved on.",
		)
		.annotate(OpenApi.Override, { "x-forge-skip": true }),
)

const Capabilities = Schema.Struct({
	type: Schema.Literal("capabilities"),
	revision: Schema.NullOr(Schema.String).annotate({
		description: "The commit the deployment was built from, or null when it was not recorded.",
	}),
	capabilities: Schema.Array(Schema.String).annotate({
		description:
			"The name of each thing this deployment can do. A deployment that has a feature switched off leaves its name out. Names are never removed or renamed; ignore the ones you do not know.",
	}),
	limits: Schema.Record(Schema.String, NonNegativeInt).annotate({
		description:
			"The limits a client must keep to, by name: events_per_request, file_bytes (one upload request; an upload in parts takes a larger file), message_images, message_text_length, queued_messages, scheduled_messages and tool_calls_per_turn (for an agent that sets no limit of its own).",
	}),
}).annotate({ identifier: "Capabilities" })

const Auth = HttpApiGroup.make("auth")
	.add(
		HttpApiEndpoint.get("verify", "/v1/auth/verify", {
			success: Schema.Struct({
				type: Schema.Literal("authentication_verified"),
				permissions: Schema.optionalKey(
					Schema.Struct({
						workspace_default_models_write: Schema.Boolean.annotate({
							description: "Whether this credential can change the workspace's default models.",
						}),
					}),
				),
				workspace_id: Schema.optionalKey(
					WorkspaceId.annotate({
						description: "Effective workspace selected by this credential and request.",
					}),
				),
				role: Schema.optionalKey(
					MemberRole.annotate({
						description:
							"The role the workspace member behind this credential has now. Left out for the root key and for a key that belongs to no member. Scopes set on a key can allow less than the role does.",
					}),
				),
			}),
		})
			.annotate(OpenApi.Summary, "Verify a credential")
			.annotate(
				OpenApi.Description,
				"Succeeds when the request's API key is accepted, and names the role of the member it belongs to.",
			)
			.annotate(OpenApi.Override, { "x-forge-skip": true }),
	)
	.add(
		HttpApiEndpoint.get("capabilities", "/v1/capabilities", { success: Capabilities })
			.annotate(OpenApi.Summary, "Retrieve capabilities")
			.annotate(
				OpenApi.Description,
				"What this deployment can do, and the limits a client must keep to. Ask for a name here before using a feature an older or differently configured deployment may not have.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "capabilities",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "auth", endpoint: "capabilities" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": { groupDescription: "Show what this deployment can do" },
			}),
	)
	.annotate(OpenApi.Description, "Check a credential")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const ModelResource = Schema.Struct({
	type: Schema.Literal("model"),
	id: Schema.String,
	provider: Schema.optionalKey(
		Schema.String.annotate({ description: "The provider that serves the model." }),
	),
	display_name: Schema.optionalKey(
		Schema.NullOr(Schema.String).annotate({
			description:
				"The name the provider's catalog gives the model, such as Claude Opus 5.5, or null when it names none.",
		}),
	),
	usable: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Whether the workspace can run the model now, with a provider key the deployment is configured with or a provider credential saved in the workspace.",
		}),
	),
	unusable_reason: Schema.optionalKey(
		Schema.NullOr(Schema.Literals(["provider_not_configured", "model_retired"])).annotate({
			description:
				"Why the model is not usable, or null when it is. provider_not_configured: neither the deployment nor the workspace holds a key for the model's provider. model_retired: the provider no longer serves the model; replaced_by names the model to use instead.",
		}),
	),
	replaced_by: Schema.optionalKey(
		Schema.String.annotate({
			description:
				"The model to use instead, for a retired model and one whose provider named the day it retires.",
		}),
	),
	retires_on: Schema.optionalKey(
		Schema.String.annotate({
			format: "date",
			description:
				"The day the model's provider stops serving it, as YYYY-MM-DD. Checkfu refuses the model once that day has ended in every time zone. Absent when the provider published no fixed day.",
		}),
	),
	context_window: Schema.optionalKey(
		Schema.NullOr(PositiveInt).annotate({
			description: "Tokens the model reads in one request, or null when it is not known.",
		}),
	),
	max_output_tokens: Schema.optionalKey(
		Schema.NullOr(PositiveInt).annotate({
			description: "Tokens the model writes in one reply, or null when it is not known.",
		}),
	),
	efforts: Schema.optionalKey(
		Schema.Array(AgentEffort).annotate({
			description:
				"The effort levels the model tells apart. Another level uses the nearest of these. Empty for a model that does not reason.",
		}),
	),
	pricing: Schema.optionalKey(
		ModelPricingSnapshot.annotate({
			description:
				"Token rates a request to the model is priced at, or the reason no rate is known.",
		}),
	),
})

const MAX_MODEL_SEARCH_LENGTH = 256

const ModelListPage = Schema.String.check(
	// A JSON-escaped model ID may use six bytes per code unit, then base64 expands it.
	Schema.isMaxLength(Math.ceil(((6 * MAX_MODEL_SEARCH_LENGTH + 100) * 4) / 3)),
	Schema.isPattern(/^[A-Za-z0-9_-]+$/u, { expected: "a page token from next_page" }),
).annotate({
	description:
		"Page token returned by a previous list request with the same model search and available providers.",
})

const Models = HttpApiGroup.make("models")
	.add(
		HttpApiEndpoint.get("list", "/v1/models", {
			query: {
				page: Schema.optionalKey(ModelListPage),
				limit: Schema.optionalKey(ListLimitFromString),
				search: Schema.optionalKey(
					Schema.String.check(Schema.isMaxLength(MAX_MODEL_SEARCH_LENGTH)).annotate({
						description:
							"Case-insensitive text matched in the model ID, with or without its provider.",
					}),
				),
				include_unusable: Schema.optionalKey(
					booleanQuery(
						"Also list suggested models the workspace cannot run yet, each with usable false and the reason: true or false (default false)",
					),
				),
			},
			success: listResponse(ModelResource),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List suggested models")
			.annotate(
				OpenApi.Description,
				"List the models you can use: those this deployment can run with its configured provider keys and saved provider credentials, each with its provider, display name, context window, output limit and token rates: every model of the OpenAI and Anthropic catalogs whose provider the workspace holds a key for, and the models of custom providers. Filter by ID and follow the next page token for more results. Set include_unusable to also list the suggested models whose provider has no key yet.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "models",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "models", endpoint: "list" },
				"x-checkfu-mcp": { name: "models_listModels" },
				"x-checkfu-cli": {
					groupDescription: "List the models agents can use",
					intQueryParams: { limit: { min: 1, max: 100 } },
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/models/:model_id", {
			params: { model_id: NonEmptyString.annotate({ description: "Model ID" }) },
			success: ModelResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a model")
			.annotate(
				OpenApi.Description,
				"Retrieve a suggested model by ID, with whether the workspace can run it and why not. Returns 404 when the ID is not listed.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "models",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "models", endpoint: "get" },
				"x-checkfu-mcp": { name: "models_getModel" },
			}),
	)
	.annotate(OpenApi.Description, "Discover models for agent authoring")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const CatalogKind = Schema.Literals(["api", "mcp", "provider", "channel"])
const CatalogTier = Schema.Literals(["curated", "indexed"])

const catalogSummary = {
	id: Schema.String,
	type: Schema.Literal("catalog_entry"),
	name: Schema.String,
	domain: Schema.NullOr(Schema.String),
	kinds: Schema.Array(CatalogKind).annotate({
		description: "The ways the service can be connected",
	}),
	tier: CatalogTier.annotate({
		description:
			"curated entries carry connection details; indexed entries are public MCP servers found in a registry",
	}),
	categories: Schema.Array(Schema.String),
}

const CatalogSummary = Schema.Struct(catalogSummary).annotate({ identifier: "CatalogSummary" })

const CatalogSetting = Schema.Struct({
	id: Schema.String,
	label: Schema.String,
	help: Schema.optionalKey(Schema.String),
	placeholder: Schema.optionalKey(Schema.String),
	default: Schema.optionalKey(Schema.String),
	choices: Schema.optionalKey(
		Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String })),
	),
}).annotate({ identifier: "CatalogSetting" })

const CatalogEntry = Schema.Struct({
	...catalogSummary,
	api: Schema.optionalKey(
		Schema.Struct({
			settings: Schema.Array(CatalogSetting),
			credentials: Schema.Array(
				Schema.Struct({
					id: Schema.String,
					label: Schema.String,
					checkable: Schema.Boolean.annotate({
						description:
							"Whether POST /v1/vaults/{vault_id}/catalog_credentials can check and store this credential",
					}),
				}),
			).annotate({ description: "Credentials that are one secret token" }),
		}),
	),
	mcp: Schema.optionalKey(
		Schema.Struct({
			url: Schema.String.annotate({
				description: "MCP server URL. A curated URL can hold {setting} placeholders.",
			}),
			settings: Schema.optionalKey(Schema.Array(CatalogSetting)),
			authentication: Schema.optionalKey(
				Schema.Array(
					Schema.Struct({
						kind: Schema.Literals(["oauth", "header", "basic", "manual"]),
						label: Schema.String,
						permissions: Schema.optionalKey(Schema.String),
						client_setup: Schema.optionalKey(Schema.Array(Schema.String)),
						header: Schema.optionalKey(Schema.String),
						format: Schema.optionalKey(Schema.Literals(["raw", "bearer"])),
					}),
				),
			),
			registration: Schema.optionalKey(
				Schema.Literals(["client_id_document", "dynamic", "preregistered", "key", "none"]),
			),
			checked: Schema.optionalKey(
				Schema.String.annotate({ description: "Date the indexed server last answered" }),
			),
			status: Schema.optionalKey(Schema.Literals(["active", "stale", "gone"])),
		}),
	),
	provider: Schema.optionalKey(
		Schema.Struct({
			formats: Schema.Array(Schema.String).annotate({
				description: "Inference formats the provider speaks",
			}),
			settings: Schema.Array(CatalogSetting),
		}),
	),
	channel: Schema.optionalKey(
		Schema.Struct({
			inputs: Schema.Array(
				Schema.Literals([
					"space",
					"settings",
					"application_id",
					"identity_id",
					"recipient",
					"signing_secret",
					"verification_token",
				]),
			).annotate({
				description:
					"Fields POST /v1/inbound_channels needs for this channel beside its type, agent, environment and credential. The rest are read from the vendor or made.",
			}),
			credential: Schema.String.annotate({
				description: "The catalog credential the bot's token is stored as",
			}),
			registration: Schema.Literals(["automatic", "manual"]).annotate({
				description:
					"automatic when Checkfu points the vendor at the channel's receiver URL at create",
			}),
			manifest: Schema.Boolean.annotate({
				description: "Whether a created channel's setup carries an app manifest",
			}),
			create_without_credential: Schema.Boolean.annotate({
				description:
					"Whether POST /v1/inbound_channels takes only type, agent_id and environment_id, creating a pending channel whose manifest makes the vendor's app, and update finishes it with the credential and signing secret",
			}),
			actions: Schema.Boolean.annotate({ description: "Whether the channel can post buttons" }),
			typing: Schema.Boolean.annotate({
				description: "Whether the channel can show that the agent is typing",
			}),
			pairing_codes: Schema.Boolean.annotate({
				description:
					"Whether a person can link their account by sending the bot a code from POST /v1/inbound_channels/{channel_id}/pairing_codes",
			}),
			steps: Schema.Array(Schema.String).annotate({
				description: "The vendor's setup steps, with {events_url} for the channel's receiver URL",
			}),
		}),
	),
}).annotate({ identifier: "CatalogEntry" })

const MAX_CATALOG_QUERY_LENGTH = 100

const CatalogListPage = Schema.String.check(
	Schema.isMaxLength(512),
	Schema.isPattern(/^[A-Za-z0-9_-]+$/u, { expected: "a page token from next_page" }),
).annotate({
	description:
		"Page token returned by a previous list request with the same query, kind, and tier.",
})

const CatalogDocumentSettings = Schema.String.check(Schema.isMaxLength(4096)).annotate({
	description:
		'Values for the entry\'s API settings by setting ID, as one JSON object, such as {"subdomain":"acme"}',
})

const catalogToolset = {
	type: Schema.Literal("openapi_toolset"),
	name: Schema.String.annotate({ description: "The catalog entry ID" }),
}

const CatalogOpenApiToolset = Schema.Union([
	Schema.Struct({
		...catalogToolset,
		document: Schema.JsonObject.annotate({
			description: "An OpenAPI 3.1 document holding the selected actions and where they are served",
		}),
	}),
	Schema.Struct({
		...catalogToolset,
		document_url: Schema.String.annotate({
			description: "The service's own OpenAPI document",
		}),
		base_url: Schema.optionalKey(Schema.String),
		include: Schema.optionalKey(OpenApiSelection),
	}),
]).annotate({ identifier: "CatalogOpenApiToolset" })

const CatalogEntries = HttpApiGroup.make("catalog_entries")
	.add(
		HttpApiEndpoint.get("list", "/v1/catalog_entries", {
			query: {
				query: Schema.optionalKey(
					Schema.String.check(Schema.isMaxLength(MAX_CATALOG_QUERY_LENGTH)).annotate({
						description: "Case-insensitive text matched in the ID, name, and domain",
					}),
				),
				kind: Schema.optionalKey(
					CatalogKind.annotate({
						description: "Only entries of this kind: api, mcp, provider or channel.",
					}),
				),
				tier: Schema.optionalKey(
					CatalogTier.annotate({
						description: "Only curated entries, or only MCP servers indexed from a registry.",
					}),
				),
				page: Schema.optionalKey(CatalogListPage),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: listResponse(CatalogSummary),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List catalog entries")
			.annotate(
				OpenApi.Description,
				"List the services this deployment knows how to connect: curated entries first, then indexed MCP servers, each by name. Filter by text, kind, or tier and follow the next page token for more results.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "catalogEntries",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "catalog_entries", endpoint: "list" },
				"x-checkfu-mcp": { name: "catalogEntries_listCatalogEntries" },
				"x-checkfu-cli": {
					groupDescription: "Browse the catalog of connectable apps and servers",
					intQueryParams: { limit: { min: 1, max: 100 } },
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/catalog_entries/:catalog_entry_id", {
			params: {
				catalog_entry_id: NonEmptyString.check(Schema.isMaxLength(256)).annotate({
					description: "Catalog entry ID. Percent-encode the slash in an indexed ID.",
				}),
			},
			success: CatalogEntry,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a catalog entry")
			.annotate(
				OpenApi.Description,
				"Retrieve one catalog entry with what a connection form needs: its settings, the credentials it accepts, and its MCP server.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "catalogEntries",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "catalog_entries", endpoint: "get" },
				"x-checkfu-mcp": { name: "catalogEntries_getCatalogEntry" },
			}),
	)
	.add(
		HttpApiEndpoint.get(
			"getOpenApiDocument",
			"/v1/catalog_entries/:catalog_entry_id/openapi_document",
			{
				params: {
					catalog_entry_id: NonEmptyString.check(Schema.isMaxLength(256)).annotate({
						description: "ID of a curated catalog entry with an API",
					}),
				},
				query: {
					action: Schema.optionalKey(
						NonEmptyString.check(Schema.isMaxLength(128)).annotate({
							description:
								"One of the entry's named actions. Without it the document holds the entry's read actions, or the response points at the service's own OpenAPI document.",
						}),
					),
					settings: Schema.optionalKey(CatalogDocumentSettings),
				},
				success: CatalogOpenApiToolset,
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Retrieve a catalog entry's OpenAPI tools")
			.annotate(
				OpenApi.Description,
				"Retrieve a catalog entry's API as an openapi_toolset tool definition, ready to place in an agent's tools. Add default_config or configs to set permission policies, and bind a vault credential to its name when a session starts.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "catalogEntries.openapiDocument",
				"x-forge-method-name": "retrieve",
				"x-checkfu-cli": { groupDescription: "Retrieve a catalog entry's OpenAPI document" },
				"x-checkfu-endpoint": { group: "catalog_entries", endpoint: "getOpenApiDocument" },
				"x-checkfu-mcp": { name: "catalogEntries_getOpenApiDocument" },
			}),
	)
	.annotate(OpenApi.Description, "Discover services and how to connect them")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const ProviderCredentialParams = Schema.Struct({
	credential_id: ProviderCredentialId.annotate({ description: "Provider credential ID" }),
})

/** Request body schema describing a provider of the workspace's own: its address, format and key placement. */
export const ProviderCredentialDefinition = Schema.Struct({
	name: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(120),
		hasNoControlCharacters,
	).annotate({
		description: "Provider name",
	}),
	base_url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)).annotate({
		description:
			"Public HTTPS address the inference format's request path is appended to. The key is sent nowhere else.",
	}),
	format: ProviderWireFormat.annotate({ description: "Inference format the provider speaks" }),
	auth: Schema.optionalKey(
		Schema.Union([
			Schema.Struct({ type: Schema.Literal("bearer") }).annotate({
				description: "The key as a bearer token in the Authorization header",
			}),
			Schema.Struct({
				type: Schema.Literal("header"),
				name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
					description: "Header that carries the key",
				}),
			}).annotate({ description: "The bare key in the named header" }),
		]).annotate({ description: "How the key is sent. Defaults to bearer." }),
	),
})
/** Decoded request body type describing a provider of the workspace's own. */
export type ProviderCredentialDefinition = typeof ProviderCredentialDefinition.Type

/** Request body schema for storing a new model provider API key credential. */
export const CreateProviderCredentialBody = Schema.Struct({
	provider: ProviderCredentialProvider.annotate({
		description:
			"Model provider the key is for: a provider Checkfu defines, an active provider in the provider index, or with definition an ID of the workspace's own.",
	}),
	display_name: CredentialDisplayName.check(hasNoControlCharacters).annotate({
		description: "Human-readable credential name",
	}),
	key: CredentialSecret.annotate({ description: "Provider API key. Never returned." }),
	definition: Schema.optionalKey(
		ProviderCredentialDefinition.annotate({
			description:
				"Describes a provider of the workspace's own. The provider ID must not be one Checkfu already knows.",
		}),
	),
	metadata: Schema.optionalKey(
		ResourceMetadataInput.annotate({ description: "Key-value metadata for the credential." }),
	),
})
/** Decoded request body type for creating a model provider credential. */
export type CreateProviderCredentialBody = typeof CreateProviderCredentialBody.Type

/** Request body schema for renaming, patching metadata on, or rotating a provider credential. */
export const UpdateProviderCredentialBody = Schema.Struct({
	display_name: Schema.optionalKey(
		CredentialDisplayName.check(hasNoControlCharacters).annotate({
			description: "Updated credential name",
		}),
	),
	key: Schema.optionalKey(
		CredentialSecret.annotate({ description: "Replacement provider API key. Never returned." }),
	),
	metadata: Schema.optionalKey(
		Schema.NullOr(ResourceMetadataPatch).annotate({
			description: "Patch metadata. Null values remove keys. A null map clears metadata.",
		}),
	),
})
/** Decoded request body type for updating a model provider credential. */
export type UpdateProviderCredentialBody = typeof UpdateProviderCredentialBody.Type

/** Paginated response schema for listing model provider credentials. */
export const ListProviderCredentialsResponse = listResponse(ProviderCredential)
/** Decoded paginated response type for listing model provider credentials. */
export type ListProviderCredentialsResponse = typeof ListProviderCredentialsResponse.Type

const ProviderCredentials = HttpApiGroup.make("provider_credentials")
	.add(
		HttpApiEndpoint.post("create", "/v1/provider_credentials", {
			headers: IdempotencyHeaders,
			payload: CreateProviderCredentialBody,
			success: ProviderCredential.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a provider credential")
			.annotate(
				OpenApi.Description,
				"Store a model provider API key that agents can select. The key is never returned. An indexed or described provider's address is saved with the key, and the key is sent nowhere else.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "providerCredentials",
				"x-forge-method-name": "create",
				"x-checkfu-cli": { groupDescription: "Store and rotate model provider keys" },
				"x-checkfu-endpoint": { group: "provider_credentials", endpoint: "create" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/provider_credentials", {
			query: {
				page: Schema.optionalKey(ResourceListCursor),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: ListProviderCredentialsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List provider credentials")
			.annotate(
				OpenApi.Description,
				"List model provider credentials, newest first. Deleted credentials are left out.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "providerCredentials",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "provider_credentials", endpoint: "list" },
				"x-checkfu-mcp": { name: "providerCredentials_listProviderCredentials" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/provider_credentials/:credential_id", {
			params: ProviderCredentialParams,
			success: ProviderCredential,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a provider credential")
			.annotate(
				OpenApi.Description,
				"Retrieve a provider credential by ID. Its key is never returned.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "providerCredentials",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "provider_credentials", endpoint: "get" },
				"x-checkfu-mcp": { name: "providerCredentials_getProviderCredential" },
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/provider_credentials/:credential_id", {
			params: ProviderCredentialParams,
			payload: UpdateProviderCredentialBody,
			success: ProviderCredential,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update a provider credential")
			.annotate(
				OpenApi.Description,
				"Rename a provider credential, patch its metadata, or replace its key",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "providerCredentials",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "provider_credentials", endpoint: "update" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/provider_credentials/:credential_id", {
			params: ProviderCredentialParams,
			success: ProviderCredentialDeleted,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete a provider credential")
			.annotate(
				OpenApi.Description,
				"Delete a provider credential and erase its key. Every Agent version that selects it loses access before its next provider request. The ID is never reused. Sending the delete again is safe.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "providerCredentials",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "provider_credentials", endpoint: "delete" },
				"x-checkfu-mcp": { name: "providerCredentials_deleteProviderCredential" },
			}),
	)
	.annotate(OpenApi.Description, "Manage model provider API keys that agents can select")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const NumericId = Schema.String.check(
	Schema.isPattern(/^[0-9]{1,20}$/u, { expected: "a numeric ID" }),
)
const OAuthClientParams = Schema.Struct({
	oauth_client_id: OAuthClientId.annotate({ description: "OAuth client ID" }),
})

const OAuthClientIdInput = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isMaxLength(1024),
	Schema.isPattern(/^[!-~]+$/u, { expected: "printable characters without spaces" }),
)

/** Request body schema for registering the app's own OAuth client for a catalog service. */
export const CreateOAuthClientBody = Schema.Struct({
	service: OAuthClientService.annotate({
		description: "Catalog entry ID of a service whose API accepts OAuth, such as github",
	}),
	client_id: OAuthClientIdInput.annotate({ description: "The client ID the service issued" }),
	client_secret: Schema.optionalKey(
		Schema.NullOr(CredentialSecret).annotate({
			description:
				"The client secret the service issued. Required unless the service takes public clients. Never returned.",
			"x-forge-sensitive": true,
		}),
	),
	settings: Schema.optionalKey(OAuthClientSettings),
	scopes: Schema.optionalKey(
		Schema.NullOr(OAuthClientScopes).annotate({
			description: "Scopes to request. Null requests the service's default scopes.",
		}),
	),
	display_name: Schema.optionalKey(
		Schema.NullOr(CredentialDisplayName.check(hasNoControlCharacters)).annotate({
			description: "Human-readable name",
		}),
	),
	metadata: Schema.optionalKey(
		ResourceMetadataInput.annotate({ description: "Key-value metadata for the client." }),
	),
})
/** Decoded request body type for registering an OAuth client. */
export type CreateOAuthClientBody = typeof CreateOAuthClientBody.Type

/** Request body schema for changing or rotating an OAuth client. */
export const UpdateOAuthClientBody = Schema.Struct({
	client_id: Schema.optionalKey(
		OAuthClientIdInput.annotate({ description: "Replacement client ID" }),
	),
	client_secret: Schema.optionalKey(
		Schema.NullOr(CredentialSecret).annotate({
			description: "Replacement client secret. Never returned.",
			"x-forge-sensitive": true,
		}),
	),
	settings: Schema.optionalKey(OAuthClientSettings),
	scopes: Schema.optionalKey(
		Schema.NullOr(OAuthClientScopes).annotate({
			description: "Scopes to request. Null requests the service's default scopes.",
		}),
	),
	display_name: Schema.optionalKey(
		Schema.NullOr(CredentialDisplayName.check(hasNoControlCharacters)).annotate({
			description: "Updated name",
		}),
	),
	metadata: Schema.optionalKey(
		Schema.NullOr(ResourceMetadataPatch).annotate({
			description: "Patch metadata. Null values remove keys. A null map clears metadata.",
		}),
	),
})
/** Decoded request body type for updating an OAuth client. */
export type UpdateOAuthClientBody = typeof UpdateOAuthClientBody.Type

/** Paginated response schema for listing OAuth clients. */
export const ListOAuthClientsResponse = listResponse(OAuthClient)
/** Decoded paginated response type for listing OAuth clients. */
export type ListOAuthClientsResponse = typeof ListOAuthClientsResponse.Type

const OAuthClients = HttpApiGroup.make("oauth_clients")
	.add(
		HttpApiEndpoint.post("create", "/v1/oauth_clients", {
			headers: IdempotencyHeaders,
			payload: CreateOAuthClientBody,
			success: OAuthClient.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create an OAuth client")
			.annotate(
				OpenApi.Description,
				"Register your app's own OAuth client for a catalog service. Connect pages then offer end users sign-in with the service, and save the tokens in their vault. A workspace holds one OAuth client per service; a second is refused with 409. The client secret is never returned.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "oauthClients",
				"x-forge-method-name": "create",
				"x-checkfu-cli": { groupDescription: "Register the OAuth clients used to connect apps" },
				"x-checkfu-endpoint": { group: "oauth_clients", endpoint: "create" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/oauth_clients", {
			query: {
				service: Schema.optionalKey(
					OAuthClientService.annotate({ description: "Only the client for this service" }),
				),
				page: Schema.optionalKey(ResourceListCursor),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: ListOAuthClientsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List OAuth clients")
			.annotate(
				OpenApi.Description,
				"List OAuth clients, newest first. Deleted clients are left out.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "oauthClients",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "oauth_clients", endpoint: "list" },
				"x-checkfu-mcp": { name: "oauthClients_listOAuthClients" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/oauth_clients/:oauth_client_id", {
			params: OAuthClientParams,
			success: OAuthClient,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve an OAuth client")
			.annotate(
				OpenApi.Description,
				"Retrieve an OAuth client by ID. Its client secret is never returned.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "oauthClients",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "oauth_clients", endpoint: "get" },
				"x-checkfu-mcp": { name: "oauthClients_getOAuthClient" },
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/oauth_clients/:oauth_client_id", {
			params: OAuthClientParams,
			payload: UpdateOAuthClientBody,
			success: OAuthClient,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update an OAuth client")
			.annotate(
				OpenApi.Description,
				"Change an OAuth client's ID, settings, scopes, name or metadata, or rotate its client secret. The service cannot change. New sign-ins use the change; credentials already saved keep refreshing with the client they were signed in with.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "oauthClients",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "oauth_clients", endpoint: "update" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/oauth_clients/:oauth_client_id", {
			params: OAuthClientParams,
			success: OAuthClientDeleted,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete an OAuth client")
			.annotate(
				OpenApi.Description,
				"Delete an OAuth client and erase its client secret. Connect pages stop offering sign-in with its service. The ID is never reused. Sending the delete again is safe.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "oauthClients",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "oauth_clients", endpoint: "delete" },
				"x-checkfu-mcp": { name: "oauthClients_deleteOAuthClient" },
			}),
	)
	.annotate(
		OpenApi.Description,
		"Register your app's own OAuth clients so end users can sign in to catalog services on connect pages",
	)
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const InboundBindingParams = Schema.Struct({ binding_id: InboundBindingId })
const InboundAccountId = Schema.String.check(
	Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu, {
		expected: "a UUID",
	}),
)
const NotionVerificationToken = secretText([
	{
		accepts: (value) => /^[A-Za-z0-9_-]{20,512}$/u.test(value),
		message: "A Notion verification token has 20 to 512 letters, digits, underscores or hyphens.",
		jsonSchema: { pattern: "^[A-Za-z0-9_-]{20,512}$" },
	},
])
const InboundSigningSecret = secretText([
	{
		accepts: (value) => /^[!-~]{16,512}$/u.test(value),
		message:
			"A signing secret has 16 to 512 visible ASCII characters, with no spaces or line breaks.",
		jsonSchema: { pattern: "^[!-~]{16,512}$" },
	},
])
const InboundChannelVerificationToken = secretText([
	{
		accepts: (value) => /^[!-~]{16,512}$/u.test(value),
		message: "A verification token has 16 to 512 visible ASCII characters.",
		jsonSchema: { pattern: "^[!-~]{16,512}$" },
	},
])

/** Schema for an inbound channel identifier (`inc_` followed by 24 lowercase hex characters). */
export const InboundChannelId = Schema.String.check(
	Schema.isPattern(/^inc_[0-9a-f]{24}$/u, { expected: "an inbound channel ID (inc_...)" }),
)
const channelCoordinate = Schema.String.check(
	Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u, {
		expected: "an ID of letters, digits, ., _ or -",
	}),
)
const channelResource = Schema.String.check(
	Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*(?:={1,2})?$/u, {
		expected: "an ID of letters, digits, ., _ or -",
	}),
	Schema.isMaxLength(256),
)
const channelPhone = Schema.String.check(
	Schema.isPattern(/^\+[1-9][0-9]{1,14}$/u, { expected: "a phone number such as +15551234567" }),
)
const channelSender = Schema.String.check(
	Schema.isPattern(/^[!-~]{1,256}$/u, { expected: "1 to 256 printable characters without spaces" }),
)
/** The most vaults one inbound channel creates for its senders. */
export const MAX_CHANNEL_SENDER_VAULTS = 10_000
const inboundChannelTarget = {
	type: Schema.String.check(
		Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u, { expected: "a channel ID such as slack" }),
		Schema.isMaxLength(96),
	).annotate({ description: "A channel identifier listed in the integration catalog." }),
	agent_id: AgentId.annotate({ description: "Agent that answers the channel's conversations." }),
	environment_id: EnvironmentId.annotate({
		description: "Environment each conversation's session runs in.",
	}),
	application_id: Schema.optionalKey(
		channelCoordinate.annotate({
			description: "The application that, with team_id, names the installation the channel covers.",
		}),
	),
	team_id: Schema.optionalKey(
		channelCoordinate.annotate({
			description: "The team that, with application_id, names the installation the channel covers.",
		}),
	),
	identity_id: Schema.optionalKey(channelResource).annotate({
		description:
			"The installation the credential answers for, such as the bot, page, number or account ID the vendor's deliveries name, or the organization that owns a shared thread.",
	}),
	space: Schema.optionalKey(channelResource).annotate({
		description:
			"Given only when no other field names what the binding covers. For a channel proven by the vendor's signed token, the organization whose conversations it admits, such as a tenant ID. For Discord, the application ID. For a channel that follows one shared thread, that thread. Every other channel covers its whole installation, named by identity_id or by application_id and team_id, and gives each person who writes to it a conversation of their own.",
	}),
	senders: Schema.optionalKey(
		Schema.Union([
			Schema.Struct({ type: Schema.Literal("any") }),
			Schema.Struct({
				type: Schema.Literal("listed"),
				ids: Schema.Array(channelSender)
					.check(Schema.isMinLength(1), Schema.isMaxLength(256))
					.annotate({
						description:
							"The vendor's IDs for the people admitted, as its deliveries name them: a user ID, or a phone number for a text message channel.",
					}),
			}),
			Schema.Struct({ type: Schema.Literal("linked") }),
		]).annotate({
			description:
				"Who may start a conversation. any, the default, admits everyone who can reach the installation, and each of them spends the workspace's budget. listed admits only the named senders and ignores the rest. linked admits only senders that have an identity on the channel and ignores the rest.",
		}),
	),
	sender_vaults: Schema.optionalKey(
		Schema.Struct({ type: Schema.Literal("create") }).annotate({
			description: `Gives each sender a vault of their own. create makes a vault and an identity linking the sender to it the first time an admitted sender without an identity writes in a direct conversation. The vault's metadata names the channel and the sender as channel_id and channel_sender. One channel creates at most ${MAX_CHANNEL_SENDER_VAULTS} vaults; senders past that run with the channel's vault_ids. Not accepted with senders.linked.`,
		}),
	),
	connection_requests: Schema.optionalKey(
		Schema.Struct({ type: Schema.Literal("reply") }).annotate({
			description:
				"Lets the agent hand a sender a link to connect an account. reply gives sessions of direct conversations whose sender is linked to exactly one vault the request_connection tool: it returns a connect link for that vault and one catalog service, valid for 15 minutes, for the agent to put in its reply. A credential the sender saves there is used from their next message. Shared conversations never get the tool.",
		}),
	),
	recipient: Schema.optionalKey(channelPhone).annotate({
		description: "Receiving number for a catalog channel using a credentialed message lookup.",
	}),
	settings: Schema.optionalKey(
		Schema.Record(
			Schema.String.check(
				Schema.isPattern(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u, {
					expected: "a name: a letter, then letters, digits or _",
				}),
			),
			Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
		)
			.check(Schema.isMaxProperties(8))
			.annotate({
				description:
					"Values for the catalog channel's settings, such as the tenant its sign-in address names. Used by a channel proven by the vendor's signed token.",
			}),
	),
}
const ChannelAgentUpdates = Schema.Literals(["follow", "keep"])
const InboundCustomChannelOptions = Schema.Record(
	Schema.String.check(
		Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u, { expected: "a lowercase ID: a-z, 0-9 or _" }),
	),
	Schema.String.check(Schema.isMaxLength(2048)),
).check(Schema.isMaxProperties(32))
const InboundChannelCredential = Schema.Struct({ vault_id: VaultId, credential_id: CredentialId })
/** Request body schema for binding an agent to an inbound channel installation. */
export const CreateInboundChannel = Schema.Struct({
	...inboundChannelTarget,
	agent_updates: Schema.optionalKey(
		ChannelAgentUpdates.annotate({
			description:
				"What an open conversation runs once its agent has a newer version. follow, the default, moves the conversation's session to the agent's current version before its next message, as agent_version does when a session is updated. A turn that runs or waits for an answer finishes first, and a later message makes the move. keep leaves the session on the version it was opened with.",
		}),
	),
	credential: Schema.optionalKey(InboundChannelCredential).annotate({
		description:
			"The bot credential replies are sent with. Omitted only for a channel whose catalog entry offers channel.create_without_credential, with no signing secret or installation IDs: the channel is created pending, its setup carries an app manifest with receiver_url in it, and update finishes it with credential and signing_secret within 24 hours or it is deleted.",
	}),
	vault_ids: Schema.optionalKey(
		AutomationSessionInputs.fields.vault_ids.annotate({
			description: "Vaults whose credentials each conversation's session may use.",
		}),
	),
	mcp_server_credentials: Schema.optionalKey(
		AutomationSessionInputs.fields.mcp_server_credentials.annotate({
			description:
				"Explicit credentials for named servers in each conversation's session. An explicit binding wins over vault matching.",
		}),
	),
	resources: Schema.optionalKey(AutomationSessionInputs.fields.resources).annotate({
		description:
			"Memory stores, repositories, artifacts, skills and files to mount in each conversation's session, as an automation mounts them in each run's session.",
	}),
	signing_secret: Schema.optionalKey(InboundSigningSecret).annotate({
		description:
			"The secret that proves deliveries came from the vendor. For Discord, the application's public key in hex; omitted, it is read from the bot token. Omitted for Telegram, one is made and the webhook registered.",
	}),
	resource_subscription: Schema.optionalKey(
		Schema.Struct({
			tenant: channelCoordinate,
			inputs: Schema.Record(
				Schema.String.check(
					Schema.isPattern(/^[a-z][a-z0-9_]{0,63}$/u, {
						expected: "a lowercase ID: a-z, 0-9 or _",
					}),
				),
				Schema.String.check(
					Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9:@._-]{0,255}$/u, {
						expected: "an ID of letters, digits, :, @, ., _ or -",
					}),
				),
			).check(Schema.isMaxProperties(8)),
		}).annotate({
			description:
				"Subscribes to a resource at the vendor with the credential, for a catalog channel that supports it: the tenant and up to 8 inputs naming the resource. Not accepted with installation IDs, options or a verification token.",
		}),
	),
	reply_signing_secret: Schema.optionalKey(InboundSigningSecret).annotate({
		description: "A separate Standard Webhooks secret that signs replies for a custom channel.",
	}),
	options: Schema.optionalKey(InboundCustomChannelOptions).annotate({
		description: "The non-secret guided channel definition when type is custom.",
	}),
	verification_token: Schema.optionalKey(InboundChannelVerificationToken).annotate({
		description:
			"The separate setup token for a channel that verifies its callback with a query challenge.",
	}),
})
/** Decoded request body type for creating an inbound channel binding. */
export type CreateInboundChannel = typeof CreateInboundChannel.Type
/** Response schema for a bound inbound conversation channel. */
export const InboundChannel = Schema.Struct({
	has_session_inputs: Schema.optionalKey(Schema.Boolean).annotate({
		description:
			"On list and retrieve, whether conversations inherit mounted resources, shared Vaults or MCP credential bindings from this channel. Older servers omit this field.",
	}),
	credential: Schema.NullOr(InboundChannelCredential)
		.pipe(Schema.withDecodingDefaultKey(Effect.succeed(null)))
		.annotate({
			description:
				"The vault reference used for replies. Null while pending or when reading an older server.",
		}),
	id: InboundChannelId,
	...inboundChannelTarget,
	agent_updates: ChannelAgentUpdates.pipe(
		Schema.withDecodingDefaultKey(Effect.succeed("keep" as const)),
	).annotate({
		description:
			"follow: an open conversation moves to its agent's current version before its next message. keep: it stays on the version it was opened with, as it does on a channel created before this setting existed.",
	}),
	refused_agent_update: Schema.optionalKey(
		Schema.Struct({
			session_id: SessionId,
			agent_version: Schema.Int,
			message: Schema.String,
			refused_at: Schema.DateTimeUtc,
		}),
	).annotate({
		description:
			"The last time a conversation's session could not move to its agent's current version, and why. The session answers on the version it has. The move is tried again before a message that comes an hour later or more, or once the agent has a newer version.",
	}),
	bot_user_id: Schema.optionalKey(channelResource).annotate({
		description: "The bot the credential answers for. Absent while the channel is pending.",
	}),
	path: Schema.String,
	receiver_url: Schema.optionalKey(Schema.String),
	resource_state: Schema.optionalKey(Schema.Literals(["pending", "registered", "uncertain"])),
	registration: Schema.optionalKey(
		Schema.Struct({
			status: Schema.Literals(["registered", "manual", "failed", "pending"]),
			detail: Schema.optionalKey(Schema.String),
		}),
	).annotate({
		description:
			"Whether Checkfu pointed the vendor at receiver_url (registered, or failed with a detail) or the developer does (manual). pending: the channel was created without its credential; it answers only the vendor's URL check until update gives it credential and signing_secret, and is deleted when the time in detail passes first.",
	}),
	setup: Schema.optionalKey(
		Schema.Struct({
			steps: Schema.Array(Schema.String),
			values: Schema.Record(Schema.String, Schema.String),
			manifest: Schema.optionalKey(
				Schema.Struct({
					format: Schema.Literal("json"),
					body: Schema.String,
					create_url: Schema.optionalKey(Schema.String),
				}),
			),
		}),
	).annotate({
		description:
			"What is left to do in the vendor's settings: its steps with receiver_url filled in, the values to paste, and for a vendor that configures apps from one, an app manifest with receiver_url in it. Empty when nothing is left.",
	}),
})
/** Decoded API resource type for a bound inbound conversation channel. */
export type InboundChannel = typeof InboundChannel.Type
/** Paginated response schema for listing a workspace's bound inbound channels. */
export const ListInboundChannelsResponse = listResponse(InboundChannel)
/** Decoded paginated response type for listing a workspace's bound inbound channels. */
export type ListInboundChannelsResponse = typeof ListInboundChannelsResponse.Type
/** Request body schema for updating an inbound channel. Omitted fields keep their value. */
export const UpdateInboundChannel = Schema.Struct({
	agent_id: Schema.optionalKey(
		AgentId.annotate({
			description: "New agent. Each conversation's next message opens a session with it.",
		}),
	),
	environment_id: Schema.optionalKey(
		EnvironmentId.annotate({
			description: "New environment. Each conversation's next message opens a session in it.",
		}),
	),
	agent_updates: Schema.optionalKey(
		ChannelAgentUpdates.annotate({
			description:
				"follow moves each open conversation to its agent's current version before its next message. keep leaves every conversation on the version it has.",
		}),
	),
	senders: inboundChannelTarget.senders,
	sender_vaults: Schema.optionalKey(
		Schema.NullOr(Schema.Struct({ type: Schema.Literal("create") })).annotate({
			description:
				"Turns a vault for each sender on, as create describes it, or off with null. Turned on, a sender who already has an identity keeps it and its vaults; anyone else gets a vault, and a new session that holds it, with their next direct message. Turned off, the vaults and identities already made stay, and those senders count as linked when senders is linked: delete the identities you do not want before choosing it.",
		}),
	),
	connection_requests: Schema.optionalKey(
		Schema.NullOr(Schema.Struct({ type: Schema.Literal("reply") })).annotate({
			description:
				"Turns the request_connection tool on, as create describes it, or off with null. A session opened before it was turned on does not get the tool. Turned off, sessions that have the tool can no longer make links with it.",
		}),
	),
	credential: Schema.optionalKey(InboundChannelCredential).annotate({
		description:
			"Finishes a pending channel, with signing_secret: the bot credential, checked with the vendor as create checks it. Refused for a channel that is not pending.",
	}),
	signing_secret: Schema.optionalKey(InboundSigningSecret).annotate({
		description:
			"Finishes a pending channel, with credential: the secret its vendor signs deliveries with.",
	}),
	application_id: inboundChannelTarget.application_id.annotate({
		description:
			"Optional when finishing a pending channel. Omitted, the application of the first signed delivery whose team and bot match is bound and every later delivery must name it.",
	}),
	team_id: inboundChannelTarget.team_id.annotate({
		description:
			"Optional when finishing a pending channel. When given, the credential must answer for this team.",
	}),
})
/** Decoded request body type for updating an inbound channel. */
export type UpdateInboundChannel = typeof UpdateInboundChannel.Type
const InboundChannelParams = Schema.Struct({ channel_id: InboundChannelId })

/** Schema for a channel conversation identifier issued by Checkfu (`chc_` followed by 48 lowercase hex characters). */
export const ChannelConversationId = Schema.String.check(
	Schema.isPattern(/^chc_[0-9a-f]{48}$/u, { expected: "a channel conversation ID (chc_...)" }),
)
/** A conversation an inbound channel stored from a verified delivery. */
export const ChannelConversation = Schema.Struct({
	type: Schema.Literal("channel_conversation"),
	id: ChannelConversationId,
	channel_id: InboundChannelId,
	kind: Schema.Literals(["direct", "shared"]).annotate({
		description: "direct for a one-to-one conversation, shared for a group or channel.",
	}),
	session_id: SessionId.annotate({ description: "The session the conversation's messages go to." }),
	last_activity_at: Schema.DateTimeUtc.annotate({
		description: "When the channel last admitted a message from the conversation.",
	}),
	sender: Schema.optionalKey(
		channelSender.annotate({
			description:
				"The vendor's ID for whoever wrote the conversation's latest admitted message, as its verified delivery named them. In a direct conversation this is the one person in it.",
		}),
	),
	space: Schema.optionalKey(
		Schema.String.annotate({
			description: "The vendor's ID for the chat, room or channel the conversation is in.",
		}),
	),
})
/** Decoded type of a stored channel conversation. */
export type ChannelConversation = typeof ChannelConversation.Type
/** Schema for a channel event identifier issued by Checkfu (`che_` followed by 24 lowercase hex characters). */
export const ChannelEventId = Schema.String.check(
	Schema.isPattern(/^che_[0-9a-f]{24}$/u, { expected: "a channel event ID (che_...)" }),
)
/** One step of a delivery through an inbound channel. It never carries message content. */
export const ChannelEvent = Schema.Struct({
	type: Schema.Literal("channel_event"),
	id: ChannelEventId,
	channel_id: InboundChannelId,
	outcome: Schema.Literals(["received", "deduplicated", "ignored", "replied", "failed"]),
	paired: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"True when the message was a pairing code that linked its sender to vaults. The agent does not see it.",
		}),
	),
	reason: Schema.optionalKey(
		mayGrow(
			Schema.Literals([
				"sender_not_admitted",
				"not_covered",
				"queue_full",
				"reply_refused",
				"reply_throttled",
				"reply_unavailable",
				"reply_unconfirmed",
				"credential_unavailable",
				"message_expired",
				"message_too_long",
				"session_unavailable",
				"agent_archived",
				"workspace_paused",
				"turn_failed",
			]),
		).annotate({
			description: `Why a message was ignored or failed. \`message_too_long\` is a message over ${MAX_MESSAGE_TEXT_LENGTH} characters. \`turn_failed\` is a turn that failed, reached a limit or was stopped before it finished, by a restart or because its session was archived; its session is the event's \`session_id\`.`,
		}),
	),
	conversation_id: Schema.optionalKey(ChannelConversationId),
	sender: Schema.optionalKey(channelSender),
	session_id: Schema.optionalKey(SessionId),
	created_at: Schema.DateTimeUtc,
})
/** Decoded type of an inbound channel event. */
export type ChannelEvent = typeof ChannelEvent.Type
/** Paginated response schema for listing a channel's events. */
export const ListChannelEventsResponse = listResponse(ChannelEvent)
/** Decoded paginated response type for listing a channel's events. */
export type ListChannelEventsResponse = typeof ListChannelEventsResponse.Type
/** Request body schema for testing an inbound channel's agent without posting to the channel. */
export const TestInboundChannel = Schema.Struct({
	text: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH),
	).annotate({
		description: "Message the channel's agent answers, without posting to the channel.",
	}),
	timeout_ms: Schema.optionalKey(
		Schema.Int.check(
			Schema.isGreaterThanOrEqualTo(100),
			Schema.isLessThanOrEqualTo(120_000),
		).annotate({ description: "Maximum wait in milliseconds (default 30000)." }),
	),
})
/** Decoded request body type for testing an inbound channel's agent. */
export type TestInboundChannel = typeof TestInboundChannel.Type
/** Paginated response schema for listing a channel's stored conversations. */
export const ListChannelConversationsResponse = listResponse(ChannelConversation)
/** Decoded paginated response type for listing a channel's stored conversations. */
export type ListChannelConversationsResponse = typeof ListChannelConversationsResponse.Type
/** Request body schema for sending a message to a stored channel conversation. */
export const SendChannelMessage = Schema.Struct({
	text: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_MESSAGE_TEXT_LENGTH),
	).annotate({
		description:
			"The message. With its file links it must also fit the channel's own length limit; a longer one is refused, not cut.",
	}),
	files: Schema.optionalKey(
		Schema.Array(Schema.Struct({ file_id: FileId }))
			.check(Schema.isMaxLength(MAX_CHANNEL_MESSAGE_FILES))
			.annotate({
				description:
					"Files of the workspace to hand over. Each is added to the message as its name and a download link that anyone with it can use for 24 hours.",
			}),
	),
})
/** Decoded request body type for sending a message to a stored channel conversation. */
export type SendChannelMessage = typeof SendChannelMessage.Type
/** Response schema for a message sent to a stored channel conversation. */
export const ChannelMessage = Schema.Struct({
	type: Schema.Literal("channel_message"),
	id: Schema.String.check(Schema.isPattern(/^chm_[0-9a-f]{24}$/u)),
	conversation_id: ChannelConversationId,
	created_at: Schema.DateTimeUtc,
})
/** Decoded type of a message sent to a stored channel conversation. */
export type ChannelMessage = typeof ChannelMessage.Type
const ChannelConversationParams = Schema.Struct({
	channel_id: InboundChannelId,
	conversation_id: ChannelConversationId,
})

/** Schema for a channel identity identifier issued by Checkfu (`chi_` followed by 48 lowercase hex characters). */
export const ChannelIdentityId = Schema.String.check(
	Schema.isPattern(/^chi_[0-9a-f]{48}$/u, { expected: "a channel identity ID (chi_...)" }),
)
/** Request body schema for linking a channel sender to the vaults that hold their accounts. */
export const CreateChannelIdentity = Schema.Struct({
	sender: channelSender.annotate({
		description:
			"The vendor's ID for the person, as its deliveries name them: a user ID, or a phone number for a text message channel. The same value senders.listed.ids matches.",
	}),
	vault_ids: SessionVaultIds.check(Schema.isMinLength(1)).annotate({
		description:
			"The vaults the sender's direct conversations open their sessions with, in place of the channel's vault_ids. List a shared vault here too when the sender should also use it.",
	}),
})
/** Decoded request body type for linking a channel sender to vaults. */
export type CreateChannelIdentity = typeof CreateChannelIdentity.Type
/** Request body schema for making a code that links whoever types it to vaults. */
export const CreateChannelPairingCode = Schema.Struct({
	vault_ids: CreateChannelIdentity.fields.vault_ids,
	expires_in_seconds: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 3600 })).annotate({
			description: "How long the code can be typed: 60 to 3,600 seconds. 600 when left out.",
		}),
	),
})
/** Decoded request body type for making a channel pairing code. */
export type CreateChannelPairingCode = typeof CreateChannelPairingCode.Type
/** A code that links the channel sender who types it, answered once. */
export const ChannelPairingCode = Schema.Struct({
	type: Schema.Literal("channel_pairing_code"),
	channel_id: InboundChannelId,
	code: Schema.String.annotate({
		description:
			"What the person types to the bot in a direct message. It is in this answer only and works once.",
	}),
	expires_at: Schema.DateTimeUtc,
})
/** Decoded type of a channel pairing code. */
export type ChannelPairingCode = typeof ChannelPairingCode.Type
/** A channel sender linked to the vaults their direct conversations use. */
export const ChannelIdentity = Schema.Struct({
	type: Schema.Literal("channel_identity"),
	id: ChannelIdentityId,
	channel_id: InboundChannelId,
	sender: channelSender,
	vault_ids: Schema.Array(VaultId),
	created_at: Schema.DateTimeUtc,
})
/** Decoded type of a channel identity. */
export type ChannelIdentity = typeof ChannelIdentity.Type
/** Paginated response schema for listing a channel's identities. */
export const ListChannelIdentitiesResponse = listResponse(ChannelIdentity)
/** Decoded paginated response type for listing a channel's identities. */
export type ListChannelIdentitiesResponse = typeof ListChannelIdentitiesResponse.Type
const ChannelIdentityParams = Schema.Struct({
	channel_id: InboundChannelId,
	identity_id: ChannelIdentityId,
})

const InboundChannels = HttpApiGroup.make("inbound_channels")
	.add(
		HttpApiEndpoint.post("create", "/v1/inbound_channels", {
			headers: IdempotencyHeaders,
			payload: CreateInboundChannel,
			success: InboundChannel.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Bind an agent to an incoming channel")
			.annotate(
				OpenApi.Description,
				"Connect an agent to a bot in Slack, Discord, Telegram, WhatsApp, Microsoft Teams or another chat app, so that it answers the messages people send there. The integration catalog lists every channel type.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels",
				"x-forge-method-name": "create",
				"x-checkfu-cli": {
					groupDescription:
						"Connect chat channels to agents, test them and read their conversations",
				},
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "create" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/inbound_channels", {
			query: {
				page: Schema.optionalKey(
					InboundChannelId.annotate({
						description: "The next_page value of the previous page, to read the page after it.",
					}),
				),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: ListInboundChannelsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List bound incoming channels")
			.annotate(
				OpenApi.Description,
				"List the channels that connect agents to Slack, Telegram and other chat apps or incoming webhooks, in ID order, without credential material.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "list" },
				"x-checkfu-mcp": { name: "inboundChannels_listInboundChannels" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/inbound_channels/:channel_id", {
			params: InboundChannelParams,
			success: InboundChannel,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a bound incoming channel")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "get" },
				"x-checkfu-mcp": { name: "inboundChannels_getInboundChannel" },
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/inbound_channels/:channel_id", {
			params: InboundChannelParams,
			payload: UpdateInboundChannel,
			success: InboundChannel,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update a bound incoming channel")
			.annotate(
				OpenApi.Description,
				"Change the agent, the environment, who may start a conversation, or whether senders get vaults and connect links. Omitted fields keep their value. After the agent or environment changes, each conversation's next message opens a new session with them; sessions already open are left as they are. A pending channel is finished by giving credential and signing_secret together: they are checked as create checks them, and the channel becomes active.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "update" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.delete("revoke", "/v1/inbound_channels/:channel_id", {
			params: InboundChannelParams,
			success: Schema.Struct({
				id: InboundChannelId,
				type: Schema.Literal("inbound_channel_deleted"),
			}),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Revoke a bound incoming channel")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels",
				"x-forge-method-name": "revoke",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "revoke" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.get("list_conversations", "/v1/inbound_channels/:channel_id/conversations", {
			params: InboundChannelParams,
			query: {
				page: Schema.optionalKey(
					ChannelConversationId.annotate({
						description: "The next_page value of the previous page, to read the page after it.",
					}),
				),
				limit: Schema.optionalKey(ListLimitFromString),
				sender: Schema.optionalKey(
					channelSender.annotate({
						description: "Only conversations whose latest admitted message this sender wrote.",
					}),
				),
			},
			success: ListChannelConversationsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List a channel's conversations")
			.annotate(
				OpenApi.Description,
				"List the conversations the channel stored from verified deliveries, in ID order. Only these can receive a message the agent or the API starts.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels",
				"x-forge-method-name": "listConversations",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "list_conversations" },
				"x-checkfu-mcp": { name: "inboundChannels_listConversations" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("list_events", "/v1/inbound_channels/:channel_id/events", {
			params: InboundChannelParams,
			query: {
				page: Schema.optionalKey(
					ChannelEventId.annotate({
						description: "The next_page value of the previous page, to read the page after it.",
					}),
				),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: ListChannelEventsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List a channel's events")
			.annotate(
				OpenApi.Description,
				"List what happened to the channel's verified deliveries, newest first. Events are kept for 14 days, the newest 1,000 at most, and never carry message content. When the agent did not answer in Slack, Telegram or another chat app, the event's reason says why; for turn_failed, read the error at GET /v1/sessions/{session_id}/runs.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels",
				"x-forge-method-name": "listEvents",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "list_events" },
				"x-checkfu-mcp": { name: "inboundChannels_listEvents" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.post("test", "/v1/inbound_channels/:channel_id/test", {
			params: InboundChannelParams,
			payload: TestInboundChannel,
			success: SessionRunResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Test a channel's agent without posting")
			.annotate(
				OpenApi.Description,
				"Answer a message as the channel would, in a new session bound to no conversation, and post nothing to the chat. The request is held until the run settles or timeout_ms passes; the run's text is the reply.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels",
				"x-forge-method-name": "test",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "test" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.post(
			"send_message",
			"/v1/inbound_channels/:channel_id/conversations/:conversation_id/messages",
			{
				params: ChannelConversationParams,
				payload: SendChannelMessage,
				success: ChannelMessage.pipe(HttpApiSchema.status(201)),
				error: BodyErrors,
			},
		)
			.annotate(OpenApi.Summary, "Send a message to a channel conversation")
			.annotate(
				OpenApi.Description,
				"Post a message to a conversation the channel stored, without a message from it first. The address is the one the vendor's verified delivery named; no field takes another. Each conversation accepts a few messages a minute, and a refusal by the vendor, such as when the bot was removed, answers 409.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels",
				"x-forge-method-name": "sendMessage",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "send_message" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.post("create_identity", "/v1/inbound_channels/:channel_id/identities", {
			params: InboundChannelParams,
			payload: CreateChannelIdentity,
			success: ChannelIdentity.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Link a channel sender to vaults")
			.annotate(
				OpenApi.Description,
				"Link a sender to the vaults that hold the accounts they connected. From the sender's next message, each of their direct conversations on the channel runs in a session opened with these vaults, so the agent's tools use that person's credentials. A conversation that already had a session starts a new one. A sender has one identity on a channel; a second answers 409 until the first is deleted.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels.identities",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "create_identity" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Link channel senders to the vaults that hold their accounts",
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("list_identities", "/v1/inbound_channels/:channel_id/identities", {
			params: InboundChannelParams,
			query: {
				page: Schema.optionalKey(
					ChannelIdentityId.annotate({
						description: "The next_page value of the previous page, to read the page after it.",
					}),
				),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: ListChannelIdentitiesResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List a channel's identities")
			.annotate(
				OpenApi.Description,
				"List the senders linked to vaults on the channel, in ID order.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels.identities",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "list_identities" },
				"x-checkfu-mcp": { name: "inboundChannels_listIdentities" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get(
			"get_identity",
			"/v1/inbound_channels/:channel_id/identities/:identity_id",
			{
				params: ChannelIdentityParams,
				success: ChannelIdentity,
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Retrieve a channel identity")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels.identities",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "get_identity" },
				"x-checkfu-mcp": { name: "inboundChannels_getIdentity" },
			}),
	)
	.add(
		HttpApiEndpoint.delete(
			"delete_identity",
			"/v1/inbound_channels/:channel_id/identities/:identity_id",
			{
				params: ChannelIdentityParams,
				success: Schema.Struct({
					id: ChannelIdentityId,
					type: Schema.Literal("channel_identity_deleted"),
				}),
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Delete a channel identity")
			.annotate(
				OpenApi.Description,
				"Unlink a sender. Their next direct message runs in a session without the identity's vaults, or is ignored when the channel admits only linked senders.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels.identities",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "delete_identity" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.post("create_pairing_code", "/v1/inbound_channels/:channel_id/pairing_codes", {
			params: InboundChannelParams,
			payload: CreateChannelPairingCode,
			success: ChannelPairingCode.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Make a pairing code for a channel")
			.annotate(
				OpenApi.Description,
				"Make a code to show a person you have signed in. When they send it to the channel's bot as a direct message, the account they write from is linked to these vaults, as creating an identity would, without you knowing the vendor's ID for them. The bot confirms it, the agent never sees the message, and the channel's event for it has paired set to true. The audit log records the code being made and the account being linked, never the code. A code works once, and one that is written anywhere else in the channel stops working. After five wrong codes from one sender, or 1,000 on the channel, within an hour, codes are paused for the rest of it: a direct message that looks like a code is dropped, and the bot tells its sender once when to try again. Offered on channels whose platform proves who wrote a direct message: Facebook Messenger, Google Chat, LINE, Microsoft Teams, Slack, Telegram and WhatsApp. Not offered with sender_vaults. An Idempotency-Key is not read: each request makes another code.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundChannels.pairingCodes",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "inbound_channels", endpoint: "create_pairing_code" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Make codes people type to link themselves to vaults",
				},
			}),
	)
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const InboundBindingMetadata = Schema.optionalKey(
	ResourceMetadataInput.annotate({ description: "Key-value metadata for the incoming endpoint." }),
)

/** Request body schema for creating an inbound event binding to an automation. */
export const InboundBindingInput = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("webhook").annotate({ description: "Source that delivers the events." }),
		automation_id: AutomationId.annotate({ description: "Automation the incoming events start." }),
		metadata: InboundBindingMetadata,
		catalog_source: Schema.optionalKey(
			Schema.String.check(
				Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,79}$/u, {
					expected: "a catalog source ID such as github",
				}),
			).annotate({
				description:
					"Catalog source whose webhook the endpoint receives. Needed to pin an event or an account, and not accepted with verification.",
			}),
		),
		verification: Schema.optionalKey(
			Schema.Struct({
				kind: CustomWebhookVerificationKind,
				options: ResourceMetadata,
			}).annotate({
				description: "Verification form options for a private webhook. Set its secret separately.",
			}),
		),
		event: Schema.optionalKey(
			Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)).annotate({
				description:
					"Event from the source that starts the automation. It must be one the source supports.",
			}),
		),
		source_account: Schema.optionalKey(
			Schema.String.check(
				Schema.isPattern(/^[!-~]{1,256}$/u, {
					expected: "1 to 256 printable characters without spaces",
				}),
			).annotate({
				description:
					"Account at the catalog source whose events are accepted. Required when the source needs one, and not accepted otherwise.",
			}),
		),
	}),
	Schema.Struct({
		type: Schema.Literal("github"),
		automation_id: AutomationId.annotate({ description: "Automation the incoming events start." }),
		metadata: InboundBindingMetadata,
		repository_id: NumericId.annotate({
			description: "Numeric ID of the repository whose events start the automation.",
		}),
		event: Schema.Literals(GitHubWebhookEvents).annotate({
			description:
				"Event from the source that starts the automation. It must be one the source supports.",
		}),
	}),
	Schema.Struct({
		type: Schema.Literal("linear"),
		automation_id: AutomationId.annotate({ description: "Automation the incoming events start." }),
		metadata: InboundBindingMetadata,
		organization_id: InboundAccountId.annotate({
			description: "Organization whose events start the automation.",
		}),
		event: Schema.Literals(LinearWebhookEvents).annotate({
			description:
				"Event from the source that starts the automation. It must be one the source supports.",
		}),
	}),
	Schema.Struct({
		type: Schema.Literal("notion"),
		automation_id: AutomationId.annotate({ description: "Automation the incoming events start." }),
		metadata: InboundBindingMetadata,
		workspace_id: InboundAccountId.annotate({
			description: "Workspace at the source whose events start the automation.",
		}),
		event: Schema.Literals(NotionWebhookEvents).annotate({
			description:
				"Event from the source that starts the automation. It must be one the source supports.",
		}),
	}),
	Schema.Struct({
		type: EndpointWebhookSource.annotate({ description: "Source that delivers the events." }),
		automation_id: AutomationId.annotate({ description: "Automation the incoming events start." }),
		metadata: InboundBindingMetadata,
		event: Schema.String.check(Schema.isMaxLength(100)).annotate({
			description:
				"Event from the source that starts the automation. It must be one the source supports.",
		}),
	}),
])
/** Decoded request body type for creating an inbound automation binding. */
export type InboundBindingInput = typeof InboundBindingInput.Type
export type {
	InboundBinding,
	InboundBindingCreated,
	InboundBindingDeleted,
	InboundBindingPage,
	InboundSetup,
} from "./Schemas.ts"

/** Request body schema for patching metadata on an inbound binding. */
export const UpdateInboundBindingBody = Schema.Struct({
	metadata: Schema.optionalKey(
		Schema.NullOr(ResourceMetadataPatch).annotate({
			description: "Patch metadata. Null values remove keys. A null map clears metadata.",
		}),
	),
})
/** Decoded request body type for updating an inbound binding. */
export type UpdateInboundBindingBody = typeof UpdateInboundBindingBody.Type

/** Request body schema for registering a remote event subscription on an inbound binding. */
export const RegisterInboundSubscriptionBody = Schema.Struct({
	credential: Schema.Struct({ vault_id: VaultId, credential_id: CredentialId }).annotate({
		description:
			"Workspace Vault credential that creates the subscription at the source: `{vault_id, credential_id}`.",
	}),
	events: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)))
		.check(Schema.isMinLength(1), Schema.isMaxLength(20))
		.annotate({
			description: "Events to subscribe to: the one event the endpoint was created for.",
		}),
	inputs: Schema.optionalKey(
		ResourceMetadata.annotate({
			description:
				"Values the source's subscription needs, such as the account the endpoint was created for, up to 16 string pairs.",
		}),
	),
	settings: Schema.optionalKey(
		ResourceMetadata.annotate({
			description: "Settings for the source's subscription, up to 16 string pairs.",
		}),
	),
})
/** Decoded request body type for registering a remote inbound event subscription. */
export type RegisterInboundSubscriptionBody = typeof RegisterInboundSubscriptionBody.Type

/** Request body schema for subscribing an automation to events from an MCP server. */
export const CreateMcpEventSubscriptionBody = Schema.Struct({
	automation_id: AutomationId.annotate({ description: "Active automation the events start." }),
	mcp_server_url: McpServerUrlInput.pipe(
		Schema.annotateEncoded({ description: "URL of the webhook-capable MCP server." }),
	),
	credential: Schema.Struct({ vault_id: VaultId, credential_id: CredentialId }).annotate({
		description:
			"Workspace Vault credential scoped to the MCP server: `{vault_id, credential_id}`.",
	}),
	event: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
		description: "Event to subscribe to, as discovering the server's events lists it.",
	}),
	arguments: Schema.optionalKey(
		Schema.JsonObject.annotate({ description: "Arguments for the event subscription." }),
	),
})
/** Decoded request body type for creating an MCP event subscription. */
export type CreateMcpEventSubscriptionBody = typeof CreateMcpEventSubscriptionBody.Type

const McpEventArgumentHint = Schema.Struct({
	type: Schema.Literals(["string", "boolean", "integer", "number"]),
	description: Schema.optionalKey(Schema.String),
	required: Schema.optionalKey(Schema.Boolean),
	enum: Schema.optionalKey(
		Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])),
	),
})

const McpEventEditorHint = Schema.Struct({
	name: Schema.String,
	summary: Schema.optionalKey(Schema.String),
	arguments: Schema.optionalKey(Schema.Record(Schema.String, McpEventArgumentHint)),
})

const McpEventProfileResource = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	mcp_server_url: Schema.String,
	reconcile_by_subscribe: Schema.Boolean,
	editor_hints: Schema.Array(McpEventEditorHint),
})

const McpEventProfilesResponse = Schema.Struct({
	profiles: Schema.Array(McpEventProfileResource),
})

const McpEventSubscriptionResource = Schema.Struct({
	id: InboundBindingId,
	automation_id: AutomationId,
	mcp_server_url: Schema.String,
	path: Schema.String,
	event: Schema.String,
	status: Schema.Literals([
		"unconfigured",
		"ready",
		"requesting",
		"active",
		"uncertain",
		"revoked",
	]),
	cleanup: Schema.Literals(["unclaimed", "claimed", "removed", "uncertain"]),
})

const McpEventSubscriptionListResponse = Schema.Struct({
	data: Schema.Array(McpEventSubscriptionResource),
})

const InboundBindings = HttpApiGroup.make("inbound_bindings")
	.add(
		HttpApiEndpoint.get("list", "/v1/inbound_bindings", {
			query: Schema.Struct({
				page: Schema.optionalKey(
					InboundBindingId.annotate({
						description: "The next_page value of the previous page, to read the page after it.",
					}),
				),
			}),
			success: InboundBindingPage,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List incoming endpoints without credential material")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "list",
				"x-checkfu-cli": {
					groupDescription:
						"Set up incoming webhooks and MCP event subscriptions that start automations",
				},
				"x-checkfu-endpoint": { group: "inbound_bindings", endpoint: "list" },
				"x-checkfu-mcp": { name: "inbound_bindings_listBindings" },
			}),
	)
	.add(
		HttpApiEndpoint.post("create", "/v1/inbound_bindings", {
			payload: InboundBindingInput,
			success: InboundBindingCreated.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a signed endpoint for an automation")
			.annotate(
				OpenApi.Description,
				"Create a new binding. For Standard Webhooks and GitHub, save the signing secret returned by this call.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "inbound_bindings", endpoint: "create" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/inbound_bindings/:binding_id", {
			params: InboundBindingParams,
			success: InboundBinding,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve an incoming endpoint")
			.annotate(
				OpenApi.Description,
				"Retrieve an incoming endpoint by ID, without credential material.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "inbound_bindings", endpoint: "get" },
				"x-checkfu-mcp": { name: "inbound_bindings_getBinding" },
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/inbound_bindings/:binding_id", {
			params: InboundBindingParams,
			payload: UpdateInboundBindingBody,
			success: InboundBinding,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update an incoming endpoint")
			.annotate(OpenApi.Description, "Change an incoming endpoint's metadata.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "inbound_bindings", endpoint: "update" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.get("setup", "/v1/inbound_bindings/:binding_id/setup", {
			params: InboundBindingParams,
			success: InboundSetup,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Read the status of incoming endpoint setup")
			.annotate(
				OpenApi.Description,
				"Read Notion webhook setup and its pending verification token, when available.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "setup",
				"x-checkfu-endpoint": { group: "inbound_bindings", endpoint: "setup" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.post("confirm", "/v1/inbound_bindings/:binding_id/confirm", {
			params: InboundBindingParams,
			payload: Schema.Struct({ verification_token: NotionVerificationToken }),
			success: InboundBinding,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Confirm a Notion webhook after verifying its subscription")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "confirm",
				"x-checkfu-endpoint": { group: "inbound_bindings", endpoint: "confirm" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.put("set_signing_secret", "/v1/inbound_bindings/:binding_id/signing_secret", {
			params: InboundBindingParams,
			payload: Schema.Struct({ signing_secret: InboundSigningSecret }),
			success: InboundBinding,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Install or replace an incoming webhook signing secret")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "setSigningSecret",
				"x-checkfu-endpoint": { group: "inbound_bindings", endpoint: "set_signing_secret" },
				"x-checkfu-idempotent": false,
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.get("list_mcp_event_profiles", "/v1/inbound_bindings/mcp_events/profiles", {
			success: McpEventProfilesResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List approved managed MCP event profiles")
			.annotate(
				OpenApi.Description,
				"List validated MCP event profiles that this deployment admits for managed webhook subscriptions, including bounded argument editor hints.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "listMcpEventProfiles",
				"x-checkfu-endpoint": { group: "inbound_bindings", endpoint: "list_mcp_event_profiles" },
				"x-checkfu-mcp": { name: "inbound_bindings_listMcpEventProfiles" },
			}),
	)
	.add(
		HttpApiEndpoint.post("discover_mcp_events", "/v1/inbound_bindings/mcp_events", {
			payload: Schema.Struct({
				mcp_server_url: McpServerUrlInput.pipe(
					Schema.annotateEncoded({ description: "URL of the webhook-capable MCP server." }),
				),
				credential: Schema.Struct({ vault_id: VaultId, credential_id: CredentialId }).annotate({
					description:
						"Workspace Vault credential scoped to the MCP server: `{vault_id, credential_id}`.",
				}),
			}),
			success: Schema.Struct({ events: Schema.Array(Schema.String) }),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Discover webhook-capable MCP events through a workspace Vault")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "discoverMcpEvents",
				"x-checkfu-endpoint": { group: "inbound_bindings", endpoint: "discover_mcp_events" },
				"x-checkfu-mcp": { name: "inbound_bindings_discoverMcpEvents", readOnly: true },
			}),
	)
	.add(
		HttpApiEndpoint.get(
			"list_mcp_event_subscriptions",
			"/v1/inbound_bindings/mcp_events/subscriptions",
			{
				query: Schema.Struct({
					automation_id: Schema.optionalKey(
						AutomationId.annotate({ description: "Only the subscriptions of this automation." }),
					),
				}),
				success: McpEventSubscriptionListResponse,
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "List managed MCP event subscriptions without signing material")
			.annotate(
				OpenApi.Description,
				"List managed MCP event subscriptions in the authenticated workspace, optionally filtered to one automation. Signing material stays in Vault custody and is never returned.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "listMcpEventSubscriptions",
				"x-checkfu-endpoint": {
					group: "inbound_bindings",
					endpoint: "list_mcp_event_subscriptions",
				},
				"x-checkfu-mcp": { name: "inbound_bindings_listMcpEventSubscriptions" },
			}),
	)
	.add(
		HttpApiEndpoint.post(
			"create_mcp_event_subscription",
			"/v1/inbound_bindings/mcp_events/subscriptions",
			{
				headers: IdempotencyHeaders,
				payload: CreateMcpEventSubscriptionBody,
				success: McpEventSubscriptionResource.pipe(HttpApiSchema.status(202)),
				error: BodyErrors,
			},
		)
			.annotate(OpenApi.Summary, "Subscribe a workflow to an MCP event")
			.annotate(
				OpenApi.Description,
				"Create a managed MCP event subscription for an active workspace automation using a scoped workspace Vault credential. Signing material stays in Vault custody.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "createMcpEventSubscription",
				"x-checkfu-endpoint": {
					group: "inbound_bindings",
					endpoint: "create_mcp_event_subscription",
				},
				"x-checkfu-mcp": {
					name: "inbound_bindings_createMcpEventSubscription",
					destructive: false,
				},
			}),
	)
	.add(
		HttpApiEndpoint.get(
			"get_mcp_event_subscription",
			"/v1/inbound_bindings/mcp_events/subscriptions/:binding_id",
			{
				params: InboundBindingParams,
				success: McpEventSubscriptionResource,
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Read MCP event subscription status")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "retrieveMcpEventSubscription",
				"x-checkfu-endpoint": { group: "inbound_bindings", endpoint: "get_mcp_event_subscription" },
				"x-checkfu-mcp": { name: "inbound_bindings_getMcpEventSubscription" },
			}),
	)
	.add(
		HttpApiEndpoint.delete(
			"revoke_mcp_event_subscription",
			"/v1/inbound_bindings/mcp_events/subscriptions/:binding_id",
			{
				params: InboundBindingParams,
				success: McpEventSubscriptionResource,
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Revoke an MCP event subscription")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "revokeMcpEventSubscription",
				"x-checkfu-endpoint": {
					group: "inbound_bindings",
					endpoint: "revoke_mcp_event_subscription",
				},
				"x-checkfu-mcp": { name: "inbound_bindings_revokeMcpEventSubscription" },
			}),
	)
	.add(
		HttpApiEndpoint.post("register_subscription", "/v1/inbound_bindings/:binding_id/subscription", {
			params: InboundBindingParams,
			payload: RegisterInboundSubscriptionBody,
			success: InboundBinding,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Register an incoming endpoint through a workspace credential")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "registerSubscription",
				"x-checkfu-endpoint": { group: "inbound_bindings", endpoint: "register_subscription" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.delete("revoke", "/v1/inbound_bindings/:binding_id", {
			params: InboundBindingParams,
			success: InboundBindingDeleted,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Revoke a signed endpoint")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "inboundBindings",
				"x-forge-method-name": "revoke",
				"x-checkfu-endpoint": { group: "inbound_bindings", endpoint: "revoke" },
				"x-checkfu-mcp": false,
			}),
	)
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const incomingJsonResponse = (description: string, schema: JsonSchema) => ({
	description,
	content: { "application/json": { schema } },
})
const incomingString = { type: "string" }
const incomingFailure = {
	type: "object",
	required: ["error"],
	properties: { error: incomingString },
}
const incomingApiError = (status: 400 | 413 | 500 | 503) => ({
	type: "object",
	required: ["type", "error", "request_id"],
	properties: {
		type: { const: "error" },
		error: {
			type: "object",
			required: ["type", "message"],
			properties: {
				type: { const: ERROR_TYPES[status] },
				message: incomingString,
			},
		},
		request_id: incomingString,
	},
})
const incomingStatus = {
	type: "object",
	required: ["status"],
	properties: { status: { enum: ["ignored", "awaiting_confirmation", "accepted"] } },
}
const discordAck = (type: 1 | 4 | 5, data?: JsonSchema) => ({
	type: "object",
	required: data === undefined ? ["type"] : ["type", "data"],
	properties: { type: { const: type }, ...(data === undefined ? {} : { data }) },
})
const discordReplyFlags = { const: 64 }

const InboundDeliveries = HttpApiGroup.make("inbound_deliveries").add(
	HttpApiEndpoint.post("receiveResource", "/v1/incoming/:binding_id/:kind/:nonce", {
		params: Schema.Struct({
			binding_id: InboundChannelId,
			kind: Schema.Literals(["delivery", "lifecycle"]),
			nonce: Schema.String.check(
				Schema.isPattern(/^[a-z0-9_-]{32,128}$/iu, {
					expected: "the nonce of an incoming address",
				}),
			),
		}),
		success: [
			Schema.String.pipe(HttpApiSchema.asText()),
			Schema.JsonObject.pipe(HttpApiSchema.status(202)),
		],
		error: BodyErrors,
	})
		.annotate(OpenApi.Summary, "Receive a managed resource subscription callback")
		.annotate(OpenApi.Override, { "x-forge-skip": true }),
	HttpApiEndpoint.get("challenge", "/v1/incoming/:binding_id", {
		params: Schema.Struct({ binding_id: Schema.Union([InboundBindingId, InboundChannelId]) }),
		success: [Schema.String.pipe(HttpApiSchema.asText()), Schema.JsonObject],
		error: HandlerErrors,
	})
		.annotate(OpenApi.Summary, "Verify an incoming registration callback")
		.annotate(OpenApi.Override, { "x-forge-skip": true }),
	HttpApiEndpoint.post("receive", "/v1/incoming/:binding_id", {
		params: Schema.Struct({ binding_id: Schema.Union([InboundBindingId, InboundChannelId]) }),
		success: Schema.JsonObject,
		error: BodyErrors,
	})
		.annotate(
			OpenApi.Summary,
			"Receive a signed webhook, Discord interaction, or catalog channel delivery",
		)
		.annotate(OpenApi.Override, {
			"x-forge-skip": true,
			description: [
				"Send the original provider body bytes, up to 65,536 bytes. Provider signatures authenticate deliveries at this URL.",
				"Standard Webhooks use `webhook-id`, `webhook-timestamp`, and `webhook-signature`.",
				"GitHub uses `x-hub-signature-256`. The signed body supplies the repository and event.",
				"Linear uses `linear-signature` and the signed body supplies the event timestamp.",
				"Notion uses `x-notion-signature` after the initial verification challenge.",
				"Discord uses `x-signature-ed25519` and `x-signature-timestamp`.",
				"Catalog channel endpoints answer signed setup challenges as text and acknowledge accepted direct messages as JSON.",
			].join("\n\n"),
			requestBody: {
				required: false,
				description:
					"Original delivery bytes. Native provider deliveries contain JSON. The route reads the bytes regardless of Content-Type.",
				content: {
					"application/json": { schema: {} },
					"application/octet-stream": { schema: { type: "string", format: "binary" } },
				},
			},
			responses: {
				200: {
					description:
						"Run receipt, provider status, Discord acknowledgement, or signed channel challenge.",
					content: {
						"text/plain": { schema: incomingString },
						"application/json": {
							schema: {
								anyOf: [
									{
										type: "object",
										required: ["run_id"],
										properties: { run_id: incomingString },
									},
									{
										type: "object",
										required: ["challenge"],
										properties: { challenge: incomingString },
									},
									incomingStatus,
									discordAck(1),
									discordAck(4, {
										type: "object",
										required: ["content", "flags", "allowed_mentions"],
										properties: {
											content: incomingString,
											flags: discordReplyFlags,
											allowed_mentions: {
												type: "object",
												required: ["parse"],
												properties: { parse: { type: "array", maxItems: 0 } },
											},
										},
									}),
									discordAck(5),
								],
							},
						},
					},
				},
				204: {
					description: "A verified notification queued a read from its registered payload stream.",
				},
				400: incomingJsonResponse("Invalid request or endpoint ID.", incomingApiError(400)),
				401: incomingJsonResponse("Missing, invalid, or expired signature.", incomingFailure),
				404: incomingJsonResponse("The endpoint or destination is unavailable.", incomingFailure),
				409: incomingJsonResponse("The event identity was already used.", incomingFailure),
				413: incomingJsonResponse("The body exceeds 65,536 bytes.", {
					anyOf: [incomingFailure, incomingApiError(413)],
				}),
				429: incomingJsonResponse("The channel has too many pending messages.", incomingFailure),
				500: incomingJsonResponse(
					"The server could not handle the delivery.",
					incomingApiError(500),
				),
				503: incomingJsonResponse("Incoming integrations are unavailable.", incomingApiError(503)),
			},
		}),
)

const confidence = Schema.NullOr(Schema.Struct({ low: Schema.Finite, high: Schema.Finite }))
const experimentArm = Schema.Struct({
	version: PositiveInt,
	runs: Schema.Int,
	completed: Schema.Int,
	failed: Schema.Int,
	completion_95: confidence,
	failure_95: confidence,
	p50_duration_ms: Schema.NullOr(Schema.Finite),
	p90_duration_ms: Schema.NullOr(Schema.Finite),
	cost_micro_usd: Schema.Finite,
	unpriced_requests: Schema.Int,
	goals: Schema.Array(
		Schema.Struct({
			goal_id: Schema.String,
			runs: Schema.Int,
			hits: Schema.Int,
			rate: Schema.Finite,
			rate_95: confidence,
		}),
	),
})
const experimentView = Schema.Struct({
	id: Schema.String,
	state: Schema.Literals(["draft", "running", "promoted", "discarded"]),
	share: Schema.Int,
	confirmation: Schema.String,
	baseline: experimentArm,
	candidate: experimentArm,
})
const experimentChanged = Schema.Struct({
	id: Schema.String,
	experiment: Schema.optionalKey(
		experimentView.annotate({
			description:
				"The experiment after this change, with the confirmation token the next change takes. It is missing when the API key has no `agents:read` scope, when another change came right after this one, when the experiment could not be read back, and on older servers: the change is saved all the same, so read the experiment before the next one.",
		}),
	),
})
const experimentCommand = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("plan").annotate({ description: "Experiment action" }),
		share: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })).annotate({
			description: "Percent of unpinned new sessions assigned to the saved draft",
		}),
	}),
	Schema.Struct({
		type: Schema.Literals(["apply", "promote", "discard", "undo"]).annotate({
			description: "Experiment action",
		}),
		confirmation: Schema.String.annotate({
			description:
				"The confirmation token from the last answer about this experiment: a read, or the change before",
		}),
	}),
])
const agentProfile = Schema.Struct({
	name: AgentProfileName,
	version: PositiveInt,
	generation: PositiveInt,
	follow: Schema.optionalKey(Schema.Literal("latest")),
})
const profileTarget = {
	version: Schema.optionalKey(
		PositiveInt.annotate({ description: "Published version to pin instead of following latest" }),
	),
	follow: Schema.optionalKey(
		Schema.Literal("latest").annotate({
			description: "Follow each new published version instead of pinning one",
		}),
	),
}
const Agents = HttpApiGroup.make("agents")
	.add(
		HttpApiEndpoint.get("listProfiles", "/v1/agents/:agent_id/profiles", {
			params: agentParams,
			success: Schema.Struct({ data: Schema.Array(agentProfile) }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List up to 50 named version profiles for an agent")
			.annotate(
				OpenApi.Description,
				"List up to 50 named version profiles for an agent. Choose a fixed version or follow latest. Every move and every followed publication advances the generation.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "listProfiles",
				"x-checkfu-endpoint": { group: "agents", endpoint: "listProfiles" },
				"x-checkfu-mcp": { name: "agents_listProfiles" },
			}),
	)
	.add(
		HttpApiEndpoint.post("createProfile", "/v1/agents/:agent_id/profiles", {
			params: agentParams,
			payload: Schema.Struct({ ...profileTarget, name: AgentProfileName }),
			success: agentProfile.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a named profile for an agent version")
			.annotate(
				OpenApi.Description,
				"Create a named profile for an agent version. Choose a fixed version or follow latest. A fixed version is refused with 400 if a skill, subagent or memory store of it is gone or archived. While an experiment runs, a profile that follows latest stays on the version from before it. Every move and every followed publication advances the generation.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "createProfile",
				"x-checkfu-cli": { versionFlag: "at-version" },
				"x-checkfu-endpoint": { group: "agents", endpoint: "createProfile" },
				"x-checkfu-mcp": { name: "agents_createProfile" },
			}),
	)
	.add(
		HttpApiEndpoint.get("getProfile", "/v1/agents/:agent_id/profiles/:name", {
			params: { ...agentParams, name: AgentProfileName },
			success: agentProfile,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Read the current agent version and profile generation")
			.annotate(
				OpenApi.Description,
				"Read the current agent version and profile generation. Choose a fixed version or follow latest. Every move and every followed publication advances the generation.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "getProfile",
				"x-checkfu-endpoint": { group: "agents", endpoint: "getProfile" },
				"x-checkfu-mcp": { name: "agents_getProfile" },
			}),
	)
	.add(
		HttpApiEndpoint.post("moveProfile", "/v1/agents/:agent_id/profiles/:name", {
			params: { ...agentParams, name: AgentProfileName },
			payload: Schema.Struct({
				...profileTarget,
				generation: PositiveInt.annotate({ description: "Expected profile generation" }),
			}),
			success: agentProfile,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Move a profile if its generation is still current")
			.annotate(
				OpenApi.Description,
				"Move a profile if its generation is still current. Choose a fixed version or follow latest. A fixed version is refused with 400 if a skill, subagent or memory store of it is gone or archived. While an experiment runs, a profile that follows latest stays on the version from before it. Every move and every followed publication advances the generation.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "moveProfile",
				"x-checkfu-cli": { versionFlag: "at-version" },
				"x-checkfu-endpoint": { group: "agents", endpoint: "moveProfile" },
				"x-checkfu-mcp": { name: "agents_moveProfile" },
			}),
	)

	.add(
		HttpApiEndpoint.get("experiment", "/v1/agents/:agent_id/experiment", {
			params: agentParams,
			query: {
				experiment_id: Schema.optionalKey(
					Schema.String.annotate({ description: "Experiment ID, defaults to the latest" }),
				),
			},
			success: experimentView,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Read an agent experiment and compare its versions")
			.annotate(
				OpenApi.Description,
				"Read traffic share, a confirmation token and results over retained runs assigned to this experiment.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "experiment",
				"x-checkfu-endpoint": { group: "agents", endpoint: "experiment" },
				"x-checkfu-mcp": { name: "agents_experiment" },
			}),
	)
	.add(
		HttpApiEndpoint.post("changeExperiment", "/v1/agents/:agent_id/experiment", {
			params: agentParams,
			payload: experimentCommand,
			success: experimentChanged,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Plan or change an agent experiment")
			.annotate(
				OpenApi.Description,
				'Give part of new sessions a changed version of the agent. First save the change as a draft: update the agent with target "draft". Then plan the share in percent and apply it. promote or discard ends the running experiment: promote keeps the changed version, discard returns to the one before. undo takes a promotion back. Every change but plan takes the current confirmation token and is refused with 409 when the experiment changed since. The answer holds the experiment after the change, with the token for the next one.',
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "changeExperiment",
				"x-checkfu-endpoint": { group: "agents", endpoint: "changeExperiment" },
				"x-checkfu-mcp": { name: "agents_changeExperiment" },
			}),
	)
	.add(
		HttpApiEndpoint.post("create", "/v1/agents", {
			headers: IdempotencyHeaders,
			payload: Schema.Struct({
				...CreateAgentBody.fields,
				if_name_exists: Schema.optionalKey(
					Schema.Literal("fail").annotate({
						description:
							"Reject with 409 agent_name_taken if an active agent in this workspace already has this name, ignoring case and surrounding whitespace. Omit to allow duplicate names.",
					}),
				),
			}),
			success: AgentResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create an agent")
			.annotate(
				OpenApi.Description,
				"Create a reusable agent configuration with a model and an optional system prompt.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "agents", endpoint: "create" },
				"x-checkfu-mcp": { name: "agents_createAgent", destructive: false },
				"x-checkfu-cli": {
					groupDescription: "Create, list, update and archive agents",
					fileFields: ["system", "description"],
					textOrObjectFields: ["model"],
					examples: [
						{
							command: 'checkfu agents create --name "Assistant" --model gpt-6.2-sol',
							description: "Create an agent with flags",
						},
						{
							command: "checkfu agents create < agent.yaml",
							description: "Create an agent from YAML on stdin",
						},
					],
				},
			})
			.middleware(AgentBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/agents", {
			query: {
				...resourceListQuery,
				name: Schema.optionalKey(
					AgentName.annotate({
						description:
							"Match a literal part of the agent name, ignoring case and surrounding whitespace.",
					}),
				),
			},
			success: ListAgentsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List agents")
			.annotate(
				OpenApi.Description,
				"List agents in creation order, newest first by default. Archived agents are left out unless include_archived is true.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "agents", endpoint: "list" },
				"x-checkfu-mcp": { name: "agents_listAgents" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/agents/:agent_id", {
			params: agentParams,
			query: {
				version: Schema.optionalKey(AgentVersionFromString),
			},
			success: AgentResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve an agent")
			.annotate(OpenApi.Description, "Retrieve an agent by ID")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "agents", endpoint: "get" },
				"x-checkfu-mcp": { name: "agents_getAgent" },
				"x-checkfu-cli": { intQueryParams: { version: { min: 1, metavar: "N" } } },
			}),
	)
	.add(
		HttpApiEndpoint.get("listVersions", "/v1/agents/:agent_id/versions", {
			params: agentParams,
			query: {
				page: Schema.optionalKey(VersionPage),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: ListAgentVersionsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List agent versions")
			.annotate(OpenApi.Description, "List the published versions of an agent, newest first.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents.versions",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "agents", endpoint: "listVersions" },
				"x-checkfu-mcp": { name: "agents_listVersions" },
				"x-checkfu-cli": {
					groupDescription: "List an agent's saved versions",
					intQueryParams: { limit: { min: 1, max: 100, metavar: "N" } },
				},
			}),
	)
	.add(
		HttpApiEndpoint.put("putByKey", "/v1/agents/by-key/:key", {
			params: agentKeyParams,
			payload: CreateAgentBody,
			success: AgentResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create or update an agent by your own key")
			.annotate(
				OpenApi.Description,
				"Make the workspace's agent with this key what the body says, so a deploy can send it every time and store no ID. The first call creates the agent. A later one saves a new version when the body differs from the current one, and returns the agent unchanged when it does not. A field the body leaves out goes back to its default, except the model's provider credential, which is kept while the provider is the same. Two calls at once leave one agent. Once the key's agent is archived, the next call creates another with a new ID.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "putByKey",
				"x-checkfu-endpoint": { group: "agents", endpoint: "putByKey" },
				"x-checkfu-mcp": { name: "agents_putAgentByKey", destructive: false },
				"x-checkfu-cli": {
					fileFields: ["system", "description"],
					textOrObjectFields: ["model"],
				},
			})
			.middleware(AgentBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("getByKey", "/v1/agents/by-key/:key", {
			params: agentKeyParams,
			success: AgentResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Get an agent by your own key")
			.annotate(OpenApi.Description, "Get the active agent made with this key.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "getByKey",
				"x-checkfu-endpoint": { group: "agents", endpoint: "getByKey" },
				"x-checkfu-mcp": { name: "agents_getAgentByKey" },
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/agents/:agent_id", {
			params: agentParams,
			payload: UpdateAgentBody,
			success: AgentResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update an agent")
			.annotate(
				OpenApi.Description,
				"Change an agent's name, model, system prompt, tools, attached memory stores or other configuration. Changes create a new version for future sessions, or with target \"draft\" save a draft to publish later or to try in an experiment. An open session keeps the version it has: to move it, send agent_version to POST /v1/sessions/{session_id}. An Automation keeps the version it was given: to move it to the new one, update the Automation with this agent's ID.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "agents", endpoint: "update" },
				"x-checkfu-mcp": { name: "agents_updateAgent" },
				"x-checkfu-cli": {
					fileFields: ["system", "description"],
					textOrObjectFields: ["model"],
				},
			})
			.middleware(AgentBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("publish", "/v1/agents/:agent_id/publish", {
			params: agentParams,
			payload: PublishAgentBody,
			success: AgentResource,
			error: BodyErrors,
		})
			.annotateMerge(omittableBody)
			.annotate(OpenApi.Summary, "Publish an agent's draft")
			.annotate(
				OpenApi.Description,
				"Save the agent's draft as its next version for future sessions, and clear the draft. Answers 409 when there is no draft or the agent is no longer at the given version.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "publish",
				"x-checkfu-endpoint": { group: "agents", endpoint: "publish" },
				"x-checkfu-mcp": { name: "agents_publishAgent" },
			}),
	)
	.add(
		HttpApiEndpoint.post("rollback", "/v1/agents/:agent_id/rollback", {
			params: agentParams,
			payload: RollbackAgentBody,
			success: AgentResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Restore an earlier agent version")
			.annotate(
				OpenApi.Description,
				"Undo a change to an agent: publish an earlier version as a new version for future sessions. Keeps the draft and existing sessions unchanged. Returns 400 if an update could not set the model, fallbacks or model credential of that version, or if a skill, subagent or memory store of it is gone or archived. A memory store that the current version names too does not count, and neither do model settings that are all the same as the current version's. Returns 409 if the current version changed or an experiment is running.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "rollback",
				"x-checkfu-endpoint": { group: "agents", endpoint: "rollback" },
				"x-checkfu-mcp": { name: "agents_rollbackAgent", destructive: true },
			}),
	)
	.add(
		HttpApiEndpoint.post("archive", "/v1/agents/:agent_id/archive", {
			params: agentParams,
			query: { version: Schema.optionalKey(ArchiveVersionFromString) },
			success: AgentResource,
			error: GuardedArchiveErrors,
		})
			.annotate(OpenApi.Summary, "Archive an agent")
			.annotate(OpenApi.Description, "Archive an agent")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "archive",
				"x-checkfu-endpoint": { group: "agents", endpoint: "archive" },
				"x-checkfu-mcp": { name: "agents_archiveAgent" },
				"x-checkfu-idempotent": true,
				"x-checkfu-cli": {
					intQueryParams: { version: { min: 1, metavar: "N" } },
					versionFlag: "current-version",
				},
			}),
	)
	.annotate(OpenApi.Description, "Create and manage versioned agent configurations")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const Environments = HttpApiGroup.make("environments")
	.add(
		HttpApiEndpoint.post("create", "/v1/environments", {
			headers: IdempotencyHeaders,
			payload: CreateEnvironmentBody,
			success: EnvironmentResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create an environment")
			.annotate(
				OpenApi.Description,
				"Create an environment, the cloud sandbox where an agent works: its packages to install, environment variables, files, setup commands, machine size, and network rules that let the agent reach any host or only the APIs you list.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "environments",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "environments", endpoint: "create" },
				"x-checkfu-mcp": { name: "environments_createEnvironment", destructive: false },
				"x-checkfu-cli": {
					groupDescription: "Create, import, update and archive environments and their runner keys",
					fileFields: ["description"],
					examples: [
						{
							command:
								'checkfu environments create --name "Open network" --config \'{"type":"cloud","networking":{"type":"unrestricted"}}\'',
							description: "Create a cloud environment",
						},
					],
				},
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/environments", {
			query: {
				...resourceListQuery,
				name: Schema.optionalKey(
					EnvironmentName.annotate({
						description:
							"Match a literal part of the environment name, ignoring case and surrounding whitespace.",
					}),
				),
			},
			success: ListEnvironmentsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List environments")
			.annotate(
				OpenApi.Description,
				"List environments in creation order, newest first by default. Archived environments are left out unless include_archived is true; deleted ones never appear.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "environments",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "environments", endpoint: "list" },
				"x-checkfu-mcp": { name: "environments_listEnvironments" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.post("importDockerfile", "/v1/environments/import-dockerfile", {
			payload: ImportDockerfileBody,
			success: DockerfileImportResult,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Import a Dockerfile as an environment config")
			.annotate(
				OpenApi.Description,
				"Turn a Dockerfile into an environment config without saving anything. FROM is recorded and not pulled; apt-get install, pip install and npm install -g become packages; ENV becomes env; COPY of a file given in context_files becomes one of the files; WORKDIR sets the directory of the setup steps after it; every other RUN becomes one setup step. Lines that do not map are listed, or refused with strict.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "environments",
				"x-forge-method-name": "importDockerfile",
				"x-checkfu-endpoint": { group: "environments", endpoint: "importDockerfile" },
				"x-checkfu-mcp": { name: "environments_importDockerfile", readOnly: true },
				"x-checkfu-cli": {
					fileFields: ["dockerfile"],
					examples: [
						{
							command: "checkfu environments import-dockerfile --dockerfile @Dockerfile",
							description: "Print the environment config a Dockerfile makes",
						},
					],
				},
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/environments/:environment_id", {
			params: environmentParams,
			success: EnvironmentResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve an environment")
			.annotate(OpenApi.Description, "Retrieve an environment by ID")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "environments",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "environments", endpoint: "get" },
				"x-checkfu-mcp": { name: "environments_getEnvironment" },
				"x-checkfu-cli": { alias: "get" },
			}),
	)
	.add(
		HttpApiEndpoint.post("rebuild", "/v1/environments/:environment_id/rebuild", {
			params: environmentParams,
			success: EnvironmentBuild,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Rebuild an environment")
			.annotate(
				OpenApi.Description,
				"Build the saved cloud setup in a fresh machine now, even during retry backoff. Returns the build status including the last 4 KiB of output on failure.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "environments",
				"x-forge-method-name": "rebuild",
				"x-checkfu-endpoint": { group: "environments", endpoint: "rebuild" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/environments/:environment_id", {
			params: environmentParams,
			payload: UpdateEnvironmentBody,
			success: EnvironmentResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update an environment")
			.annotate(
				OpenApi.Description,
				"Update an environment. A session already running picks up the new configuration, network rules included, when its next turn starts.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "environments",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "environments", endpoint: "update" },
				"x-checkfu-mcp": { name: "environments_updateEnvironment" },
				"x-checkfu-cli": {
					fileFields: ["description"],
				},
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/environments/:environment_id", {
			params: environmentParams,
			success: EnvironmentDeleted,
			error: GuardedArchiveErrors,
		})
			.annotate(OpenApi.Summary, "Delete an environment")
			.annotate(OpenApi.Description, "Delete an environment")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "environments",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "environments", endpoint: "delete" },
				"x-checkfu-mcp": { name: "environments_deleteEnvironment" },
			}),
	)
	.add(
		HttpApiEndpoint.post("archive", "/v1/environments/:environment_id/archive", {
			params: environmentParams,
			query: { version: Schema.optionalKey(ArchiveVersionFromString) },
			success: EnvironmentResource,
			error: GuardedArchiveErrors,
		})
			.annotate(OpenApi.Summary, "Archive an environment")
			.annotate(OpenApi.Description, "Archive an environment")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "environments",
				"x-forge-method-name": "archive",
				"x-checkfu-endpoint": { group: "environments", endpoint: "archive" },
				"x-checkfu-mcp": { name: "environments_archiveEnvironment" },
				"x-checkfu-idempotent": true,
				"x-checkfu-cli": {
					intQueryParams: { version: { min: 1, metavar: "N" } },
					versionFlag: "current-version",
				},
			}),
	)
	.add(
		HttpApiEndpoint.post("createRunnerKey", "/v1/environments/:environment_id/runner_key", {
			params: environmentParams,
			success: RunnerKeyCreated.pipe(HttpApiSchema.status(201)),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Create a runner key")
			.annotate(
				OpenApi.Description,
				"Create or rotate the runner key of a self_hosted environment and return it once. A new key replaces the previous one immediately.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "environments",
				"x-forge-method-name": "createRunnerKey",
				"x-checkfu-endpoint": { group: "environments", endpoint: "createRunnerKey" },
				"x-checkfu-mcp": { name: "environments_createRunnerKey" },
			}),
	)
	.add(
		HttpApiEndpoint.delete("deleteRunnerKey", "/v1/environments/:environment_id/runner_key", {
			params: environmentParams,
			success: EnvironmentResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Revoke a runner key")
			.annotate(
				OpenApi.Description,
				"Revoke the runner key of a self_hosted environment. Its runners stop authenticating at once.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "environments",
				"x-forge-method-name": "deleteRunnerKey",
				"x-checkfu-endpoint": { group: "environments", endpoint: "deleteRunnerKey" },
				"x-checkfu-mcp": { name: "environments_deleteRunnerKey" },
			}),
	)
	.annotate(OpenApi.Description, "Create and manage environments where agents run")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const RunnerId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
	description:
		"ID the runner picks for itself and keeps across restarts. A session's work goes to the runner that started its machine.",
})

const workItemParams = {
	...environmentParams,
	item_id: Schema.String.annotate({ description: "Work item ID" }),
}

const RunnerErrors = [...HandlerErrors, ERRORS[401], ERRORS[413]]
const RunnerBodyErrors = [...RunnerErrors, ERRORS[415]]

/** Request body schema for leasing queued work items from an environment runner endpoint. */
export const LeaseWorkBody = Schema.Struct({
	runner_id: RunnerId,
	capacity: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 })).annotate({
			description: "Most items to take at once (default 1)",
		}),
	),
	wait_seconds: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 25 })).annotate({
			description: "Seconds to wait for work before answering with no items (default 25)",
		}),
	),
	mounts: Schema.optionalKey(
		RunnerMounts.annotate({
			description:
				"Folders of this machine the runner gives every session, at /mnt/host/<name> (default none)",
		}),
	),
})

/** Response schema containing the batch of work items leased to a runner. */
export const WorkLease = Schema.Struct({
	type: Schema.Literal("work_lease"),
	items: Schema.Array(RunnerWorkItem),
})

/** Request body schema sent by a runner to extend leases on in-progress work items. */
export const WorkHeartbeatBody = Schema.Struct({
	runner_id: RunnerId,
	leased: Schema.Array(Schema.String).check(Schema.isMaxLength(256)).annotate({
		description: "IDs of the items this runner is still working on",
	}),
	stopping: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Whether this runner is stopping: a lease request it left waiting then takes no more work (default false)",
		}),
	),
})

/** Response schema listing leased work items that a runner must cancel or treat as expired. */
export const WorkHeartbeat = Schema.Struct({
	type: Schema.Literal("work_heartbeat"),
	cancel: Schema.Array(Schema.String).annotate({
		description: "Items Checkfu no longer waits for: stop them",
	}),
	expired: Schema.Array(Schema.String).annotate({
		description: "Items this runner no longer holds: their results will be refused",
	}),
})

/** Request body schema reporting inline output, spilled output, or an execution error for a work item. */
export const WorkResultBody = Schema.Union([
	Schema.Struct({
		runner_id: RunnerId,
		exit_code: Schema.Int,
		stdout: Schema.String,
		stderr: Schema.String,
	}),
	Schema.Struct({
		runner_id: RunnerId,
		exit_code: Schema.Int,
		stdout_file: Schema.String.annotate({
			description: "file_id the output endpoint returned for stdout over 1 MiB",
		}),
		stderr: Schema.String,
	}),
	Schema.Struct({
		runner_id: RunnerId,
		error: Schema.String.annotate({ description: "Why the runner could not do the work" }),
	}),
])

/** Response schema returned after uploading large stdout for a runner work item. */
export const WorkOutputStored = Schema.Struct({
	type: Schema.Literal("work_output"),
	item_id: Schema.String,
	file_id: Schema.String.annotate({ description: "Name this as stdout_file in the item's result" }),
	size: Schema.Int,
})

/** Response schema acknowledging acceptance of a runner work item result. */
export const WorkResultReceipt = Schema.Struct({
	type: Schema.Literal("work_result"),
	item_id: Schema.String,
	result: RunnerWorkResult,
})

/** The header naming the HTTP method of a request a runner relays for a session's machine. */
export const RELAY_METHOD_HEADER = "x-checkfu-relay-method"
/** The header naming the URL of a request a runner relays for a session's machine. */
export const RELAY_URL_HEADER = "x-checkfu-relay-url"

/** The origin a session's machine saves its workspace to; Checkfu serves it, for that session only. */
export const WORKSPACE_STORAGE_ORIGIN = "http://checkfu-storage.internal"

/** Whether a runner may relay a request to this URL: an https URL, or the session's workspace storage. */
export const isRelayUrl = (value: string): boolean => {
	const url = URL.parse(value)
	return url?.protocol === "https:" || url?.origin === WORKSPACE_STORAGE_ORIGIN
}

/** The methods a runner may relay for a session's machine. */
export const RelayMethod = Schema.Literals(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"])

const RelayUrl = Schema.String.check(
	Schema.isMaxLength(8192),
	Schema.makeFilter(isRelayUrl, {
		expected: `an https URL, or a URL on ${WORKSPACE_STORAGE_ORIGIN}`,
	}),
)

const runnerEndpoint = (name: string) => ({
	"x-forge-skip": true,
	"x-checkfu-endpoint": { group: "runner", endpoint: name },
})

const Runner = HttpApiGroup.make("runner")
	.add(
		HttpApiEndpoint.post("leaseWork", "/v1/environments/:environment_id/work/lease", {
			params: environmentParams,
			payload: LeaseWorkBody,
			success: WorkLease,
			error: RunnerBodyErrors,
		})
			.annotate(OpenApi.Summary, "Lease work")
			.annotate(
				OpenApi.Description,
				"Wait up to wait_seconds for machine work of a self_hosted environment and lease it. Authenticate with the environment's runner key. Each item is delivered at most once; heartbeat it until its result is sent.",
			)
			.annotate(OpenApi.Override, runnerEndpoint("leaseWork")),
	)
	.add(
		HttpApiEndpoint.post("heartbeatWork", "/v1/environments/:environment_id/work/heartbeat", {
			params: environmentParams,
			payload: WorkHeartbeatBody,
			success: WorkHeartbeat,
			error: RunnerBodyErrors,
		})
			.annotate(OpenApi.Summary, "Heartbeat leased work")
			.annotate(
				OpenApi.Description,
				"Keep this runner's leases alive. Send every 10 seconds; a lease without a heartbeat for 30 seconds is lost and its work fails.",
			)
			.annotate(OpenApi.Override, runnerEndpoint("heartbeatWork")),
	)
	.add(
		HttpApiEndpoint.post("reportWork", "/v1/environments/:environment_id/work/:item_id/result", {
			params: workItemParams,
			payload: WorkResultBody,
			success: WorkResultReceipt,
			error: RunnerBodyErrors,
		})
			.annotate(OpenApi.Summary, "Report a work result")
			.annotate(
				OpenApi.Description,
				"Send the result of a leased item. The first result wins and a repeat returns it; a result after the lease was lost is refused with 409. stdout and stderr together may be at most 1 MiB inline; upload a larger stdout to the item's output endpoint and name it as stdout_file.",
			)
			.annotate(OpenApi.Override, runnerEndpoint("reportWork")),
	)
	.add(
		HttpApiEndpoint.get("workInput", "/v1/environments/:environment_id/work/:item_id/stdin", {
			params: workItemParams,
			success: Schema.Uint8Array.pipe(
				HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
			),
			error: RunnerErrors,
		})
			.annotate(OpenApi.Summary, "Download a work item's input")
			.annotate(
				OpenApi.Description,
				"Download the stdin of a leased item whose stdin_file is set. Only the leased item's input is served; it expires an hour after the work was queued.",
			)
			.annotate(OpenApi.Override, runnerEndpoint("workInput")),
	)
	.add(
		HttpApiEndpoint.put("workOutput", "/v1/environments/:environment_id/work/:item_id/output", {
			params: workItemParams,
			payload: Schema.Uint8Array.pipe(
				HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
			),
			success: WorkOutputStored,
			error: RunnerErrors,
		})
			.annotate(OpenApi.Summary, "Upload a work item's output")
			.annotate(
				OpenApi.Description,
				`Upload the stdout of a leased item when it is over 1 MiB, as a raw body with Content-Length (at most ${MAX_WORK_BODY_BYTES / 1024 / 1024} MiB), then send the result with stdout_file set to the returned file_id. Repeating the same upload returns the same file_id.`,
			)
			.annotate(OpenApi.Override, runnerEndpoint("workOutput")),
	)
	.add(
		HttpApiEndpoint.post(
			"relayEgress",
			"/v1/environments/:environment_id/sessions/:session_id/egress",
			{
				params: { ...environmentParams, ...sessionParams },
				headers: {
					[RELAY_METHOD_HEADER]: RelayMethod.annotate({
						description: "Method of the machine's request",
					}),
					[RELAY_URL_HEADER]: RelayUrl.annotate({
						description: `URL of the machine's request: https, or ${WORKSPACE_STORAGE_ORIGIN} for its workspace storage`,
					}),
				},
				payload: Schema.Uint8Array.pipe(
					HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
				),
				success: HttpApiSchema.StreamUint8Array().annotate({
					description: "The destination's answer, with its status and headers",
				}),
				error: RunnerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Relay a machine's request")
			.annotate(
				OpenApi.Description,
				`Send one request of a session's machine on this self_hosted environment out through Checkfu, which applies the environment's allowed hosts and adds the session's repository and machine credentials as it does for a Checkfu-hosted machine. Credentials never reach the runner. A URL on ${WORKSPACE_STORAGE_ORIGIN} reaches the session's own workspace storage, where the machine saves its workspace as commits. The body is the machine's request body; the answer is the destination's, status and headers included.`,
			)
			.annotate(OpenApi.Override, runnerEndpoint("relayEgress")),
	)
	.annotate(
		OpenApi.Description,
		"Endpoints a self_hosted environment's runner polls for machine work, authenticated by that environment's runner key",
	)
	.middleware(WorkBodyLimit)
	.middleware(RunnerAuthentication)

const SessionMetadataFilter = Schema.String.check(
	Schema.isMaxLength(2 * (MAX_METADATA_KEY_LENGTH + MAX_METADATA_VALUE_LENGTH) + 1),
	Schema.makeFilter((pair: string) => pair.indexOf("=") > 0, {
		expected: "a metadata pair written key=value",
	}),
)

/** A coding task runs once, as the first turn of the returned session. */
export const CodingTaskInput = Schema.Struct({
	source_task: Schema.optionalKey(
		SessionId.annotate({
			description:
				"Start from a prior task's saved checkout before its first turn, including environment setup. Use the same workspace, agent, cloud environment, repository and checkout. Supply credentials again.",
		}),
	),
	agent: ResourceId.annotate({ description: "Agent ID for the coding task" }),
	environment_id: CreateSessionBody.fields.environment_id,
	repository: GitHubRepositoryParams.fields.url,
	checkout: GitHubRepositoryParams.fields.checkout,
	task: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isMaxLength(32_000),
		isNotBlank("Task"),
	).annotate({ description: "Change to make and how to check it" }),
	mode: Schema.Literals(["patch", "pr"]).annotate({
		description:
			"Use patch for read-only repository access or pr to authorize the agent to push its branch and open a pull request",
	}),
	budget_micro_usd: SessionModelSpendLimit.check(Schema.isGreaterThan(0)),
	credential: Schema.optionalKey(
		RepositoryTokenText.annotate({
			description: "Repository token for a private clone or pull request. Never returned.",
		}),
	),
})
const CodingTask = Schema.Struct({
	source_task: CodingTaskInput.fields.source_task,
	type: Schema.Literal("coding_task"),
	id: SessionId,
	branch: Schema.String,
	mode: CodingTaskInput.fields.mode,
	status: mayGrow(SessionRunStatus),
	artifacts: Schema.Literals(["pending", "available", "none"]).annotate({
		description:
			"Output capture follows the idle notification. Poll until available or none before requesting files.",
	}),
	head: Schema.NullOr(Schema.String),
	base: Schema.NullOr(Schema.String),
	summary: Schema.NullOr(Schema.String),
	tests_passed: Schema.NullOr(Schema.Boolean),
	pr_url: Schema.NullOr(Schema.String),
})
const Sessions = HttpApiGroup.make("sessions")
	.add(
		HttpApiEndpoint.post("delegateTask", "/v1/coding_tasks", {
			headers: IdempotencyHeaders,
			payload: CodingTaskInput,
			success: CodingTask.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Delegate a coding task")
			.annotate(
				OpenApi.Description,
				"Run one capped session on its own branch. Retry with Idempotency-Key. Subscribe to session.status_idled and session.status_terminated for signed notifications and check task status after a pause.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "codingTasks",
				"x-forge-method-name": "delegateTask",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "delegateTask" },
				"x-checkfu-mcp": { name: "delegate_task", destructive: true },
				"x-checkfu-cli": { groupDescription: "Delegate coding tasks and read their results" },
			}),
	)
	.add(
		HttpApiEndpoint.get("taskStatus", "/v1/coding_tasks/:session_id", {
			params: sessionParams,
			success: CodingTask,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Read a coding task")
			.annotate(
				OpenApi.Description,
				"Read the first run and its captured commit range. The agent reports tests and pull request URL. Missing evidence stays null.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "codingTasks",
				"x-forge-method-name": "taskStatus",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "taskStatus" },
				"x-checkfu-mcp": { name: "task_status" },
				"x-checkfu-cli": { groupDescription: "Delegate coding tasks and read their results" },
			}),
	)
	.add(
		HttpApiEndpoint.get("taskArtifacts", "/v1/coding_tasks/:session_id/artifacts", {
			params: sessionParams,
			query: {
				kind: Schema.Literals(["diff", "patch"]).annotate({
					description: "Choose diff for git apply or patch for git am",
				}),
			},
			success: Schema.Struct({ data: Schema.Array(FileResource) }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List coding task files")
			.annotate(
				OpenApi.Description,
				"Get the output file for the committed range. Download its content with the files API. An empty list means no matching file was saved.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "codingTasks",
				"x-forge-method-name": "taskArtifacts",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "taskArtifacts" },
				"x-checkfu-mcp": { name: "task_artifacts" },
				"x-checkfu-cli": { groupDescription: "Delegate coding tasks and read their results" },
			}),
	)

	.add(
		HttpApiEndpoint.post("create", "/v1/sessions", {
			headers: IdempotencyHeaders,
			payload: CreateSessionBody,
			success: SessionResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a session")
			.annotate(
				OpenApi.Description,
				`Create an agent instance in an environment. Include initial user messages to start work immediately, resources to give the agent GitHub repositories, files or memory stores, and vault_ids to let it use the credentials of a vault with its tools. The whole request body can contain up to ${MAX_SESSION_BODY_BYTES} UTF-8 bytes.`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "create" },
				"x-checkfu-mcp": { name: "sessions_createSession", destructive: false },
				"x-checkfu-cli": {
					groupDescription: "Create, fork, compact, archive and delete sessions",
					textOrObjectFields: ["agent"],
					repeatArrayField: {
						field: "initial_events",
						flag: "initial-event",
						description: `Initial user message as JSON, YAML, or @file (up to ${MAX_SESSION_INITIAL_EVENTS} messages and ${MAX_SESSION_INITIAL_MESSAGES_BYTES} encoded bytes total)`,
					},
					examples: [
						{
							command: "checkfu sessions create --agent agent_123 --environment-id env_456",
							description: "Create a session using the latest agent version",
						},
						{
							command: [
								"printf '%s\\n' 'resources:' \\",
								"    '  - { type: file, file_id: file_123 }' \\",
								"    '  - { type: skill, artifact_id: art_123, version: 1 }' \\",
								"    '  - { type: github_repository, url: https://github.com/example/project, access: read_only }' |",
								"    checkfu sessions create --agent agent_123 --environment-id env_456",
							].join("\n"),
							description:
								"Mount an uploaded file, a pinned Skill, and a read-only public repository",
						},
					],
				},
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/sessions", {
			query: {
				...resourceListQuery,
				page: Schema.optionalKey(
					ResourceListCursor.annotate({
						description:
							"Opaque cursor from a previous response's next_page or prev_page. Omit order or keep the cursor's order. Date filters must still include the cursor position.",
					}),
				),
				order: Schema.optionalKey(
					Schema.Literals(["asc", "desc"]).annotate({
						description:
							"Sort by creation time, asc for oldest first or desc for newest first (default).",
					}),
				),
				agent_id: Schema.optionalKey(
					ResourceId.annotate({ description: "Only sessions created with this agent" }),
				),
				agent_version: Schema.optionalKey(SessionAgentVersionFromString),
				key: Schema.optionalKey(
					SessionKey.annotate({
						description:
							"Only the session created with this key. Cannot be combined with another filter except include_archived.",
					}),
				),
				title: Schema.optionalKey(
					SessionTitle.annotate({
						description:
							"Match a literal part of the session title, ignoring case and surrounding whitespace.",
					}),
				),
				automation_id: Schema.optionalKey(
					AutomationId.annotate({ description: "Only sessions created by this automation." }),
				),
				memory_store_id: Schema.optionalKey(
					MemoryStoreId.annotate({ description: "Only sessions that mount this memory store." }),
				),
				vault_id: Schema.optionalKey(
					VaultId.annotate({ description: "Only sessions created with this vault in vault_ids." }),
				),
				statuses: Schema.optionalKey(
					Schema.NonEmptyArray(SessionStatus).check(Schema.isMaxLength(12)).annotate({
						description:
							"Only sessions in any of these statuses. Repeat to include more than one status.",
					}),
				),
				requires_action: Schema.optionalKey(
					booleanQuery("Filter by whether a turn is waiting for a tool approval or result."),
				),
				metadata: Schema.optionalKey(
					Schema.NonEmptyArray(SessionMetadataFilter)
						.check(Schema.isMaxLength(MAX_METADATA_PAIRS))
						.annotate({
							description:
								"Only sessions whose metadata holds this pair, written key=value and split at the first =. Repeat to require more than one pair.",
						}),
				),
				"created_at[gt]": sessionCreationBound("Only sessions created after this time."),
				"created_at[gte]": sessionCreationBound("Only sessions created at or after this time."),
				"created_at[lt]": sessionCreationBound("Only sessions created before this time."),
				"created_at[lte]": sessionCreationBound("Only sessions created at or before this time."),
			},
			success: ListSessionsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List sessions")
			.annotate(
				OpenApi.Description,
				"List sessions in creation order, newest first by default. requires_action=true lists those waiting for an approval or a tool result. Archived sessions are left out unless include_archived is true.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "list" },
				"x-checkfu-mcp": { name: "sessions_listSessions" },
				"x-checkfu-cli": {
					intQueryParams: {
						...resourceListCli.intQueryParams,
						agent_version: { min: 1, metavar: "N" },
					},
					repeatArrayField: [
						{ field: "statuses", flag: "status" },
						{ field: "metadata", flag: "metadata" },
					],
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/sessions/:session_id", {
			params: sessionParams,
			success: SessionResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a session")
			.annotate(OpenApi.Description, "Retrieve a session by ID")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "get" },
				"x-checkfu-mcp": { name: "sessions_getSession" },
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/sessions/:session_id", {
			params: sessionParams,
			payload: UpdateSessionBody,
			success: UpdatedSessionResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update a session")
			.annotate(
				OpenApi.Description,
				"Change a session's title, metadata, model spend limit, MCP servers or tools, or move it to another version of its Agent; the fields left out keep their values. A title, metadata or spend limit change leaves a running turn undisturbed. MCP servers, tools and their credentials change only while no turn runs, and the next turn uses them; a running session answers 409. The Agent version changes only while no turn runs or waits for an answer, and otherwise answers 409. A session of an eval run, an Automation run or a parent session keeps its Agent version and answers 409; a fork of it can change. An archived session can't be updated, and an ended session's spend limit, Agent version, MCP servers and tools can't be changed.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "update" },
				"x-checkfu-mcp": { name: "sessions_updateSession" },
			}),
	)
	.add(
		HttpApiEndpoint.post("selectRuntime", "/v1/sessions/:session_id/runtime", {
			params: sessionParams,
			payload: Schema.Struct({
				model: Schema.Union([NonEmptyString, AgentModel]).annotate({
					description: "Model for future turns: a model ID string or an object with an ID.",
				}),
			}),
			success: SessionResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Select a session runtime")
			.annotate(
				OpenApi.Description,
				"Change the model a session uses, from its next turn on. The Session must be idle with no unanswered tool actions. Its Agent version, mounts, and published messages stay available.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "selectRuntime",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "selectRuntime" },
				"x-checkfu-mcp": { name: "sessions_selectRuntime" },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("createToken", "/v1/sessions/:session_id/token", {
			params: sessionParams,
			payload: CreateSessionTokenBody,
			success: SessionTokenResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotateMerge(omittableBody)
			.annotate(OpenApi.Summary, "Mint a scoped session token")
			.annotate(
				OpenApi.Description,
				"Mint a short-lived browser-safe ses_tok_ bearer token restricted to this session and scope set. It works only on this session's event, stream, run and process endpoints: events:read lists and streams events and reads runs, events:write sends messages, interrupts and answers to ask_user questions and starts runs, actions:respond answers tool confirmations, custom tool results and ask_user questions, and processes:write lists, starts, reads and stops processes on the session's machine. With actor, everything it sends is for that person; without, it can name no one. It cannot send system.message events.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "createToken",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "createToken" },
				"x-checkfu-mcp": { name: "sessions_createToken", destructive: false },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("revokeTokens", "/v1/sessions/:session_id/token/revoke", {
			params: sessionParams,
			success: SessionTokenRevocationResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Revoke a session's tokens")
			.annotate(
				OpenApi.Description,
				"Make every ses_tok_ token minted for this session before the call answer 401 at once, before it expires. A token minted after the call works. Only an API key can revoke: a session token cannot call this endpoint.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "revokeTokens",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "revokeTokens" },
				"x-checkfu-mcp": { name: "sessions_revokeTokens", destructive: true },
			}),
	)
	.add(
		HttpApiEndpoint.post("createBrowserLiveView", "/v1/sessions/:session_id/browser/live_view", {
			params: sessionParams,
			success: SessionBrowserLiveViewResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Get a live view link for a session's browser")
			.annotate(
				OpenApi.Description,
				"Mint a short-lived link a person opens to watch or use the tab the agent is on. Use it while a request_browser_handoff waits. The link is a bearer credential with a connect window of a few minutes: ask again instead of storing it. Returns 409 when the session has no open page.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.browser",
				"x-forge-method-name": "createLiveView",
				"x-checkfu-cli": { groupDescription: "Open a live view of a session's browser" },
				"x-checkfu-endpoint": { group: "sessions", endpoint: "createBrowserLiveView" },
				"x-checkfu-mcp": { name: "sessions_createBrowserLiveView", destructive: false },
			}),
	)
	.add(
		HttpApiEndpoint.post("createRun", "/v1/sessions/:session_id/runs", {
			params: sessionParams,
			headers: IdempotencyHeaders,
			payload: CreateSessionRunBody,
			success: SessionRunResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a session run")
			.annotate(
				OpenApi.Description,
				"Send a prompt to the session and return the run that answers it. With wait, the request is held until the run settles or the wait times out. With verify, a command runs in the session's machine after the final reply, and its result is the run's verification. Repeating the request with the same Idempotency-Key returns the same run.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.runs",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "createRun" },
				"x-checkfu-mcp": { name: "sessions_createRun", destructive: false },
				"x-checkfu-cli": {
					groupDescription: "Create, retrieve, and list session runs",
				},
			})
			.annotate(SessionTokenAccess, ["events:write"])
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("createStatelessRun", "/v1/runs", {
			headers: IdempotencyHeaders,
			payload: CreateStatelessRunBody,
			success: SessionRunResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Run a prompt without keeping a session")
			.annotate(
				OpenApi.Description,
				"Run one prompt on a session made for this request, wait for the run to settle, and return it with its reply and, with output_schema, its parsed output. The session is deleted when the request ends, so the run cannot be read again; its model usage stays recorded against the workspace. A run still going after timeout_ms is stopped, and its error has type timeout. With an Idempotency-Key, the answer is kept for about 24 hours, its reply and parsed output included: a repeat gets it instead of a second paid run, and waits for a run still going. An answer above 128 KiB is not kept, and its repeat gets a 409. Without a key nothing is kept. The TypeScript client sends a key by itself unless it is made with autoIdempotencyKey: false. While the workspace runs max_running_sessions sessions the request is refused with 429, also when limits.when_full is queue. An agent with replies_only set runs without a machine or file tools.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "runs",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "createStatelessRun" },
				"x-checkfu-mcp": { name: "runs_create", destructive: false },
				"x-checkfu-cli": {
					groupDescription: "List workspace runs or run a prompt without keeping a session",
				},
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("importHistory", "/v1/sessions/:session_id/import-history", {
			params: sessionParams,
			payload: ImportSessionHistoryBody,
			success: SessionHistoryImportResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Import session history")
			.annotate(
				OpenApi.Description,
				`Bring an existing conversation into a session that has no turn yet. The messages are written as user.message and agent.message events marked imported, at their original times, and all stay readable. The agent's next turn continues from the newest of them, about 80,000 characters with the summary, and fewer in a script that takes several bytes a character; give a summary to tell the agent what came before. A large conversation is imported ${MAX_IMPORTED_MESSAGES_PER_CALL} messages a call: the first with append false, each next with append true and the cursor the previous call answered. Repeating a call returns its first answer without importing twice; a call that contradicts what was imported, or comes after the session's first turn, is refused with 409.`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "importHistory",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "importHistory" },
				"x-checkfu-mcp": { name: "sessions_importHistory", destructive: false },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("messageAgent", "/v1/agents/:agent_id/message", {
			params: { agent_id: ResourceId },
			headers: IdempotencyHeaders,
			payload: MessageAgentBody,
			success: AgentMessageResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Message an agent")
			.annotate(
				OpenApi.Description,
				"Send one message to an agent and return its answer. The session is the one key holds for this agent, or a new one in the workspace's default environment. With wait (the default), the request is held until the run settles, the agent asks for a confirmation or a custom tool result, or the wait times out. A repeat with the same Idempotency-Key sends nothing again: it waits for the first message's run and returns it as it is then. With a key, that holds within the conversation: once its session is archived or deleted, a repeat sends the message again, in the new conversation. The TypeScript client sends a key by itself unless it is made with autoIdempotencyKey: false.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "message",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "messageAgent" },
				"x-checkfu-mcp": { name: "agents_message", destructive: false },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("suggestEvalCases", "/v1/agents/:agent_id/eval_suggestions", {
			params: agentParams,
			success: EvalSuggestions,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Suggest eval cases from an agent's runs")
			.annotate(
				OpenApi.Description,
				"Suggest up to ten eval cases from the agent's runs of the last seven days, by fixed rules and without a model: the messages of failed runs, and the newest message of each common shape among completed runs, with its reply as the expected one. The answer holds a set ready to create.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "suggestEvalCases",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "suggestEvalCases" },
				"x-checkfu-mcp": { name: "agents_suggestEvalCases" },
			}),
	)
	.add(
		HttpApiEndpoint.get("suggestInstructions", "/v1/agents/:agent_id/instruction_suggestions", {
			params: agentParams,
			query: {
				eval_set_id: Schema.optionalKey(
					EvalSetId.annotate({ description: "Show how each change did on this eval set." }),
				),
			},
			success: InstructionSuggestions,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Suggest instruction changes for an agent's open issues")
			.annotate(
				OpenApi.Description,
				"Suggest one change to the agent's instructions for each open failure issue whose error type an instruction can help with (prompt_too_long, empty_model_reply, model_request_timeout). With eval_set_id, each change shows its newest run of that set beside the run with the current instructions, the best first. Grading a run needs `sessions:write`; its stored results can be read with `sessions:read`.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "suggestInstructions",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "suggestInstructions" },
				"x-checkfu-mcp": { name: "agents_suggestInstructions" },
			}),
	)
	.add(
		HttpApiEndpoint.post(
			"testInstructionSuggestions",
			"/v1/agents/:agent_id/instruction_suggestions/test",
			{
				params: agentParams,
				payload: TestInstructionSuggestionsBody,
				success: InstructionSuggestions.pipe(HttpApiSchema.status(202)),
				error: BodyErrors,
			},
		)
			.annotate(OpenApi.Summary, "Test an agent's suggested instruction changes")
			.annotate(
				OpenApi.Description,
				"Run the eval set against the agent's current version once with its own instructions and once with each suggested change, without saving a version, unless such a run already exists. Read the results with GET /v1/agents/{agent_id}/instruction_suggestions?eval_set_id=.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "agents",
				"x-forge-method-name": "testInstructionSuggestions",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "testInstructionSuggestions" },
				"x-checkfu-mcp": { name: "agents_testInstructionSuggestions", destructive: false },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("createEvalSet", "/v1/eval_sets", {
			payload: CreateEvalSetBody,
			success: EvalSetResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create an eval set")
			.annotate(
				OpenApi.Description,
				"Create a set of test cases, such as questions, to run against an agent version, with the graders each reply is checked by. The set starts at version 1.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "evalSets",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "createEvalSet" },
				"x-checkfu-mcp": { name: "evalSets_create", destructive: false },
				"x-checkfu-cli": { groupDescription: "Sets of cases to test an agent version with" },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("listEvalSets", "/v1/eval_sets", {
			query: {
				page: Schema.optionalKey(ResourceListCursor),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: listResponse(EvalSetSummary),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List eval sets")
			.annotate(
				OpenApi.Description,
				"List the workspace's eval sets, newest first. Continue with next_page until it is null.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "evalSets",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listEvalSets" },
				"x-checkfu-mcp": { name: "evalSets_list" },
				"x-checkfu-cli": { intQueryParams: { limit: { min: 1, max: 100, metavar: "N" } } },
			}),
	)
	.add(
		HttpApiEndpoint.get("getEvalSet", "/v1/eval_sets/:eval_set_id", {
			params: { eval_set_id: EvalSetId },
			query: {
				version: Schema.optionalKey(
					positiveIntegerFromString("The version to read (default the latest)."),
				),
			},
			success: EvalSetResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Get an eval set")
			.annotate(
				OpenApi.Description,
				"Read an eval set's cases and graders, at its latest version or the one asked.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "evalSets",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "getEvalSet" },
				"x-checkfu-mcp": { name: "evalSets_retrieve" },
			}),
	)
	.add(
		HttpApiEndpoint.post("updateEvalSet", "/v1/eval_sets/:eval_set_id", {
			params: { eval_set_id: EvalSetId },
			payload: UpdateEvalSetBody,
			success: EvalSetResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Change an eval set")
			.annotate(
				OpenApi.Description,
				"Rename an eval set, or give it new cases or graders, which makes its next version. To add a case, send it with the cases the set has. Runs keep the version they ran.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "evalSets",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "updateEvalSet" },
				"x-checkfu-mcp": { name: "evalSets_update", destructive: false },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.delete("deleteEvalSet", "/v1/eval_sets/:eval_set_id", {
			params: { eval_set_id: EvalSetId },
			success: EvalSetDeleted,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete an eval set")
			.annotate(
				OpenApi.Description,
				"Delete an eval set with its versions, its runs and their results. The sessions its runs started stay until you delete them.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "evalSets",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "deleteEvalSet" },
				"x-checkfu-mcp": { name: "evalSets_delete" },
			}),
	)
	.add(
		HttpApiEndpoint.post("createEvalRun", "/v1/eval_runs", {
			headers: IdempotencyHeaders,
			payload: CreateEvalRunBody,
			success: EvalRunResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Run an eval set")
			.annotate(
				OpenApi.Description,
				"Score an agent on a set of test cases: run every case of an eval set version against one agent version, each in a session of its own pinned to that version. These sessions get no vault, so a tool that needs a credential from one fails. To try other instructions before you publish them, pass them as system. Cases wait in the workspace's admission queue for a running slot. Read the run to see its results as cases settle. Retry with the same Idempotency-Key within 24 hours to get the run the first request started, not a second paid one.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "evalRuns",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "createEvalRun" },
				"x-checkfu-mcp": { name: "evalRuns_create", destructive: false },
				"x-checkfu-cli": { groupDescription: "Runs of an eval set against an agent version" },
			}),
	)
	.add(
		HttpApiEndpoint.get("listEvalRuns", "/v1/eval_sets/:eval_set_id/runs", {
			params: { eval_set_id: EvalSetId },
			query: {
				page: Schema.optionalKey(ResourceListCursor),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: listResponse(EvalRunListItem),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List eval runs")
			.annotate(
				OpenApi.Description,
				"List the runs of one eval set, newest first, each with its totals once completed. Continue with next_page until it is null. Grading a run needs `sessions:write`; its stored results can be read with `sessions:read`.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "evalSets.runs",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listEvalRuns" },
				"x-checkfu-mcp": { name: "evalSets_listRuns" },
				"x-checkfu-cli": {
					groupDescription: "List the runs of one eval set",
					intQueryParams: { limit: { min: 1, max: 100, metavar: "N" } },
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("getEvalRun", "/v1/eval_runs/:eval_run_id", {
			params: { eval_run_id: EvalRunId },
			success: EvalRunResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Get an eval run")
			.annotate(
				OpenApi.Description,
				"Read an eval run: each case's grades, reply, latency and cost, and the run's totals. A case is graded once its run stops. Grading a run needs `sessions:write`; its stored results can be read with `sessions:read`.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "evalRuns",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "getEvalRun" },
				"x-checkfu-mcp": { name: "evalRuns_retrieve" },
			}),
	)
	.add(
		HttpApiEndpoint.get("compareEvalRuns", "/v1/eval_runs/:eval_run_id/compare", {
			params: { eval_run_id: EvalRunId },
			query: { with: EvalRunId.annotate({ description: "The other run of the same eval set." }) },
			success: EvalRunComparison,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Compare two eval runs")
			.annotate(
				OpenApi.Description,
				"See whether an agent got better or worse after a change. Puts two runs of the same eval set side by side: their totals, each case's verdict in both, and which passed more cases. Grading a run needs `sessions:write`; its stored results can be read with `sessions:read`.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "evalRuns",
				"x-forge-method-name": "compare",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "compareEvalRuns" },
				"x-checkfu-mcp": { name: "evalRuns_compare" },
			}),
	)
	.add(
		HttpApiEndpoint.get("listRuns", "/v1/sessions/:session_id/runs", {
			params: sessionParams,
			query: {
				page: Schema.optionalKey(EventListPage),
				limit: Schema.optionalKey(SessionRunLimitFromString),
				order: Schema.optionalKey(sortOrder),
				handed_off: Schema.optionalKey(
					booleanQuery(
						"true lists only the runs handed to a person through one of the agent's handoff_tools; false only the others.",
					),
				),
			},
			success: listResponse(SessionRunResource),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List session runs")
			.annotate(
				OpenApi.Description,
				"List a session's runs, one for each turn, oldest first by default, each with its status, why it stopped and the error that made it fail. Continue with next_page until it is null.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.runs",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listRuns" },
				"x-checkfu-mcp": { name: "sessions_listRuns" },
				"x-checkfu-cli": {
					intQueryParams: { limit: { min: 1, max: MAX_SESSION_RUN_PAGE_SIZE, metavar: "N" } },
				},
			})
			.annotate(SessionTokenAccess, ["events:read"]),
	)
	.add(
		HttpApiEndpoint.get("listPeople", "/v1/people", {
			query: { limit: Schema.optionalKey(ListLimitFromString), page: Schema.optionalKey(NextPage) },
			success: listResponse(
				Schema.Struct({
					actor: RecordedActor,
					runs: NonNegativeInt,
					first_seen_at: Schema.DateTimeUtc,
					last_seen_at: Schema.DateTimeUtc,
				}),
			),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List people by actor")
			.annotate(
				OpenApi.Description,
				"List the people who use the workspace's agents: its distinct actor labels, in actor order. Counts and first and last completion times cover retained settled runs (90 days). Unnamed runs are omitted. Labels are supplied per turn and do not establish session ownership.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "people",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listPeople" },
				"x-checkfu-mcp": { name: "people_list" },
				"x-checkfu-cli": {
					groupDescription: "List the people named on settled runs",
					intQueryParams: { limit: { min: 1, max: 100, metavar: "N" } },
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("listRunIndex", "/v1/runs", {
			query: {
				order: Schema.optionalKey(sortOrder),
				from: timeBound(
					"Runs that finished at or after this RFC 3339 UTC time or date (its start in UTC).",
				),
				to: timeBound(
					"Runs that finished before this RFC 3339 UTC time or date (its start in UTC).",
				),
				session_id: Schema.optionalKey(
					SessionId.annotate({ description: "Only the runs of this session." }),
				),
				agent_id: Schema.optionalKey(
					AgentId.annotate({ description: "Only the runs of this agent." }),
				),
				agent_version: Schema.optionalKey(
					positiveIntegerFromString("Agent version as a positive integer"),
				),
				status: Schema.optionalKey(
					SessionRunStatus.annotate({
						description:
							"Only runs with this status: completed, stopped or failed. A run that is queued, running or waiting for an answer (requires_action) is not in this list; list the runs of its session to see it.",
					}),
				),
				stop_reason: Schema.optionalKey(
					Schema.String.annotate({
						description:
							"Only runs whose session.status_idle stop reason has this type, such as end_turn.",
					}),
				),
				error_type: Schema.optionalKey(
					Schema.String.annotate({
						description: "Only failed runs whose session.error has this type.",
					}),
				),
				actor: Schema.optionalKey(
					Schema.String.annotate({
						description:
							"Only the runs this person started: the actor their opening message named. The runs of subagents name no person; what they used is in GET /v1/usage with actor.",
					}),
				),
				handed_off: Schema.optionalKey(
					booleanQuery(
						"true lists only the runs handed to a person through one of their agent version's handoff_tools; false only the others.",
					),
				),
				group_by: Schema.optionalKey(
					RunIndexGroupBy.annotate({
						description:
							'Also return runs per "agent", "version", "status", "error_type", "actor" or "day". Grouped by actor, the groups are each person\'s runs and model cost.',
					}),
				),
				limit: Schema.optionalKey(ListLimitFromString),
				page: Schema.optionalKey(NextPage),
			},
			success: ListRunIndexResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List runs across sessions")
			.annotate(
				OpenApi.Description,
				"List the workspace's settled runs with what each cost, newest first by default, filtered by session, agent, version, status, stop reason, error type, actor and time. A run is listed within seconds of its turn's end and kept for 90 days. Use order=asc for the earliest runs. With page, keep its order or omit order. For why one failed, read error at GET /v1/sessions/{session_id}/runs/{run_id}. With group_by, also return counts, cost and latency per group.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "runs",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listRunIndex" },
				"x-checkfu-mcp": { name: "runs_list" },
				"x-checkfu-cli": {
					intQueryParams: { limit: { min: 1, max: 100, metavar: "N" } },
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("listIssues", "/v1/issues", {
			query: {
				agent_id: Schema.optionalKey(
					AgentId.annotate({ description: "Only the issues of this agent." }),
				),
				agent_version: Schema.optionalKey(
					positiveIntegerFromString("Agent version as a positive integer"),
				),
				status: Schema.optionalKey(IssueStatus),
				limit: Schema.optionalKey(ListLimitFromString),
				page: Schema.optionalKey(NextPage),
			},
			success: ListIssuesResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List failure issues")
			.annotate(
				OpenApi.Description,
				"List the workspace's failure issues, newest failure first. An issue opens for an agent version and error type once that version's runs fail with that error three times within a day.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "issues",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listIssues" },
				"x-checkfu-mcp": { name: "issues_list" },
				"x-checkfu-cli": {
					groupDescription: "List failure issues and mark them resolved or ignored",
					intQueryParams: { limit: { min: 1, max: 100, metavar: "N" } },
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("retrieveIssue", "/v1/issues/:issue_id", {
			params: { issue_id: IssueId },
			success: IssueResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a failure issue")
			.annotate(
				OpenApi.Description,
				"Retrieve one failure issue with its count, first and last failure, and newest example runs.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "issues",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "retrieveIssue" },
				"x-checkfu-mcp": { name: "issues_retrieve" },
			}),
	)
	.add(
		HttpApiEndpoint.post("updateIssue", "/v1/issues/:issue_id", {
			params: { issue_id: IssueId },
			payload: UpdateIssueBody,
			success: IssueResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update a failure issue")
			.annotate(
				OpenApi.Description,
				"Mark a failure issue open, resolved or ignored, with a resolution note. A resolved issue opens again at its next failure; an ignored one stays ignored.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "issues",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "updateIssue" },
				"x-checkfu-mcp": { name: "issues_update", destructive: false },
			}),
	)
	.add(
		HttpApiEndpoint.get("listInputs", "/v1/sessions/:session_id/inputs", {
			params: sessionParams,
			success: listResponse(SessionQueuedInput),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List queued messages")
			.annotate(
				OpenApi.Description,
				`List the messages waiting behind the session's running turn, in the order they are read, with the turn each joins, then the messages scheduled for later, soonest first, with their scheduled_for. At most ${MAX_PENDING_USER_MESSAGES} wait behind a turn; one more is refused with 429 session_queue_full. At most ${MAX_SCHEDULED_USER_MESSAGES} are scheduled.`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.inputs",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listInputs" },
				"x-checkfu-mcp": { name: "sessions_listInputs" },
				"x-checkfu-cli": { groupDescription: "List the messages waiting behind a session's turn" },
			})
			.annotate(SessionTokenAccess, ["events:read"]),
	)
	.add(
		HttpApiEndpoint.delete("cancelInput", "/v1/sessions/:session_id/inputs/:input_id", {
			params: {
				...sessionParams,
				input_id: Schema.String.annotate({
					description: "The ID of the queued message's user.message event",
				}),
			},
			success: SessionQueuedInputCancelled,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Cancel a queued message")
			.annotate(
				OpenApi.Description,
				"Take back a message waiting behind the session's running turn, or one scheduled for later: it never joins a turn, and a waiting message's user.message event is removed from the session's events. Taking back a repeating message stops it: it is not sent again. Answers 404 once the message joined a turn.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.inputs",
				"x-forge-method-name": "cancel",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "cancelInput" },
				"x-checkfu-mcp": { name: "sessions_cancelInput", destructive: true },
			}),
	)
	.add(
		HttpApiEndpoint.post("steerInput", "/v1/sessions/:session_id/inputs/:input_id/steer", {
			params: {
				...sessionParams,
				input_id: Schema.String.annotate({
					description: "The ID of the queued message's user.message event",
				}),
			},
			success: SessionQueuedInputSteered,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Steer the running turn with a queued message")
			.annotate(
				OpenApi.Description,
				"Hand a message waiting behind the session's running turn to that turn, which reads it before its next model call, as if it was sent with while_running steer. It leaves the turn it waited for, keeps its sender, and the other waiting messages keep their turns. No other message is given a turn number it leaves empty, and that turn's run ID reads as the run that holds the message. If the session restarts during the hand-over, the message may be read twice, never lost. Answers 409, and the message stays queued, when no running turn can still read it, when the running turn is another actor's, or when the message has images or its run set output_schema, verify or a spend limit. Answers 404 once the message joined a turn, and for a message scheduled for later.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.inputs",
				"x-forge-method-name": "steer",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "steerInput" },
				"x-checkfu-mcp": { name: "sessions_steerInput", destructive: false },
			}),
	)
	.add(
		HttpApiEndpoint.get("getRun", "/v1/sessions/:session_id/runs/:run_id", {
			params: {
				...sessionParams,
				run_id: Schema.String.annotate({ description: "Session run ID" }),
			},
			success: SessionRunResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a session run")
			.annotate(
				OpenApi.Description,
				"Retrieve one run of a session: its status, the agent's last message, why it stopped, the error that made it fail, the tokens it used and the tool calls it made. The run ID of a message that was handed to the running turn answers with the run that holds the message.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.runs",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "getRun" },
				"x-checkfu-mcp": { name: "sessions_getRun" },
			})
			.annotate(SessionTokenAccess, ["events:read"]),
	)
	.add(
		HttpApiEndpoint.get("getRunDiff", "/v1/sessions/:session_id/runs/:run_id/diff", {
			params: {
				...sessionParams,
				run_id: Schema.String.annotate({ description: "Session run ID" }),
			},
			success: SessionRunDiffResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a session run's diff")
			.annotate(
				OpenApi.Description,
				"Retrieve what one run changed in the session's workspace: the files it added, changed or deleted, and a unified diff of the text files. The workspace is saved when a run stops, with the files its tools wrote whether or not the session's machine started, so a running run reports no changes. Dependency directories the machine keeps outside its saved files, such as node_modules, are not compared.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.runs",
				"x-forge-method-name": "diff",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "getRunDiff" },
				"x-checkfu-mcp": { name: "sessions_getRunDiff" },
			})
			.annotate(SessionTokenAccess, ["events:read"]),
		HttpApiEndpoint.get("listWorkspaceFiles", "/v1/sessions/:session_id/workspace/files", {
			params: sessionParams,
			query: {
				path: Schema.optionalKey(
					WorkspacePath.annotate({
						description: "Absolute path of the directory to list. Defaults to /.",
					}),
				),
				page: Schema.optionalKey(
					Schema.String.annotate({
						description: "Opaque pagination cursor from the previous response's next_page.",
					}),
				),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: listResponse(SessionWorkspaceEntry),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List a session's workspace files")
			.annotate(
				OpenApi.Description,
				"List the files and directories directly inside one directory of the session's saved workspace, by name. Continue with next_page until it is null. A path that is not a saved directory answers 404. The workspace is saved after each command the session's machine runs and when a run stops, so this reads the latest save, not files a running command is still writing. Files written before the machine starts are saved when the run stops. Dependency directories the machine keeps outside its saved files, such as node_modules, are not included.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.workspace",
				"x-forge-method-name": "listFiles",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listWorkspaceFiles" },
				"x-checkfu-mcp": { name: "sessions_listWorkspaceFiles" },
				"x-checkfu-cli": {
					groupDescription:
						"Read, search, write, move, delete and restore the files a session saved in its workspace",
					intQueryParams: { limit: { min: 1, max: 100, metavar: "N" } },
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("getWorkspaceFile", "/v1/sessions/:session_id/workspace/files/content", {
			params: sessionParams,
			query: {
				path: WorkspacePath.annotate({ description: "Absolute path of the file to read" }),
				at_commit: WorkspaceCommitQuery,
			},
			success: SessionWorkspaceFile,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Read a session's workspace file")
			.annotate(
				OpenApi.Description,
				`Read one file of the session's saved workspace, up to ${MAX_WORKSPACE_FILE_CONTENT_BYTES} bytes; a larger file answers 400, and downloads whole or by range from /v1/sessions/{session_id}/workspace/files/raw. Pass at_commit to read the file as it was at an earlier commit. Text comes as utf8 and anything else as base64. A symbolic link reads as its target path. The workspace is saved after each command the session's machine runs and when a run stops, so this reads the latest save, not files a running command is still writing. Files written before the machine starts are saved when the run stops. Dependency directories the machine keeps outside its saved files, such as node_modules, are not included.`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.workspace",
				"x-forge-method-name": "readFile",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "getWorkspaceFile" },
				"x-checkfu-mcp": { name: "sessions_getWorkspaceFile" },
			}),
	)
	.add(
		HttpApiEndpoint.post("writeWorkspaceFile", "/v1/sessions/:session_id/workspace/files", {
			params: sessionParams,
			payload: WriteWorkspaceFileBody,
			success: SessionWorkspaceFileWritten,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Write a file into a session's workspace")
			.annotate(
				OpenApi.Description,
				`Write one file, up to ${MAX_WORKSPACE_WRITE_BYTES} bytes, into the session's workspace and save it as a commit, so the agent's next command sees it and the commit log lists it. A write while a run is going waits up to 30 seconds for the run to stop, then answers 409. Folders on the way are made. A path outside /workspace answers 400.`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.workspace",
				"x-forge-method-name": "writeFile",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "writeWorkspaceFile" },
				"x-checkfu-mcp": { name: "sessions_writeWorkspaceFile", destructive: true },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.delete("deleteWorkspaceFile", "/v1/sessions/:session_id/workspace/files", {
			params: sessionParams,
			query: {
				path: WorkspacePath.annotate({
					description: "Absolute path of the file, under /workspace",
				}),
				expected_commit: Schema.optionalKey(ExpectedCommit),
				expected_sha256: Schema.optionalKey(ExpectedSha256),
			},
			success: SessionWorkspaceFileDeleted,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete a file from a session's workspace")
			.annotate(
				OpenApi.Description,
				"Delete one file from the session's workspace and save the change as a commit, which restoring an earlier commit undoes. A folder answers 409, and a path the saved workspace does not have answers 404. A request while a run is going waits up to 30 seconds for the run to stop, then answers 409.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.workspace",
				"x-forge-method-name": "deleteFile",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "deleteWorkspaceFile" },
				"x-checkfu-mcp": { name: "sessions_deleteWorkspaceFile" },
			}),
	)
	.add(
		HttpApiEndpoint.post("moveWorkspaceFile", "/v1/sessions/:session_id/workspace/files/move", {
			params: sessionParams,
			payload: MoveWorkspaceFileBody,
			success: SessionWorkspaceFileMoved,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Move a file in a session's workspace")
			.annotate(
				OpenApi.Description,
				"Move or rename one file of the session's workspace and save the change as a commit. Folders on the way are made. A folder, or a path that already holds something, answers 409, and a file the saved workspace does not have answers 404. A request while a run is going waits up to 30 seconds for the run to stop, then answers 409.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.workspace",
				"x-forge-method-name": "moveFile",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "moveWorkspaceFile" },
				"x-checkfu-mcp": { name: "sessions_moveWorkspaceFile", destructive: true },
			}),
	)
	.add(
		HttpApiEndpoint.get("listProcesses", "/v1/sessions/:session_id/processes", {
			params: sessionParams,
			success: SessionProcessList,
			error: HandlerErrors,
		})
			.annotate(SessionTokenAccess, ["processes:write"])
			.annotate(OpenApi.Summary, "List a session's background processes")
			.annotate(
				OpenApi.Description,
				"List the background processes of the session's machine, those the agent started and those started here. Processes end when the machine sleeps, so the list of a sleeping machine is empty. Reading it does not wake the machine.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.processes",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listProcesses" },
				"x-checkfu-mcp": { name: "sessions_listProcesses" },
				"x-checkfu-cli": {
					groupDescription: "Start, read and stop the background processes of a session's machine",
				},
			}),
	)
	.add(
		HttpApiEndpoint.post("startProcess", "/v1/sessions/:session_id/processes", {
			params: sessionParams,
			payload: StartSessionProcessBody,
			success: SessionProcessStarted.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(SessionTokenAccess, ["processes:write"])
			.annotate(OpenApi.Summary, "Start a background process in a session's machine")
			.annotate(
				OpenApi.Description,
				"Run a command in the background in the session's machine without a turn, such as the project's own server, waking the machine if it sleeps. It has the agent's mounts, credentials and network rules, and the agent sees it in process_list. It outlives turns, and ends at max_seconds, when it is stopped, or when the machine sleeps. A session whose first turn has not started has no machine and answers 409.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.processes",
				"x-forge-method-name": "start",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "startProcess" },
				"x-checkfu-mcp": { name: "sessions_startProcess", destructive: true },
			}),
	)
	.add(
		HttpApiEndpoint.get(
			"readProcessOutput",
			"/v1/sessions/:session_id/processes/:process_id/output",
			{
				params: { ...sessionParams, process_id: ProcessId },
				query: {
					after: Schema.optionalKey(
						Schema.String.check(
							Schema.isPattern(/^\d{1,15}$/u, { expected: "a byte offset" }),
						).annotate({ description: "Read output from this byte on, 0 when omitted" }),
					),
				},
				success: SessionProcessOutput,
				error: HandlerErrors,
			},
		)
			.annotate(SessionTokenAccess, ["processes:write"])
			.annotate(OpenApi.Summary, "Read a background process's output")
			.annotate(
				OpenApi.Description,
				"Read a background process's output from a byte offset, and whether it still runs or how it exited. Poll with after set to the last answer's next. A process the machine no longer has answers 404.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.processes",
				"x-forge-method-name": "output",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "readProcessOutput" },
				"x-checkfu-mcp": { name: "sessions_readProcessOutput" },
			}),
	)
	.add(
		HttpApiEndpoint.post("stopProcess", "/v1/sessions/:session_id/processes/:process_id/stop", {
			params: { ...sessionParams, process_id: ProcessId },
			success: SessionProcessStopped,
			error: HandlerErrors,
		})
			.annotate(SessionTokenAccess, ["processes:write"])
			.annotate(OpenApi.Summary, "Stop a background process")
			.annotate(
				OpenApi.Description,
				"Stop a background process and the processes it started, and drop its output. A process the machine no longer has answers 404.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.processes",
				"x-forge-method-name": "stop",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "stopProcess" },
				"x-checkfu-mcp": { name: "sessions_stopProcess", destructive: true },
			}),
	)
	.add(
		HttpApiEndpoint.get("downloadWorkspaceFile", "/v1/sessions/:session_id/workspace/files/raw", {
			params: sessionParams,
			query: {
				path: WorkspacePath.annotate({ description: "Absolute path of the file to download" }),
				at_commit: WorkspaceCommitQuery,
			},
			success: RANGED_DOWNLOAD,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Download a session's workspace file")
			.annotate(
				OpenApi.Description,
				"Download one file of the session's saved workspace as bytes, of any size. Its ETag is the file's sha256. A single HTTP byte range returns 206. A range outside the file returns 416. A matching If-None-Match returns 304. If-Range falls back to the complete file when the validator does not match. Pass at_commit to download the file as it was at an earlier commit.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-skip": true,
				"x-checkfu-endpoint": { group: "sessions", endpoint: "downloadWorkspaceFile" },
			})
			.annotate(OpenApi.Transform, withDownloadAnswers),
	)
	.add(
		HttpApiEndpoint.get("searchWorkspace", "/v1/sessions/:session_id/workspace/search", {
			params: sessionParams,
			query: {
				query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).annotate({
					description: "Text to find, matched exactly and case-sensitively within a line",
				}),
				path: Schema.optionalKey(
					WorkspacePath.annotate({
						description: "Absolute path of a directory or file to search. Defaults to /.",
					}),
				),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: SessionWorkspaceSearch,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Search a session's workspace")
			.annotate(
				OpenApi.Description,
				"Find the lines of the session's saved text files that contain the query. One search reads a bounded number of bytes; truncated says when it stopped early, and a narrower path searches the rest. The workspace is saved after each command the session's machine runs and when a run stops, so this reads the latest save, not files a running command is still writing. Files written before the machine starts are saved when the run stops. Dependency directories the machine keeps outside its saved files, such as node_modules, are not included. Files inside a .git directory are skipped unless path is inside that directory.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.workspace",
				"x-forge-method-name": "search",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "searchWorkspace" },
				"x-checkfu-mcp": { name: "sessions_searchWorkspace" },
				"x-checkfu-cli": {
					intQueryParams: { limit: { min: 1, max: 100, metavar: "N" } },
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("listWorkspaceCommits", "/v1/sessions/:session_id/workspace/commits", {
			params: sessionParams,
			query: {
				page: Schema.optionalKey(
					Schema.String.annotate({
						description: "Opaque pagination cursor from the previous response's next_page.",
					}),
				),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: listResponse(SessionWorkspaceCommit),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List a session's workspace commits")
			.annotate(
				OpenApi.Description,
				"List the saves of the session's workspace, newest first. Each save is a commit of every saved file. A fork's history continues into the session it was forked from. Continue with next_page until it is null.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.workspace",
				"x-forge-method-name": "listCommits",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listWorkspaceCommits" },
				"x-checkfu-mcp": { name: "sessions_listWorkspaceCommits" },
				"x-checkfu-cli": {
					intQueryParams: { limit: { min: 1, max: 100, metavar: "N" } },
				},
			}),
		HttpApiEndpoint.post("restoreWorkspace", "/v1/sessions/:session_id/workspace/restore", {
			params: sessionParams,
			payload: RestoreSessionWorkspaceBody,
			success: SessionWorkspaceCommit,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Restore a session's workspace")
			.annotate(
				OpenApi.Description,
				"Put the session's saved files back to an earlier commit of its workspace. The session's machine is put to sleep first, which saves its current files, and the restore is saved as a new commit on top of them, so it can itself be undone; the response is that commit. The next run starts from the restored files. Dependency directories such as node_modules are kept as they were. A session with a run going answers 409, and a commit that is not in the session's workspace history answers 404.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.workspace",
				"x-forge-method-name": "restore",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "restoreWorkspace" },
				"x-checkfu-mcp": { name: "sessions_restoreWorkspace", destructive: true },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("fork", "/v1/sessions/:session_id/fork", {
			params: sessionParams,
			headers: IdempotencyHeaders,
			payload: ForkSessionBody,
			success: SessionResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotateMerge(omittableBody)
			.annotate(OpenApi.Summary, "Fork a session")
			.annotate(
				OpenApi.Description,
				"Copy a session into a new one that continues on its own, from its latest event or from an earlier one you name. An artifact mounted read_write is read_only in the fork when the source saved it after the fork's point, or in a turn that has not ended: the fork's files are older than the artifact, so a save could undo newer changes. To save, mount the artifact in a new session.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "fork",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "fork" },
				"x-checkfu-mcp": { name: "sessions_forkSession", destructive: false },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("replayTurn", "/v1/sessions/:session_id/replay", {
			params: sessionParams,
			payload: ReplaySessionTurnBody,
			success: SessionResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Replay a turn")
			.annotate(
				OpenApi.Description,
				"Fork the session just before the turn's message and send that message again. The model runs anew, but no tool runs: each tool call is answered with the result the same call got in the recorded turn, and a call the turn did not make gets an error. The fork carries replay_of_session_id and replay_of_turn metadata; read its runs and events to compare.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "replayTurn",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "replayTurn" },
				"x-checkfu-mcp": { name: "sessions_replayTurn", destructive: false },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("listCommands", "/v1/sessions/:session_id/commands", {
			params: sessionParams,
			success: SessionCommands,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List a session's commands and skills")
			.annotate(
				OpenApi.Description,
				"Build a command menu with the built-in context actions and the skills mounted by the session and its pinned agent version. POST to a built-in's route. For a skill, send a message such as 'Use the skill review to check this change.' The client handles the selection. Checkfu does not parse slash commands.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "listCommands",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listCommands" },
				"x-checkfu-mcp": { name: "sessions_listCommands" },
			}),
	)
	.add(
		HttpApiEndpoint.post("compact", "/v1/sessions/:session_id/compact", {
			params: sessionParams,
			headers: IdempotencyHeaders,
			payload: CompactSessionBody,
			success: SessionContextChanged,
			error: BodyErrors,
		})
			.annotateMerge(omittableBody)
			.annotate(OpenApi.Summary, "Compact a session's context")
			.annotate(
				OpenApi.Description,
				"Shorten a long conversation for the model: summarize the older part of its context now, keeping the recent part verbatim. The session's model writes the summary, and the request returns once it is in place, so the next turn starts from it. Refused with 409 while a turn runs or waits for an action. The summary is a model request charged to the session and to the workspace's budgets, and to no session run; refused with 429, naming the budget, when one is spent. When the model cannot write the summary, the answer is 409 and says why, or 503 when its provider may answer later. Every event stays readable. A repeat with the same Idempotency-Key within 24 hours gets the first result and pays for no second summary.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "compact",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "compact" },
				"x-checkfu-mcp": { name: "sessions_compact", destructive: false },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("resetContext", "/v1/sessions/:session_id/reset-context", {
			params: sessionParams,
			payload: ResetSessionContextBody,
			success: SessionContextChanged,
			error: BodyErrors,
		})
			.annotateMerge(omittableBody)
			.annotate(OpenApi.Summary, "Start a session's context over")
			.annotate(
				OpenApi.Description,
				"Start over with a clean context in the same session: the next turn sees only the summary given here, then its own message. Refused with 409 while a turn runs or waits for an action. Every event stays readable.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "resetContext",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "resetContext" },
				"x-checkfu-mcp": { name: "sessions_resetContext", destructive: true },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("archive", "/v1/sessions/:session_id/archive", {
			params: sessionParams,
			success: SessionResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Archive a session")
			.annotate(OpenApi.Description, "Archive a session")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "archive",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "archive" },
				"x-checkfu-mcp": { name: "sessions_archiveSession" },
				"x-checkfu-idempotent": true,
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/sessions/:session_id", {
			params: sessionParams,
			success: SessionDeleted,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete a session")
			.annotate(
				OpenApi.Description,
				"Delete a session and its event history. A running turn is stopped first. The session's ID is never reused, and reading or deleting it afterwards returns 404. Images sent as base64 in its messages are deleted too, unless something else uses their File. Files the session saved as outputs are kept; delete them through the files API. Subagent sessions it started, and theirs, are archived, not deleted; delete each by its own ID.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "delete" },
				"x-checkfu-mcp": { name: "sessions_deleteSession" },
			}),
	)
	.add(
		HttpApiEndpoint.post("sendEvents", "/v1/sessions/:session_id/events", {
			params: sessionParams,
			headers: IdempotencyHeaders,
			payload: SendSessionEventsBody,
			success: SendSessionEventsResponse,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Send session events")
			.annotate(
				OpenApi.Description,
				`Send a message to the agent, answer a question it asked with user.answer, or stop its work: a user.interrupt ends the running turn. To approve (allow) or deny a tool call that waits, send user.tool_confirmation; a user.message instead ends the wait and the call does not run. To schedule a message for later, give a user.message a scheduled_for time. To repeat a message, such as every hour or every day, give it repeat with a cron expression and a timezone. Send up to ${MAX_SESSION_EVENTS_PER_BATCH} events and ${MAX_EVENTS_BODY_BYTES} UTF-8 JSON bytes. After joining blocks with newlines, the text of each user message takes at most ${MAX_MESSAGE_TEXT_LENGTH} UTF-16 code units, and at least 1 when the message has no images.`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.events",
				"x-forge-method-name": "send",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "sendEvents" },
				"x-checkfu-mcp": { name: "sessions_sendSessionEvents" },
				"x-checkfu-cli": {
					groupDescription: "Send, list, and stream session events",
					repeatArrayField: {
						field: "events",
						flag: "event",
						description: `Event payload as JSON, YAML, or @file (repeatable, up to ${MAX_SESSION_EVENTS_PER_BATCH})`,
					},
					examples: [
						{
							command:
								'checkfu sessions:events send --session-id sess_123 --event \'{"type":"user.message","content":[{"type":"text","text":"Hello!"}]}\'',
							description: "Send a user message event",
						},
						{
							command:
								'checkfu sessions:events send --session-id sess_123 --event \'{"type":"user.interrupt"}\'',
							description: "Interrupt an active session turn",
						},
					],
				},
			})
			.annotate(SessionTokenAccess, ["events:write", "actions:respond"])
			.middleware(EventBatchBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("listEvents", "/v1/sessions/:session_id/events", {
			params: sessionParams,
			query: {
				page: Schema.optionalKey(EventListPage),
				limit: Schema.optionalKey(EventListLimitFromString),
				types: Schema.optionalKey(
					SessionEventTypes.annotate({ description: "Return events with one of these types." }),
				),
				include: SessionEventInclude,
				"created_at[gt]": EventTimestampBound,
				"created_at[gte]": EventTimestampBound,
				"created_at[lt]": EventTimestampBound,
				"created_at[lte]": EventTimestampBound,
				order: Schema.optionalKey(
					Schema.Literals(["asc", "desc"]).annotate({
						description: "Order of the persisted event sequence: asc or desc",
					}),
				),
			},
			success: ListSessionEventsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List session events")
			.annotate(
				OpenApi.Description,
				"List the persisted events of a session: the whole conversation, with what people wrote, what the agent did and answered, and each tool call. types=session.error lists what went wrong, such as a model provider that failed or a credential that a tool server refused; a run can complete in spite of a refused credential. Large events can make a page shorter than the requested limit. Continue with next_page until it is null.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.events",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listEvents" },
				"x-checkfu-mcp": { name: "sessions_listEvents" },
				"x-checkfu-cli": {
					repeatArrayField: { field: "types", flag: "type" },
					intQueryParams: {
						limit: { min: 1, max: 100, metavar: "N" },
					},
				},
			})
			.annotate(SessionTokenAccess, ["events:read"]),
	)
	.add(
		HttpApiEndpoint.get("streamEvents", "/v1/sessions/:session_id/events/stream", {
			params: sessionParams,
			query: {
				"event_deltas[]": Schema.optionalKey(SessionPreviewTypes),
				include: SessionEventInclude,
				after: Schema.optionalKey(
					Schema.String.annotate({
						description: "Resume stream strictly after this sequence number",
					}),
				),
			},
			success: [HttpApiSchema.StreamSse({ data: SessionStreamEvent }), HttpApiSchema.NoContent],
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Stream session events")
			.annotate(
				OpenApi.Description,
				"Follow a session's event stream over server-sent events (SSE) or upgrade to WebSocket for bidirectional application tool results. Pass after to resume from a sequence number.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.events",
				"x-forge-method-name": "stream",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "streamEvents" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					intQueryParams: {
						after: { min: 0, metavar: "SEQ" },
					},
					examples: [
						{
							command: "checkfu sessions:events stream --session-id sess_123",
							description: "Stream all events as JSONL",
						},
						{
							command:
								"checkfu sessions:events stream --session-id sess_123 --after 5 --transform '{seq,type}'",
							description: "Resume after sequence 5 and print each event's number and type",
						},
					],
				},
			})
			.annotate(SessionTokenAccess, ["events:read"]),
	)
	.add(
		HttpApiEndpoint.get("getOutputs", "/v1/sessions/:session_id/outputs", {
			params: sessionParams,
			success: SessionOutputsResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a session's outputs")
			.annotate(
				OpenApi.Description,
				"Retrieve the files an agent made and left in its session's outputs directory, as of the latest turn that recorded them. Download each saved file on its own. After a turn ends with end_turn, refusal, tool_limit, budget_reached, or budget_unavailable, the directory is saved file by file and the turn records saved or skipped, announced by the session.outputs_recorded webhook. The skipped list gives a reason for each skipped file or directory. To page through every file the session saved across all turns, list files with session_id.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.outputs",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "getOutputs" },
				"x-checkfu-mcp": { name: "sessions_getOutputs" },
				"x-checkfu-cli": {
					groupDescription: "Retrieve the files a session saved from its outputs directory",
					examples: [
						{
							command:
								'FILE_ID=$(checkfu sessions:outputs retrieve --session-id "$SESSION_ID" --transform files.0.id -r)\n  checkfu files download --file-id "$FILE_ID" --output ./report.txt',
							description: "Download the first file after the Session saves its outputs",
						},
					],
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("getUsage", "/v1/sessions/:session_id/usage", {
			params: sessionParams,
			success: SessionUsage,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve recorded model usage and cost")
			.annotate(
				OpenApi.Description,
				"Known model cost subtotal since recording began. Pending and unpriced requests are excluded; unknown cost is never treated as free. Earlier session usage is not repriced.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.usage",
				"x-forge-method-name": "retrieve",
				"x-checkfu-cli": { groupDescription: "Read a session's model usage and cost" },
				"x-checkfu-endpoint": { group: "sessions", endpoint: "getUsage" },
				"x-checkfu-mcp": { name: "sessions_getUsage" },
			}),
	)
	.add(
		HttpApiEndpoint.get("listUsageRequests", "/v1/sessions/:session_id/usage/requests", {
			params: sessionParams,
			query: {
				page: Schema.optionalKey(EventListPage),
				limit: Schema.optionalKey(ModelUsageLimitFromString),
				order: Schema.optionalKey(sortOrder),
			},
			success: Schema.Struct({
				data: Schema.Array(ModelRequestUsage),
				next_page: Schema.NullOr(Schema.String),
			}),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List recorded model requests")
			.annotate(
				OpenApi.Description,
				"Paginate each recorded model request and its immutable pricing snapshot. Pending requests and unreported usage remain explicit. This endpoint does not expose prompts, completions or credentials.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.usage.requests",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listUsageRequests" },
				"x-checkfu-mcp": { name: "sessions_listUsageRequests" },
				"x-checkfu-cli": {
					groupDescription: "List a session's model requests with their usage",
					intQueryParams: { limit: { min: 1, max: MAX_MODEL_USAGE_PAGE_SIZE, metavar: "N" } },
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("getTurnTrace", "/v1/sessions/:session_id/turns/:turn/trace", {
			params: sessionTurnParams,
			success: SessionTurnTrace,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a turn as a trace")
			.annotate(
				OpenApi.Description,
				"One turn as an OpenTelemetry trace in its JSON encoding, ready to send to a collector's /v1/traces. The turn is the root span; each model request is a span with its model, tokens and cost, and each tool call a span from its call to its result. The trace id is the same each time for the same session and turn. A span still open ends at the turn's latest event, with status unset.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.turns",
				"x-forge-method-name": "trace",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "getTurnTrace" },
				"x-checkfu-mcp": { name: "sessions_getTurnTrace" },
				"x-checkfu-cli": { groupDescription: "Read one turn of a session" },
			})
			.annotate(SessionTokenAccess, ["events:read"]),
	)
	.add(
		HttpApiEndpoint.get("listOutputHistory", "/v1/sessions/:session_id/outputs/history", {
			params: sessionParams,
			query: {
				page: Schema.optionalKey(EventListPage),
				limit: Schema.optionalKey(OutputHistoryLimitFromString),
				order: Schema.optionalKey(sortOrder),
			},
			success: Schema.Struct({
				data: Schema.Array(SessionOutputCapture),
				next_page: Schema.NullOr(Schema.String),
			}),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List a session's output history")
			.annotate(
				OpenApi.Description,
				"List every saved or skipped output capture, oldest first by default. A later capture never replaces an earlier capture's file identities. Deleted files are omitted. Continue with next_page until it is null.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.outputs",
				"x-forge-method-name": "history",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listOutputHistory" },
				"x-checkfu-mcp": { name: "sessions_listOutputHistory" },
				"x-checkfu-cli": {
					intQueryParams: { limit: { min: 1, max: MAX_OUTPUT_HISTORY_PAGE_SIZE, metavar: "N" } },
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("listResources", "/v1/sessions/:session_id/resources", {
			params: sessionParams,
			query: {
				limit: Schema.optionalKey(SessionResourceLimitFromString),
				page: Schema.optionalKey(
					ResourceId.annotate({
						description: "Opaque cursor from the previous response's next_page.",
					}),
				),
			},
			success: listResponse(SessionResourceItem),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List session resources")
			.annotate(
				OpenApi.Description,
				"List workspace mounts in the session's stored order. Omit limit to return all remaining mounts.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.resources",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "listResources" },
				"x-checkfu-mcp": { name: "sessions_listResources" },
				"x-checkfu-cli": {
					groupDescription: "List, add and remove session resources and rotate repository tokens",
				},
			}),
	)
	.add(
		HttpApiEndpoint.post("addResource", "/v1/sessions/:session_id/resources", {
			params: sessionParams,
			payload: FileMountParams,
			success: SessionResourceItem.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Add a file to a session")
			.annotate(
				OpenApi.Description,
				`Mount a file under ${FILE_MOUNT_ROOT} in a session that has not ended. It is readable from the agent's next tool call, and the agent is told about it from its next turn.`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.resources",
				"x-forge-method-name": "add",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "addResource" },
				"x-checkfu-mcp": { name: "sessions_addResource", destructive: false },
			}),
	)
	.add(
		HttpApiEndpoint.delete("deleteResource", "/v1/sessions/:session_id/resources/:resource_id", {
			params: sessionResourceParams,
			success: SessionResourceDeleted,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Remove a file from a session")
			.annotate(
				OpenApi.Description,
				"Unmount a file resource from a session that has not ended. The agent's next tool call no longer sees it. The file itself is kept.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.resources",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "deleteResource" },
				"x-checkfu-mcp": { name: "sessions_deleteResource" },
				"x-checkfu-idempotent": false,
			}),
	)
	.add(
		HttpApiEndpoint.get("getResource", "/v1/sessions/:session_id/resources/:resource_id", {
			params: sessionResourceParams,
			success: SessionResourceItem,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a session resource")
			.annotate(OpenApi.Description, "Retrieve one resource mounted in a session's workspace")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.resources",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "getResource" },
				"x-checkfu-mcp": { name: "sessions_getResource" },
			}),
	)
	.add(
		HttpApiEndpoint.post("updateResource", "/v1/sessions/:session_id/resources/:resource_id", {
			params: sessionResourceParams,
			payload: UpdateSessionResourceBody,
			success: SessionResourceItem,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Rotate a repository's token")
			.annotate(
				OpenApi.Description,
				"Replace the GitHub token a mounted repository clones and pushes with",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "sessions.resources",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "sessions", endpoint: "updateResource" },
				"x-checkfu-mcp": false,
			}),
	)
	.annotate(OpenApi.Description, "Run agents in sessions and follow their events")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const Automations = HttpApiGroup.make("automations")
	.add(
		HttpApiEndpoint.post("testAutomation", "/v1/automations/test", {
			payload: TestAutomationBody,
			success: AutomationTestResult,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Test an automation graph")
			.annotate(
				OpenApi.Description,
				"Try a workflow against a sample delivery without saving changes, opening a Session or calling workflow tools. If it stops at a tool, action shows the resolved arguments. Supply automation_id to let scripts without declared tools read the saved Automation state. Preview discards script writes. Decision questions in a full workflow Preview use the configured provider and incur its usual token charges. Supply step.node to preview only that step, with optional step.samples for earlier steps. Single-step Preview does not send requests or call models. For a selected Model step, model_prompt shows the rendered prompt. For a selected HTTP step or OpenAPI operation, http_request shows the rendered method, URL, header names and body before Vault credentials are applied. For each can show a selected item’s HTTP request or tool arguments with a one-based step.item.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "test",
				"x-checkfu-cli": {
					groupDescription: "Create, test, edit, publish, run and pause automations",
				},
				"x-checkfu-endpoint": { group: "automations", endpoint: "testAutomation" },
				"x-checkfu-mcp": { name: "automations_testAutomation", destructive: false },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("testTools", "/v1/automations/test_tools", {
			payload: Schema.Struct(automationGraphFields).check(Schema.makeFilter(definitionHostProblem)),
			success: AutomationToolReadiness,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Check an automation's MCP tools")
			.annotate(
				OpenApi.Description,
				"Look up the graph's MCP tools with their configured vault credentials and return problems by node. The check lists tools only and creates no run. OpenAPI operations are outside this check.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "testTools",
				"x-checkfu-endpoint": { group: "automations", endpoint: "testTools" },
				"x-checkfu-mcp": { name: "automations_testTools", readOnly: true },
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("create", "/v1/automations", {
			headers: IdempotencyHeaders,
			payload: CreateAutomationBody,
			success: AutomationResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create an automation")
			.annotate(
				OpenApi.Description,
				"Create an automation that runs an agent on a schedule, such as every hour, every day or each weekday morning, once at a set time, or by hand, and also on incoming integrations, on platform events, such as session.outputs_recorded when a session saves files, or by HTTP polling. The default workflow opens a session with the agent you name, in the environment_id you name. Supply start and nodes to build a custom workflow, whose steps can run in parallel. To keep a human in the loop, such as to ask a person for approval before a payment, put an approve node before that step. For decide nodes, wire yes, no and unsure for yes_no, the option names and unsure for choose, or pass, fail and unsure for score. Each decision may also wire error. The Idempotency-Key header is optional: resending a create with the same key returns the automation the first request created, so a lost response never leaves a second schedule running. Without a key, each request creates a new automation.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "automations", endpoint: "create" },
				"x-checkfu-mcp": { name: "automations_createAutomation", destructive: false },
				"x-checkfu-cli": {
					textOrObjectFields: ["agent"],
					repeatArrayField: {
						field: "initial_events",
						flag: "initial-event",
						description:
							"The initial user.message event sent to each session, as JSON, YAML, or @file",
					},
					examples: [
						{
							command:
								'checkfu automations create --name "Morning report" --agent agent_123 --environment-id env_456 --initial-event \'{"type":"user.message","content":[{"type":"text","text":"Write the morning report."}]}\' --schedule \'{"type":"cron","expression":"0 9 * * 1-5","timezone":"America/New_York"}\'',
							description: "Run an agent at 09:00 New York time on weekdays",
						},
					],
				},
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/automations", {
			query: {
				...resourceListQuery,
				agent_id: Schema.optionalKey(
					ResourceId.annotate({ description: "Only automations that use this agent" }),
				),
				name: Schema.optionalKey(
					AutomationName.annotate({
						description:
							"Match a literal part of the automation name, ignoring case and surrounding whitespace.",
					}),
				),
			},
			success: ListAutomationsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List automations")
			.annotate(
				OpenApi.Description,
				"List automations in creation order, newest first by default. Archived automations are left out unless include_archived is true. The list catches up shortly after a create or archive, so an automation missing from it does not mean its create failed: to find out, resend the create with its original idempotency key, which returns the automation it created.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "automations", endpoint: "list" },
				"x-checkfu-mcp": { name: "automations_listAutomations" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/automations/:automation_id", {
			params: automationParams,
			success: AutomationResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve an automation")
			.annotate(
				OpenApi.Description,
				"Retrieve an automation by ID, with its steps, its schedule and when it runs next (upcoming_runs_at).",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "automations", endpoint: "get" },
				"x-checkfu-mcp": { name: "automations_getAutomation" },
			}),
	)
	.add(
		HttpApiEndpoint.get("getVersion", "/v1/automations/:automation_id/versions/:revision", {
			params: { ...automationParams, revision: AutomationRevisionFromString },
			success: AutomationVersionResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve an Automation version")
			.annotate(
				OpenApi.Description,
				"Read the immutable workflow definition at a published revision.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "retrieveVersion",
				"x-checkfu-endpoint": { group: "automations", endpoint: "getVersion" },
				"x-checkfu-mcp": { name: "automations_getAutomationVersion", readOnly: true },
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/automations/:automation_id", {
			params: automationParams,
			payload: UpdateAutomationBody,
			success: AutomationResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update an automation")
			.annotate(
				OpenApi.Description,
				"Change any of an automation's fields; the ones left out keep their values. Changes apply to runs that start after the update, and on an active automation a new schedule replaces the next firing. An archived automation can't be updated.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "automations", endpoint: "update" },
				"x-checkfu-mcp": { name: "automations_updateAutomation" },
				"x-checkfu-cli": {
					textOrObjectFields: ["agent"],
					repeatArrayField: {
						field: "initial_events",
						flag: "initial-event",
						description: "The user message later runs start with, as JSON, YAML, or @file",
					},
				},
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("retrieveSample", "/v1/automations/:automation_id/sample", {
			params: automationParams,
			success: AutomationSamplePinResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Read the pinned workflow sample")
			.annotate(
				OpenApi.Description,
				"Read the source run and its retained delivery for workflow authoring.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "retrieveSample",
				"x-checkfu-endpoint": { group: "automations", endpoint: "retrieveSample" },
				"x-checkfu-mcp": { name: "automations_retrieveSample", readOnly: true },
			}),
	)
	.add(
		HttpApiEndpoint.put("updateSample", "/v1/automations/:automation_id/sample", {
			params: automationParams,
			payload: Schema.Struct({
				revision: NonNegativeInt.annotate({
					description:
						"Current sample revision, as reading the sample returns it. The update fails if it has changed.",
				}),
				run_id: Schema.NullOr(ResourceId).annotate({
					description:
						"Run of this Automation whose retained delivery becomes the sample, or null to clear it.",
				}),
			}),
			success: AutomationSamplePinResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Pin a run delivery as a workflow sample")
			.annotate(
				OpenApi.Description,
				"Supply the current sample revision and a run of this Automation with a retained delivery. Use a null run_id to clear the sample. This changes workflow authoring data.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "updateSample",
				"x-checkfu-endpoint": { group: "automations", endpoint: "updateSample" },
				"x-checkfu-mcp": { name: "automations_updateSample" },
			}),
	)
	.add(
		HttpApiEndpoint.get("retrieveDraft", "/v1/automations/:automation_id/draft", {
			params: automationParams,
			success: AutomationDraftResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Read an Automation draft")
			.annotate(
				OpenApi.Description,
				"Return the draft and its edit revision. An empty draft also has a revision.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "retrieveDraft",
				"x-checkfu-endpoint": { group: "automations", endpoint: "retrieveDraft" },
				"x-checkfu-mcp": { name: "automations_retrieveDraft", readOnly: true },
			}),
	)
	.add(
		HttpApiEndpoint.put("saveDraft", "/v1/automations/:automation_id/draft", {
			params: automationParams,
			payload: SaveAutomationDraftBody,
			success: AutomationDraftResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Save an Automation draft")
			.annotate(
				OpenApi.Description,
				"Replace the saved draft with a complete workflow document. The draft revision and the published revision it was based on must still match. Triggers continue to use the published definition until the draft is published.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "saveDraft",
				"x-checkfu-endpoint": { group: "automations", endpoint: "saveDraft" },
				"x-checkfu-mcp": { name: "automations_saveDraft", destructive: false },
				"x-checkfu-idempotent": false,
			})
			.middleware(SessionBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("discardDraft", "/v1/automations/:automation_id/draft/discard", {
			params: automationParams,
			payload: Schema.Struct(DraftRevision),
			success: AutomationDraftResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Discard an Automation draft")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "discardDraft",
				"x-checkfu-endpoint": { group: "automations", endpoint: "discardDraft" },
				"x-checkfu-mcp": { name: "automations_discardDraft", destructive: true },
			}),
	)
	.add(
		HttpApiEndpoint.post("restoreDraft", "/v1/automations/:automation_id/draft/restore", {
			params: automationParams,
			payload: RestoreAutomationDraftBody,
			success: AutomationDraftResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Restore a published Automation version as a draft")
			.annotate(
				OpenApi.Description,
				"Start an empty draft from the selected earlier version. The current published revision and draft revision must both match. Use publish-draft to make the restored workflow live.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "restoreDraft",
				"x-checkfu-endpoint": { group: "automations", endpoint: "restoreDraft" },
				"x-checkfu-mcp": { name: "automations_restoreDraft", destructive: false },
			}),
	)
	.add(
		HttpApiEndpoint.post("publishDraft", "/v1/automations/:automation_id/draft/publish", {
			params: automationParams,
			payload: Schema.Struct(DraftRevision),
			success: PublishAutomationDraftReceipt,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Publish an Automation draft")
			.annotate(
				OpenApi.Description,
				"Publish the current draft as a numbered Automation revision and clear the draft in the same commit. Publication fails if the draft changed or its base revision is stale.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "publishDraft",
				"x-checkfu-endpoint": { group: "automations", endpoint: "publishDraft" },
				"x-checkfu-mcp": { name: "automations_publishDraft", destructive: true },
			}),
	)
	.add(
		HttpApiEndpoint.get("retrieveState", "/v1/automations/:automation_id/state", {
			params: automationParams,
			success: Schema.Struct({ revision: NonNegativeInt, values: Schema.JsonObject }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Read the saved state of an Automation")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "retrieveState",
				"x-checkfu-endpoint": { group: "automations", endpoint: "retrieveState" },
				"x-checkfu-mcp": { name: "automations_retrieveState", readOnly: true },
			}),
	)
	.add(
		HttpApiEndpoint.delete("resetState", "/v1/automations/:automation_id/state", {
			params: automationParams,
			success: Schema.Struct({ cleared: Schema.Literal(true) }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Clear the saved state of an Automation")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "resetState",
				"x-checkfu-endpoint": { group: "automations", endpoint: "resetState" },
				"x-checkfu-idempotent": false,
				"x-checkfu-mcp": { name: "automations_resetState", destructive: true },
			}),
	)
	.add(
		HttpApiEndpoint.post("pause", "/v1/automations/:automation_id/pause", {
			params: automationParams,
			success: AutomationResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Pause an automation")
			.annotate(
				OpenApi.Description,
				"Pause scheduled runs, HTTP polling, and platform-event triggers until you unpause the automation: a pause has no end date. Manual runs remain available, and earlier runs continue.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "pause",
				"x-checkfu-endpoint": { group: "automations", endpoint: "pause" },
				"x-checkfu-mcp": { name: "automations_pauseAutomation" },
			}),
	)
	.add(
		HttpApiEndpoint.post("unpause", "/v1/automations/:automation_id/unpause", {
			params: automationParams,
			payload: UnpauseAutomationBody,
			success: AutomationResource,
			error: BodyErrors,
		})
			.annotateMerge(omittableBody)
			.annotate(OpenApi.Summary, "Unpause an automation")
			.annotate(
				OpenApi.Description,
				"Resume scheduled runs, HTTP polling, and platform-event triggers from now. A one-time schedule whose time passed without a run is refused with 400: send a later one, or schedule: null, in this request.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "unpause",
				"x-checkfu-endpoint": { group: "automations", endpoint: "unpause" },
				"x-checkfu-mcp": { name: "automations_unpauseAutomation" },
			}),
	)
	.add(
		HttpApiEndpoint.post("archive", "/v1/automations/:automation_id/archive", {
			params: automationParams,
			query: { revision: Schema.optionalKey(ArchiveRevisionFromString) },
			success: AutomationResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Archive an automation")
			.annotate(OpenApi.Description, "Archive an automation so it never runs again")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "archive",
				"x-checkfu-endpoint": { group: "automations", endpoint: "archive" },
				"x-checkfu-mcp": { name: "automations_archiveAutomation" },
				"x-checkfu-idempotent": true,
				"x-checkfu-cli": { intQueryParams: { revision: { min: 1, metavar: "N" } } },
			}),
	)
	.add(
		HttpApiEndpoint.post("run", "/v1/automations/:automation_id/run", {
			params: automationParams,
			headers: IdempotencyHeaders,
			success: AutomationRunQueued,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Run an automation now")
			.annotate(
				OpenApi.Description,
				"Start an automation or its workflow by hand, with no input, including while it is paused. To give it input, use the run-with-input operation. Use the returned run ID to follow its status and result. For workflows, the agent steps identify the sessions they opened. A run whose last step only opens a session stays started: its first_turn says how the agent's turn ended. Retrying with the same Idempotency-Key returns the same run.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "run",
				"x-checkfu-endpoint": { group: "automations", endpoint: "run" },
				"x-checkfu-mcp": { name: "automations_runAutomation" },
				"x-checkfu-cli": {
					examples: [
						{
							command:
								'AUTOMATION_RUN_ID=$(checkfu automations run --automation-id "$AUTOMATION_ID" --idempotency-key "$AUTOMATION_RUN_KEY" --transform id -r)\n  checkfu automation-runs retrieve --automation-run-id "$AUTOMATION_RUN_ID"',
							description: "Run with a saved retry key and check whether its Session opened",
						},
					],
				},
			}),
	)
	.add(
		HttpApiEndpoint.post("runWithInput", "/v1/automations/:automation_id/run_with_input", {
			params: automationParams,
			headers: IdempotencyHeaders,
			payload: Schema.Struct({
				input: Schema.Json.annotate({ description: "JSON value the run reads as trigger.body." }),
			}),
			success: AutomationRunQueued,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Run an automation with input")
			.annotate(
				OpenApi.Description,
				"Queue a manual run with a JSON value available as trigger.body. Use the run route when no input is needed.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "runWithInput",
				"x-checkfu-endpoint": { group: "automations", endpoint: "runWithInput" },
				"x-checkfu-mcp": { name: "automations_runWithInput" },
			}),
	)
	.add(
		HttpApiEndpoint.post("createBatchRun", "/v1/runs/batch", {
			headers: IdempotencyHeaders,
			payload: CreateBatchRunBody,
			success: AutomationRunQueued,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Run a prompt over a list of items")
			.annotate(
				OpenApi.Description,
				"Run one prompt for each of up to 1,000 items, a few at a time, each in a Session of its own. The answer is an automation run of one batch step, named batch. List that step's items for counts and each item's reply, and rerun the run with items=failed to retry only the items that failed. The run belongs to an automation made for this prompt, Agent version and settings, which later requests with the same ones use again; it counts toward the workspace's limit of automations. Set run_budget_micro_usd to hold the whole run to one limit, or item_spend_limit_micro_usd to hold each item to one. Without them only the Agent's own limit for each Session and the workspace's budgets hold it. Retrying with the same Idempotency-Key returns the same run.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "runs",
				"x-forge-method-name": "batch",
				"x-checkfu-endpoint": { group: "automations", endpoint: "createBatchRun" },
				"x-checkfu-mcp": { name: "runs_batch", destructive: false },
			}),
	)
	.add(
		HttpApiEndpoint.get("listRuns", "/v1/automations/:automation_id/runs", {
			params: automationParams,
			query: {
				status: Schema.optionalKey(
					AutomationRunStatus.annotate({
						description:
							"Only runs with this status. A run that only opens a session stays started when its turn fails: find it with outcome=failed.",
					}),
				),
				outcome: Schema.optionalKey(AutomationRunOutcomeQuery),
				page: Schema.optionalKey(EventListPage),
				limit: Schema.optionalKey(EventListLimitFromString),
				order: Schema.optionalKey(
					Schema.Literals(["asc", "desc"]).annotate({
						description: "Sort order: desc (newest first, the default) or asc",
					}),
				),
			},
			success: ListAutomationRunsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List automation runs")
			.annotate(
				OpenApi.Description,
				"Deprecated: use GET /v1/automation_runs?automation_id=..., which takes the same filters and more. List the runs of an automation, newest first by default.",
			)
			.annotate(OpenApi.Deprecated, true)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations.runs",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "automations", endpoint: "listRuns" },
				"x-checkfu-mcp": { name: "automations_listRuns" },
				"x-checkfu-cli": {
					groupDescription: "List and retrieve one automation's runs",
					intQueryParams: {
						limit: { min: 1, max: 100, metavar: "N" },
					},
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("getRun", "/v1/automations/:automation_id/runs/:run", {
			params: { ...automationParams, run: RunNumberFromString },
			success: AutomationRunResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve an automation run")
			.annotate(
				OpenApi.Description,
				"Deprecated: use GET /v1/automation_runs/{automation_run_id}. Get a run by number. Returns 404 if unknown or unissued, or retryable 503 if no result appears after a brief wait.",
			)
			.annotate(OpenApi.Deprecated, true)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations.runs",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "automations", endpoint: "getRun" },
				"x-checkfu-mcp": { name: "automations_getRun" },
			}),
	)
	.add(
		HttpApiEndpoint.get("getRunById", "/v1/automation_runs/:automation_run_id", {
			params: { automation_run_id: ResourceId },
			query: {
				branch_id: Schema.optionalKey(
					ResourceId.annotate({
						description:
							"An inline branch of the run, as its branch_waits or branches report it. Omit it for the run itself.",
					}),
				),
			},
			success: AutomationRunResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve an automation run by ID")
			.annotate(
				OpenApi.Description,
				"Get a run of an automation or its workflow by ID, with its steps and the error that made it fail. When the run only opened a session, error stays null and first_turn says how the session's turn ended: read why at GET /v1/sessions/{session_id}/runs, in error or in stop_reason, such as refusal, tool_limit or budget_reached. Supply branch_id to read an inline branch's recorded steps. Returns 404 if the run or branch is unavailable.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "automations", endpoint: "getRunById" },
				"x-checkfu-mcp": { name: "automationRuns_retrieve" },
				"x-checkfu-cli": {
					groupDescription: "Inspect, rerun, resume, approve and cancel automation runs",
					examples: [
						{
							command:
								'SESSION_ID=$(checkfu automation-runs retrieve --automation-run-id "$AUTOMATION_RUN_ID" --transform session_id -r)\n  checkfu sessions:outputs retrieve --session-id "$SESSION_ID"',
							description: "Find the saved outputs for a run whose status is started",
						},
					],
				},
			}),
	)
	.add(
		HttpApiEndpoint.get(
			"getStepOutput",
			"/v1/automation_runs/:automation_run_id/steps/:position/output",
			{
				params: {
					automation_run_id: ResourceId,
					position: positiveIntegerFromString("Step position starting at 1"),
				},
				query: {
					branch_id: Schema.optionalKey(
						ResourceId.annotate({
							description:
								"An inline branch of the run, as its branch_waits or branches report it. Omit it for the run itself.",
						}),
					),
				},
				success: Schema.Struct({ output: Schema.Json }),
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Retrieve the full output of an automation step")
			.annotate(
				OpenApi.Description,
				"Read a step's JSON output by its one-based position in the run trace.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "stepOutput",
				"x-checkfu-endpoint": { group: "automations", endpoint: "getStepOutput" },
				"x-checkfu-mcp": { name: "automationRuns_stepOutput" },
			}),
	)

	.add(
		HttpApiEndpoint.get(
			"listBatchItems",
			"/v1/automation_runs/:automation_run_id/steps/:node/batch_items",
			{
				params: { automation_run_id: ResourceId, node: AutomationNodeId },
				query: {
					visit: Schema.optionalKey(
						positiveIntegerFromString("The step's visit; its newest when absent."),
					),
					status: Schema.optionalKey(
						Schema.Literals(["running", "done", "failed"]).annotate({
							description: "Only the items in this state.",
						}),
					),
					page: Schema.optionalKey(
						Schema.String.annotate({
							description: "The next_page of the page before, for the items after it.",
						}),
					),
					limit: Schema.optionalKey(ListLimitFromString),
				},
				success: AutomationBatchItemList,
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "List a batch step's items")
			.annotate(
				OpenApi.Description,
				"Read a batch step's items in item order, while later ones still run: each item's Session, and its reply or error once it ended.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "batchItems",
				"x-checkfu-endpoint": { group: "automations", endpoint: "listBatchItems" },
				"x-checkfu-mcp": { name: "automationRuns_batchItems" },
			}),
	)
	.add(
		HttpApiEndpoint.get("getRunDelivery", "/v1/automation_runs/:automation_run_id/delivery", {
			params: { automation_run_id: ResourceId },
			success: AutomationDeliveryResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve an automation run's incoming delivery")
			.annotate(
				OpenApi.Description,
				"Read the recorded trigger body and source. Runs without a recorded incoming delivery return 404.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "delivery",
				"x-checkfu-endpoint": { group: "automations", endpoint: "getRunDelivery" },
				"x-checkfu-mcp": { name: "automationRuns_delivery" },
			}),
	)
	.add(
		HttpApiEndpoint.delete("deleteRunDelivery", "/v1/automation_runs/:automation_run_id/delivery", {
			params: { automation_run_id: ResourceId },
			success: Schema.Struct({ deleted: Schema.Literal(true) }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete the stored data of a finished Automation run")
			.annotate(
				OpenApi.Description,
				"Remove the trigger body, step outputs of any size, result, batch items, answers to waits, and error messages of a finished run and its inline branches. The run history keeps each step's exit, times, output size, checksum, tokens, cost, and error type. The run can no longer be replayed, resumed, or used for calibration. Reruns, resumed runs, and child runs keep what was copied into them, and each has its own delete. A child run answers 409 until the run that started it has finished. Repeat an interrupted delete to finish it.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "deleteDelivery",
				"x-checkfu-endpoint": { group: "automations", endpoint: "deleteRunDelivery" },
				"x-checkfu-mcp": { name: "automationRuns_deleteDelivery" },
			}),
	)
	.add(
		HttpApiEndpoint.post("rerun", "/v1/automation_runs/:automation_run_id/rerun", {
			params: { automation_run_id: ResourceId },
			query: {
				start: Schema.optionalKey(
					AutomationNodeId.annotate({
						description:
							"The step to run from; left out, the workflow's entry. References to steps before it render empty.",
					}),
				),
				items: Schema.optionalKey(
					Schema.Literal("failed").annotate({
						description:
							"Runs a batch step for only the items that failed or never started in this run, once it has ended. start names the step; left out, the workflow's one batch step. Items keep their index, so it is refused when the step's items changed since. The new run starts with its full run_budget_micro_usd.",
					}),
				),
			},
			headers: IdempotencyHeaders,
			success: AutomationRunQueued,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Run a workflow again with its original delivery")
			.annotate(
				OpenApi.Description,
				"Queue a new run using the original delivery and current published workflow. It begins at the workflow's entry and repeats every step, also those the original run finished. To begin at a later step, such as an agent, name it in start. Reuse an Idempotency-Key to retry the same request.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "rerun",
				"x-checkfu-endpoint": { group: "automations", endpoint: "rerun" },
				"x-checkfu-mcp": { name: "automationRuns_rerun" },
			}),
	)
	.add(
		HttpApiEndpoint.post("recoverFailedRun", "/v1/automation_runs/:automation_run_id/recover", {
			params: { automation_run_id: ResourceId },
			headers: IdempotencyHeaders,
			success: AutomationRunQueued,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Recover a failed workflow step")
			.annotate(
				OpenApi.Description,
				"Continue a failed run from the step that failed. Queue one recovery from an unguarded GET, HEAD or idempotent tool in the original revision. Recovery reuses the original delivery and prior outputs. A failed inline branch can be recovered when it is the only failed branch at each join and the completed siblings' results remain available. Recovery must not revisit a completed step. Reuse an Idempotency-Key to retry the same request.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "recover",
				"x-checkfu-endpoint": { group: "automations", endpoint: "recoverFailedRun" },
				"x-checkfu-mcp": { name: "automationRuns_recover" },
			}),
	)
	.add(
		HttpApiEndpoint.post("resolveApproval", "/v1/automation_runs/:automation_run_id/approval", {
			params: { automation_run_id: ResourceId },
			payload: Schema.Struct({
				node: AutomationNodeId.annotate({ description: "Workflow node the run is waiting at." }),
				resolution: Schema.Literals(["approved", "declined"]).annotate({
					description: "Whether to approve or decline the waiting step.",
				}),
				visit: Schema.optionalKey(
					PositiveInt.annotate({
						description:
							"Which visit of the node to answer, as the run's wait reports it (default 1).",
					}),
				),
				branch_id: Schema.optionalKey(
					ResourceId.annotate({
						description:
							"Inline branch whose wait to answer, as the run's branch_waits report it. Omit it for the run's own wait.",
					}),
				),
			}),
			success: Schema.Struct({
				run_id: ResourceId,
				resolution: Schema.Literals(["approved", "declined"]),
			}),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Answer an automation run approval")
			.annotate(
				OpenApi.Description,
				"Approve or decline the named waiting step. List the runs that wait for you with status=waiting and wait_kind=approval. Answer before the wait's expires_at: after it the run goes on without an answer. The first answer counts. Sending the same answer again succeeds until the run waits again; any other or later answer gets a 409 that says how the wait ended. A response from an earlier approval cannot affect a later step.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "resolveApproval",
				"x-checkfu-endpoint": { group: "automations", endpoint: "resolveApproval" },
				"x-checkfu-mcp": { name: "automationRuns_resolveApproval" },
			}),
	)
	.add(
		HttpApiEndpoint.post(
			"labelDecision",
			"/v1/automation_runs/:automation_run_id/steps/:node/feedback",
			{
				params: { automation_run_id: ResourceId, node: AutomationNodeId },
				payload: Schema.Struct({
					expected_exit: AutomationNodeId.annotate({
						description: "The exit the decision should have taken in this run.",
					}),
				}),
				success: Schema.Struct({
					run_id: ResourceId,
					node: AutomationNodeId,
					expected_exit: AutomationNodeId,
				}),
				error: BodyErrors,
			},
		)
			.annotate(OpenApi.Summary, "Label a workflow decision")
			.annotate(
				OpenApi.Description,
				"Save the expected exit for a recorded typed decision. Each node keeps its newest 500 labels.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "labelDecision",
				"x-checkfu-endpoint": { group: "automations", endpoint: "labelDecision" },
				"x-checkfu-mcp": { name: "automationRuns_labelDecision" },
			}),
	)
	.add(
		HttpApiEndpoint.get(
			"calibrateDecision",
			"/v1/automations/:automation_id/nodes/:node/calibration",
			{
				params: { automation_id: AutomationId, node: AutomationNodeId },
				success: AutomationDecisionCalibration,
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Compare thresholds for a workflow decision")
			.annotate(
				OpenApi.Description,
				"Compare labelled examples at candidate thresholds. When the question, its model or its credential changes, the decision model is asked again for each example, which counts as usage. The answers are kept, so a later call asks only for examples without one. Asking the decision model needs `automations:write`; saved answers can be read with `automations:read`.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "calibration",
				"x-checkfu-endpoint": { group: "automations", endpoint: "calibrateDecision" },
				"x-checkfu-mcp": { name: "automations_calibration" },
			}),
	)
	.add(
		HttpApiEndpoint.delete(
			"clearDecisionLabels",
			"/v1/automations/:automation_id/nodes/:node/feedback",
			{
				params: { automation_id: AutomationId, node: AutomationNodeId },
				success: Schema.Struct({ cleared: Schema.Literal(true) }),
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Clear a workflow node's calibration labels")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automations",
				"x-forge-method-name": "clearDecisionLabels",
				"x-checkfu-endpoint": { group: "automations", endpoint: "clearDecisionLabels" },
				"x-checkfu-mcp": { name: "automations_clearDecisionLabels" },
			}),
	)
	.add(
		HttpApiEndpoint.get("getSignalToken", "/v1/automation_runs/:automation_run_id/signal_token", {
			params: { automation_run_id: ResourceId },
			query: {
				branch_id: Schema.optionalKey(
					ResourceId.annotate({
						description:
							"An inline branch of the run, as its branch_waits or branches report it. Omit it for the run itself.",
					}),
				),
			},
			success: Schema.Struct({
				node: AutomationNodeId,
				token: ResourceId,
				visit: Schema.optionalKey(PositiveInt),
			}),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Read the token for an active workflow signal")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "signalToken",
				"x-checkfu-endpoint": { group: "automations", endpoint: "getSignalToken" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.post("resumeRun", "/v1/automation_runs/:automation_run_id/resume", {
			params: { automation_run_id: ResourceId },
			payload: Schema.Struct({
				node: AutomationNodeId.annotate({ description: "Workflow node the run is waiting at." }),
				visit: Schema.optionalKey(
					PositiveInt.annotate({
						description:
							"Which visit of the node to answer, as the run's wait reports it (default 1).",
					}),
				),
				branch_id: Schema.optionalKey(
					ResourceId.annotate({
						description:
							"Inline branch whose wait to answer, as the run's branch_waits report it. Omit it for the run's own wait.",
					}),
				),
				token: secretText([
					{
						accepts: (value) => value.length >= 1,
						message: "A resume token is not empty.",
						jsonSchema: { minLength: 1 },
					},
					{
						accepts: (value) => value.length <= MAX_IDENTIFIER_LENGTH,
						message: `A resume token has at most ${MAX_IDENTIFIER_LENGTH} characters.`,
						jsonSchema: { maxLength: MAX_IDENTIFIER_LENGTH },
					},
				]),
			}),
			success: Schema.Struct({ run_id: ResourceId, resolution: Schema.Literal("received") }),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Resume a workflow waiting for a signal")
			.annotate(
				OpenApi.Description,
				"Resume the named waiting step with its one-time token. Use the signal token endpoint to obtain it.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "resume",
				"x-checkfu-endpoint": { group: "automations", endpoint: "resumeRun" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.post("cancelRun", "/v1/automation_runs/:automation_run_id/cancel", {
			params: { automation_run_id: ResourceId },
			query: {
				node: Schema.optionalKey(
					AutomationNodeId.annotate({
						description: "Cancel only this node's active wait, not the whole run.",
					}),
				),
				visit: Schema.optionalKey(positiveIntegerFromString("Workflow step visit")),
				branch_id: Schema.optionalKey(
					ResourceId.annotate({
						description:
							"An inline branch of the run, as its branch_waits or branches report it. Omit it for the run itself.",
					}),
				),
			},
			success: Schema.Struct({ run_id: ResourceId, resolution: Schema.Literal("cancelled") }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Cancel an automation run")
			.annotate(
				OpenApi.Description,
				"Cancel a queued, running, or waiting workflow. A run that is already cancelled gets the same answer again; one that succeeded or failed answers 409. Pass node when the cancellation should apply only to a specific active wait.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "cancel",
				"x-checkfu-endpoint": { group: "automations", endpoint: "cancelRun" },
				"x-checkfu-mcp": { name: "automationRuns_cancel" },
			}),
	)
	.add(
		HttpApiEndpoint.get("listAutomationRuns", "/v1/automation_runs", {
			query: {
				status: Schema.optionalKey(
					AutomationRunStatus.annotate({
						description:
							"Only runs with this status. A run that only opens a session stays started when its turn fails: find it with outcome=failed.",
					}),
				),
				wait_kind: Schema.optionalKey(
					Schema.Literals(["delay", "approval", "signal"]).annotate({
						description: "Only runs waiting on this kind of step: delay, approval or signal.",
					}),
				),
				automation_id: Schema.optionalKey(automationParams.automation_id),
				page: Schema.optionalKey(ResourceListCursor),
				limit: Schema.optionalKey(
					positiveIntegerFromString("Automation run page size").check(
						Schema.isLessThanOrEqualTo(1000),
					),
				),
				"created_at[gt]": timeBound(
					"Only runs created after this RFC 3339 UTC time or date (its start in UTC).",
				),
				"created_at[gte]": timeBound(
					"Only runs created at or after this RFC 3339 UTC time or date (its start in UTC).",
				),
				"created_at[lt]": timeBound(
					"Only runs created before this RFC 3339 UTC time or date (its start in UTC).",
				),
				"created_at[lte]": timeBound(
					"Only runs created at or before this RFC 3339 UTC time or date (its start in UTC).",
				),
				has_error: Schema.optionalKey(
					booleanQuery("Only failed runs when true, or runs without errors when false."),
				),
				trigger_type: Schema.optionalKey(
					Schema.Literals(["manual", "schedule", "platform", "poll"]).annotate({
						description:
							"Only runs started this way: manual, schedule, platform or poll. manual also returns runs started by an incoming webhook, an MCP event or a rerun.",
					}),
				),
				outcome: Schema.optionalKey(AutomationRunOutcomeQuery),
				order: Schema.optionalKey(
					Schema.Literals(["asc", "desc"]).annotate({
						description: "Sort order: desc (newest first, the default) or asc",
					}),
				),
			},
			success: ListAutomationRunsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List automation runs across automations")
			.annotate(
				OpenApi.Description,
				"List runs across automations, newest first by default, each with the error that made it fail. A run that only opens a session stays started when its turn fails, so find failed runs with outcome=failed, and read why at GET /v1/sessions/{session_id}/runs. Filter by automation ID, run status, outcome, trigger, error, creation time, or the kind of active wait.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "automationRuns",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "automations", endpoint: "listAutomationRuns" },
				"x-checkfu-mcp": { name: "automationRuns_list" },
				"x-checkfu-cli": { intQueryParams: { limit: { min: 1, max: 1000, metavar: "N" } } },
			}),
	)
	.annotate(OpenApi.Description, "Run agents on a schedule or on demand and inspect their runs")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const apiKeys = ["root_key", "named_key"] as const
const rootKey = ["root_key"] as const
const linkLifetime = Schema.Int.check(Schema.isBetween({ minimum: 900, maximum: 86_400 })).annotate(
	{
		description: "Seconds until the link expires (900 to 86400)",
	},
)

/** Lifetime of a link to an uploaded file. */
export const FileLinkBody = Schema.Struct({ expires_in_seconds: linkLifetime })

/** The exact version and path to share. */
export const ArtifactLinkBody = Schema.Struct({
	version: PositiveInt.annotate({ description: "Artifact version number" }),
	file: ArtifactPath.annotate({ description: "Path of the file inside the version" }),
	expires_in_seconds: linkLifetime,
})

/** Anyone with this URL can download one file until expiry. */
export const DownloadLink = Schema.Struct({ url: Schema.String, expires_at: Schema.DateTimeUtc })

const fileParams = { file_id: FileId.annotate({ description: "File ID" }) }

const FileLifetimeFromString = Schema.String.check(
	Schema.isPattern(/^\d{1,9}$/u, { expected: "a whole number of seconds" }),
)
	.annotate({
		description: `Seconds until the file is deleted automatically (${MIN_FILE_LIFETIME_SECONDS} to ${MAX_FILE_LIFETIME_SECONDS}); kept until deleted when omitted`,
	})
	.pipe(
		Schema.decodeTo(
			Schema.Int.check(
				Schema.isBetween({
					minimum: MIN_FILE_LIFETIME_SECONDS,
					maximum: MAX_FILE_LIFETIME_SECONDS,
				}),
			),
			{
				decode: SchemaGetter.transform(Number),
				encode: SchemaGetter.transform(String),
			},
		),
	)

const Files = HttpApiGroup.make("files")
	.add(
		HttpApiEndpoint.post("createLink", "/v1/files/:file_id/links", {
			params: fileParams,
			payload: FileLinkBody,
			success: DownloadLink.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create an expiring download link for a file")
			.annotate(
				OpenApi.Description,
				"Create a link that downloads this file. Anyone with the URL can use it without a key until expiry. The link cannot be revoked individually. Treat it as a secret.",
			)
			.annotate(OpenApi.Override, {
				"x-checkfu-mcp": false,
				"x-forge-group-name": "files",
				"x-forge-method-name": "createLink",
				"x-checkfu-endpoint": { group: "files", endpoint: "createLink" },
			}),
	)

	.add(
		HttpApiEndpoint.post("upload", "/v1/files", {
			headers: IdempotencyHeaders,
			query: {
				filename: Schema.optionalKey(
					FileName.annotate({
						description: "Required for raw uploads. A single name, such as report.pdf.",
					}),
				),
				content_type: Schema.optionalKey(
					ArtifactContentType.annotate({
						description:
							"Media type. When omitted, a raw upload's Content-Type header, unless that is application/octet-stream or application/x-www-form-urlencoded, and then the filename extension",
					}),
				),
				expires_in_seconds: Schema.optionalKey(FileLifetimeFromString),
			},
			payload: Schema.Uint8Array.pipe(
				HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
			),
			success: FileResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Upload a file")
			.annotate(OpenApi.Transform, (operation) => {
				const requestBody: unknown = operation.requestBody
				const body = typeof requestBody === "object" && requestBody !== null ? requestBody : {}
				const content = "content" in body && typeof body.content === "object" ? body.content : {}
				const parameters: ReadonlyArray<unknown> = Array.isArray(operation.parameters)
					? operation.parameters
					: []
				return {
					...operation,
					requestBody: {
						...body,
						required: true,
						content: {
							...content,
							"multipart/form-data": {
								schema: {
									type: "object",
									required: ["file"],
									properties: { file: { type: "string", format: "binary" } },
								},
							},
						},
					},
					parameters: [
						...parameters,
						{
							name: "Content-Length",
							in: "header",
							required: false,
							description:
								"Required for raw uploads. Exact byte length of the request body. Clients using a fixed-size body can let their HTTP transport set this header.",
							schema: { type: "integer", minimum: 0, maximum: MAX_FILE_BYTES },
						},
					],
				}
			})
			.annotate(
				OpenApi.Description,
				`Upload one file as a raw body (up to ${MAX_FILE_BYTES / 1024 / 1024} MiB) or as the file part of multipart/form-data (up to ${MAX_MULTIPART_FILE_BYTES / 1024 / 1024} MiB). A raw upload requires filename and Content-Length. An uploaded file is immutable.`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-skip": true,
				"x-checkfu-endpoint": { group: "files", endpoint: "upload" },
			})
			.middleware(FileBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/files", {
			query: {
				...artifactListQuery,
				filename: Schema.optionalKey(
					Schema.String.check(Schema.isMaxCodePoints(MAX_FILE_NAME_LENGTH)).annotate({
						description: "Case-insensitive, literal substring of the filename",
					}),
				),
				session_id: Schema.optionalKey(
					SessionId.annotate({
						description:
							"Only files this session saved from its outputs directory, across every turn",
					}),
				),
			},
			success: ListFilesResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List files")
			.annotate(
				OpenApi.Description,
				"List files in creation order, newest first by default. Deleted files never appear.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "files",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "files", endpoint: "list" },
				"x-checkfu-mcp": { name: "files_listFiles" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/files/:file_id", {
			params: fileParams,
			success: FileResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a file")
			.annotate(OpenApi.Description, "Retrieve a file's name, type, size and sha256")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "files",
				"x-forge-method-name": "retrieve",
				"x-checkfu-cli": { groupDescription: "Upload, list, retrieve and delete files" },
				"x-checkfu-endpoint": { group: "files", endpoint: "get" },
				"x-checkfu-mcp": { name: "files_getFile" },
			}),
	)
	.add(
		HttpApiEndpoint.get("content", "/v1/files/:file_id/content", {
			params: fileParams,
			success: RANGED_DOWNLOAD,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Download a file")
			.annotate(
				OpenApi.Description,
				"Download a file's bytes with its content type. A single HTTP byte range returns 206. A range outside the file returns 416. A matching If-None-Match returns 304. If-Range falls back to the complete file when the validator does not match.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-skip": true,
				"x-checkfu-endpoint": { group: "files", endpoint: "content" },
			})
			.annotate(OpenApi.Transform, withDownloadAnswers),
	)
	.add(
		HttpApiEndpoint.post("createUpload", "/v1/files/uploads", {
			payload: CreateFileUploadBody,
			success: FileUploadResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Start a file upload in parts")
			.annotate(
				OpenApi.Description,
				`Start uploading a file of up to ${MAX_PART_UPLOAD_FILE_BYTES / 1024 / 1024} MiB in parts of ${FILE_PART_BYTES / 1024 / 1024} MiB. Send each part with PUT /v1/files/{file_id}/parts/{part_number}, in any order and again after a failure, then complete the upload with the file's SHA-256. An upload not completed within ${FILE_UPLOAD_WINDOW_SECONDS / 3600} hours is removed. Parts are raw bytes and cannot be sent over MCP: there, create an artifact with the text of the file.`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "files",
				"x-forge-method-name": "createUpload",
				"x-checkfu-endpoint": { group: "files", endpoint: "createUpload" },
				"x-checkfu-idempotent": true,
				"x-checkfu-mcp": { name: "files_createUpload" },
			}),
	)
	.add(
		HttpApiEndpoint.get("getUpload", "/v1/files/:file_id/upload", {
			params: fileParams,
			success: FileUploadResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a file upload")
			.annotate(
				OpenApi.Description,
				"Retrieve an upload in parts that is not complete, with the parts received so far, to resume it.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "files",
				"x-forge-method-name": "retrieveUpload",
				"x-checkfu-endpoint": { group: "files", endpoint: "getUpload" },
				"x-checkfu-mcp": { name: "files_getUpload" },
			}),
	)
	.add(
		HttpApiEndpoint.put("uploadPart", "/v1/files/:file_id/parts/:part_number", {
			params: {
				...fileParams,
				part_number: Schema.NumberFromString.check(
					Schema.isInt(),
					Schema.isGreaterThan(0),
				).annotate({ description: "The part's number, from 1" }),
			},
			payload: Schema.Uint8Array.pipe(
				HttpApiSchema.asUint8Array({ contentType: "application/octet-stream" }),
			),
			success: FileUploadResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Upload one part of a file")
			.annotate(
				OpenApi.Description,
				"Send one part as a raw body with its exact Content-Length: part_size bytes, or the rest of the file for the last part. Sending a part again replaces it.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-skip": true,
				"x-checkfu-endpoint": { group: "files", endpoint: "uploadPart" },
			})
			.middleware(FileBodyLimit),
	)
	.add(
		HttpApiEndpoint.post("completeUpload", "/v1/files/:file_id/complete", {
			params: fileParams,
			payload: CompleteFileUploadBody,
			success: FileResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Complete a file upload")
			.annotate(
				OpenApi.Description,
				"Join the uploaded parts into the file once every part is in. The file is refused, and the upload kept, when a part is missing; it is refused and removed when its SHA-256 differs.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "files",
				"x-forge-method-name": "completeUpload",
				"x-checkfu-endpoint": { group: "files", endpoint: "completeUpload" },
				"x-checkfu-idempotent": true,
				"x-checkfu-mcp": { name: "files_completeUpload" },
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/files/:file_id", {
			params: fileParams,
			success: FileDeleted,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete a file")
			.annotate(OpenApi.Description, "Delete a file and its bytes. This cannot be undone.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "files",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "files", endpoint: "delete" },
				"x-checkfu-mcp": { name: "files_deleteFile" },
			}),
	)
	.annotate(OpenApi.Description, "Upload files to give to agents, and download files they produce")
	.middleware(WorkspaceScope)
	.middleware(Authentication)
	.annotateEndpoints(ApiAccess, apiKeys)
	.add(
		HttpApiEndpoint.get("download", "/v1/files/:file_id/download", {
			params: fileParams,
			query: { token: Schema.String },
			success: RANGED_DOWNLOAD,
			error: HandlerErrors,
		})
			.annotate(ApiAccess, ["download_link"])
			.annotate(OpenApi.Summary, "Download a file with a signed link")
			.annotate(OpenApi.Override, {
				"x-forge-skip": true,
				"x-checkfu-endpoint": { group: "files", endpoint: "download" },
			})
			.annotate(OpenApi.Transform, withDownloadAnswers),
	)

const ARTIFACT_UPLOAD_LIMIT = `A version holds at most ${MAX_ARTIFACT_FILES} files, ${MAX_ARTIFACT_FILE_BYTES / 1024 / 1024} MiB each and ${MAX_ARTIFACT_TOTAL_BYTES / 1024 / 1024} MiB in total. Content sent inline in JSON is at most ${MAX_INLINE_FILE_BYTES / 1024 / 1024} MiB per file and ${MAX_INLINE_TOTAL_BYTES / 1024 / 1024} MiB per request, in a body of at most ${MAX_ARTIFACT_BODY_BYTES} bytes; upload a larger file with POST /v1/files and name it by its id.`

const Artifacts = HttpApiGroup.make("artifacts")
	.add(
		HttpApiEndpoint.post("createLink", "/v1/artifacts/:artifact_id/links", {
			params: artifactParams,
			payload: ArtifactLinkBody,
			success: DownloadLink.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(
				OpenApi.Summary,
				"Create an expiring download link for one file in an artifact version",
			)
			.annotate(
				OpenApi.Description,
				"Create a link that downloads this file. Anyone with the URL can use it without a key until expiry. The link cannot be revoked individually. Treat it as a secret.",
			)
			.annotate(OpenApi.Override, {
				"x-checkfu-mcp": false,
				"x-forge-group-name": "artifacts",
				"x-forge-method-name": "createLink",
				"x-checkfu-cli": { versionFlag: "at-version" },
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "createLink" },
			}),
	)

	.add(
		HttpApiEndpoint.post("create", "/v1/artifacts", {
			headers: IdempotencyHeaders,
			payload: CreateArtifactBody,
			success: ArtifactResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create an artifact")
			.annotate(
				OpenApi.Description,
				`Create an artifact from a set of files (version 1), such as text to give an agent, a report to keep or a skill. To make a skill, put a SKILL.md at the root that starts with its name and description in YAML frontmatter, then name the artifact in the agent's skills. An Idempotency-Key retries the same request, including the source version and file descriptors when supplied. ${ARTIFACT_UPLOAD_LIMIT}`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "artifacts",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "create" },
				"x-checkfu-mcp": { name: "artifacts_createArtifact", destructive: false },
				"x-checkfu-cli": {
					groupDescription: "Upload, list, inspect and delete artifacts such as skills",
					maxInputBytes: MAX_ARTIFACT_BODY_BYTES,
					repeatArrayField: {
						field: "files",
						flag: "file",
						description:
							"File as JSON, YAML, or @file: path with content (and optional encoding), or path with file_id; content_type is optional. Required unless --made-from is given (repeatable)",
					},
					examples: [
						{
							command:
								'checkfu artifacts create --name "Report" --file \'{"path":"index.html","content":"<h1>Hello</h1>"}\'',
							description: "Create a one-page artifact",
						},
					],
				},
			})
			.middleware(ArtifactBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/artifacts", {
			query: {
				...artifactListQuery,
				name: Schema.optionalKey(
					ArtifactName.annotate({
						description: "Case-insensitive, literal substring of the artifact name",
					}),
				),
			},
			success: ListArtifactsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List artifacts")
			.annotate(
				OpenApi.Description,
				"List artifacts in creation order, newest first by default, each with the size of its latest version but not its files; retrieve an artifact for those. Deleted artifacts never appear.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "artifacts",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "list" },
				"x-checkfu-mcp": { name: "artifacts_listArtifacts" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/artifacts/:artifact_id", {
			params: artifactParams,
			success: ArtifactResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve an artifact")
			.annotate(OpenApi.Description, "Retrieve an artifact and the files of its latest version")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "artifacts",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "get" },
				"x-checkfu-mcp": { name: "artifacts_getArtifact" },
			}),
	)
	.add(
		HttpApiEndpoint.get("inspectSkill", "/v1/artifacts/:artifact_id/skill", {
			params: artifactParams,
			query: { version: Schema.optionalKey(ArtifactVersionFromString) },
			success: ArtifactSkillInspection,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Inspect an artifact as a skill")
			.annotate(
				OpenApi.Description,
				"Check whether an artifact version can be mounted as a skill in a session or automation. Omit version to inspect the current version. The result includes the version checked and either the skill's name and description or the rejection reason.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "artifacts",
				"x-forge-method-name": "inspectSkill",
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "inspectSkill" },
				"x-checkfu-mcp": { name: "artifacts_inspectSkill" },
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/artifacts/:artifact_id", {
			params: artifactParams,
			success: ArtifactDeleted,
			error: GuardedArchiveErrors,
		})
			.annotate(OpenApi.Summary, "Delete an artifact")
			.annotate(
				OpenApi.Description,
				"Permanently delete an artifact and every version of its files, and send an artifact.deleted event. Answers 409 while it is a skill of an agent, of a version that a profile or a running experiment uses, or while an automation that is not archived uses it.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "artifacts",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "delete" },
				"x-checkfu-mcp": { name: "artifacts_deleteArtifact" },
			}),
	)
	.add(
		HttpApiEndpoint.delete("deleteIfVersion", "/v1/artifacts/:artifact_id/delete_if_version", {
			params: artifactParams,
			query: { expected_version: ArtifactVersionFromString },
			success: ArtifactDeleted,
			error: GuardedArchiveErrors,
		})
			.annotate(OpenApi.Summary, "Delete an artifact only at the reviewed version")
			.annotate(
				OpenApi.Description,
				"Permanently delete an artifact and all of its versions only if expected_version is still the latest version. Returns 409 if the version changed or the artifact is in use. Review the latest version before trying again. Never retry with an unconditional delete.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "artifacts",
				"x-forge-method-name": "deleteIfVersion",
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "deleteIfVersion" },
				"x-checkfu-mcp": { name: "artifacts_deleteArtifactIfVersion", destructive: true },
			}),
	)
	.add(
		HttpApiEndpoint.post("createVersion", "/v1/artifacts/:artifact_id/versions", {
			params: artifactParams,
			payload: CreateArtifactVersionBody,
			success: ArtifactVersionResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create an artifact version")
			.annotate(
				OpenApi.Description,
				`Add a new immutable version to an artifact. An agent keeps the version of a skill it was given: to update the skill, add a version here, then name it in the agent's skills. If the artifact is still on the version the request added, resending the same request returns that version. ${ARTIFACT_UPLOAD_LIMIT}`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "artifacts.versions",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "createVersion" },
				"x-checkfu-mcp": { name: "artifacts_createArtifactVersion", destructive: false },
				"x-checkfu-cli": {
					groupDescription: "Create and read artifact versions",
					maxInputBytes: MAX_ARTIFACT_BODY_BYTES,
					repeatArrayField: {
						field: "files",
						flag: "file",
						description:
							"File as JSON, YAML, or @file: path with content (and optional encoding), path with file_id, or path with the sha256 of a file to keep from the version being replaced; content_type is optional. Required unless --made-from is given (repeatable)",
					},
				},
			})
			.middleware(ArtifactBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("listVersions", "/v1/artifacts/:artifact_id/versions", {
			params: artifactParams,
			query: {
				page: Schema.optionalKey(VersionPage),
				limit: Schema.optionalKey(ListLimitFromString),
			},
			success: ListArtifactVersionsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List artifact versions")
			.annotate(
				OpenApi.Description,
				"List the versions of an artifact, newest first, each with its size and origin but not its files; retrieve a version for those.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "artifacts.versions",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "listVersions" },
				"x-checkfu-mcp": { name: "artifacts_listArtifactVersions" },
				"x-checkfu-cli": { intQueryParams: { limit: { min: 1, max: 100, metavar: "N" } } },
			}),
	)
	.add(
		HttpApiEndpoint.get("getVersion", "/v1/artifacts/:artifact_id/versions/:version", {
			params: artifactVersionParams,
			success: ArtifactVersionResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve an artifact version")
			.annotate(OpenApi.Description, "Retrieve one version of an artifact and its file list")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "artifacts.versions",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "getVersion" },
				"x-checkfu-mcp": { name: "artifacts_getArtifactVersion" },
			}),
	)
	.add(
		HttpApiEndpoint.get("getFile", "/v1/artifacts/:artifact_id/versions/:version/file", {
			params: artifactVersionParams,
			query: {
				file: ArtifactPath.annotate({
					description: "Path of the file inside the version, for example index.html",
				}),
			},
			success: ArtifactFileResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve an artifact file")
			.annotate(
				OpenApi.Description,
				"Retrieve one file of an artifact version; content is text when it is valid UTF-8 and base64 otherwise",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "artifacts.versions",
				"x-forge-method-name": "file",
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "getFile" },
				"x-checkfu-mcp": { name: "artifacts_getArtifactFile" },
			}),
	)
	.add(
		HttpApiEndpoint.get("getFileContent", "/v1/artifacts/:artifact_id/versions/:version/content", {
			params: artifactVersionParams,
			query: {
				file: ArtifactPath.annotate({
					description: "Path of the file inside the version, for example index.html",
				}),
			},
			success: RANGED_DOWNLOAD,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Download an artifact file")
			.annotate(
				OpenApi.Description,
				"Download one file of an artifact version as its raw bytes, with its content type. Its ETag is the file's sha256. A single HTTP byte range returns 206. A range outside the file returns 416. A matching If-None-Match returns 304. If-Range falls back to the complete file when the validator does not match.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-skip": true,
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "getFileContent" },
			})
			.annotate(OpenApi.Transform, withDownloadAnswers),
	)
	.annotate(OpenApi.Description, "Manage artifacts")
	.middleware(WorkspaceScope)
	.middleware(Authentication)
	.annotateEndpoints(ApiAccess, apiKeys)
	.add(
		HttpApiEndpoint.get("download", "/v1/artifacts/:artifact_id/download", {
			params: artifactParams,
			query: { token: Schema.String },
			success: RANGED_DOWNLOAD,
			error: HandlerErrors,
		})
			.annotate(ApiAccess, ["download_link"])
			.annotate(OpenApi.Summary, "Download an artifact file with a signed link")
			.annotate(OpenApi.Override, {
				"x-forge-skip": true,
				"x-checkfu-endpoint": { group: "artifacts", endpoint: "download" },
			})
			.annotate(OpenApi.Transform, withDownloadAnswers),
	)

const Vaults = HttpApiGroup.make("vaults")
	.add(
		HttpApiEndpoint.post("create", "/v1/vaults", {
			headers: IdempotencyHeaders,
			payload: CreateVaultBody,
			success: VaultResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a vault")
			.annotate(
				OpenApi.Description,
				"Create a vault to hold credentials for agents to use. A new vault is empty: create a connect session for a person to add a credential, then name the vault in vault_ids on a session or automation.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults",
				"x-forge-method-name": "create",
				"x-checkfu-cli": { groupDescription: "Create, update, archive and delete vaults" },
				"x-checkfu-endpoint": { group: "vaults", endpoint: "create" },
				"x-checkfu-mcp": { name: "vaults_createVault", destructive: false },
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/vaults", {
			query: resourceListQuery,
			success: ListVaultsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List vaults")
			.annotate(
				OpenApi.Description,
				"List vaults in creation order, newest first by default. Archived vaults are left out unless include_archived is true.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "vaults", endpoint: "list" },
				"x-checkfu-mcp": { name: "vaults_listVaults" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/vaults/:vault_id", {
			params: vaultParams,
			success: VaultResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a vault")
			.annotate(OpenApi.Description, "Retrieve a vault by ID")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "vaults", endpoint: "get" },
				"x-checkfu-mcp": { name: "vaults_getVault" },
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/vaults/:vault_id", {
			params: vaultParams,
			payload: UpdateVaultBody,
			success: VaultResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update a vault")
			.annotate(OpenApi.Description, "Rename a vault")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "vaults", endpoint: "update" },
				"x-checkfu-mcp": { name: "vaults_updateVault" },
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/vaults/:vault_id", {
			params: vaultParams,
			success: VaultDeleted,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete a vault")
			.annotate(
				OpenApi.Description,
				"Delete a vault and its credentials. The delete is recorded when this returns; erasing the stored secrets may finish in the background. Sessions cannot start new MCP requests using a revoked credential after the change is recorded. Sending the delete again is safe.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "vaults", endpoint: "delete" },
				"x-checkfu-mcp": { name: "vaults_deleteVault" },
			}),
	)
	.add(
		HttpApiEndpoint.post("archive", "/v1/vaults/:vault_id/archive", {
			params: vaultParams,
			query: {
				configuration_sha256: Schema.optionalKey(
					Sha256Hex.annotate({
						description: "Archive only if the current configuration has this SHA-256.",
					}),
				),
			},
			success: VaultResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Archive a vault")
			.annotate(
				OpenApi.Description,
				"Archive a vault and its credentials and return the archived vault. Erasing the stored secrets may finish in the background: custody counts the credentials still storing, held or erasing, and reading the vault again shows the progress. Sessions cannot start new MCP requests using a revoked credential after the change is recorded.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults",
				"x-forge-method-name": "archive",
				"x-checkfu-endpoint": { group: "vaults", endpoint: "archive" },
				"x-checkfu-mcp": { name: "vaults_archiveVault" },
				"x-checkfu-idempotent": true,
			}),
	)
	.add(
		HttpApiEndpoint.post("createCredential", "/v1/vaults/:vault_id/credentials", {
			params: vaultParams,
			headers: IdempotencyHeaders,
			payload: CreateCredentialBody,
			success: CredentialResponse.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a credential")
			.annotate(OpenApi.Description, "Store a credential in a vault. Its secret is never returned.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults.credentials",
				"x-forge-method-name": "create",
				"x-checkfu-cli": {
					groupDescription: "Add, update, archive and delete a vault's credentials",
				},
				"x-checkfu-endpoint": { group: "vaults", endpoint: "createCredential" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.post("createCatalogCredential", "/v1/vaults/:vault_id/catalog_credentials", {
			params: vaultParams,
			headers: IdempotencyHeaders,
			payload: CreateCatalogCredentialBody,
			success: CredentialResponse.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a credential from a catalog service")
			.annotate(
				OpenApi.Description,
				"Check a token with a catalog service, then store it in the vault as a static_secret credential with the service's address as a prefix scope and the service's send rule. A token the service refuses is not stored.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults.catalogCredentials",
				"x-forge-method-name": "create",
				"x-checkfu-cli": { groupDescription: "Add a credential for a catalog app to a vault" },
				"x-checkfu-endpoint": { group: "vaults", endpoint: "createCatalogCredential" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.post("createConnectSession", "/v1/vaults/:vault_id/connect_sessions", {
			params: vaultParams,
			payload: CreateVaultConnectSessionBody,
			success: VaultConnectSession.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotateMerge(omittableBody)
			.annotate(OpenApi.Summary, "Create a vault connect session")
			.annotate(
				OpenApi.Description,
				"Create a short-lived link that lets a person store a credential in this vault for agents to use. The page behind it lists services of the catalog, asks for the chosen one's key or sign-in, checks it with the service and saves it into this vault. For a server that is not in the catalog, a person adds the credential in the Dashboard, the CLI or over the HTTP API. Your API key never reaches the browser.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults.connectSessions",
				"x-forge-method-name": "create",
				"x-checkfu-cli": { groupDescription: "Start a sign-in that stores an account in a vault" },
				"x-checkfu-endpoint": { group: "vaults", endpoint: "createConnectSession" },
				"x-checkfu-mcp": { name: "vaults_createConnectSession", destructive: false },
				"x-checkfu-idempotent": true,
			}),
	)
	.add(
		HttpApiEndpoint.post("callTool", "/v1/vaults/:vault_id/tool_calls", {
			params: vaultParams,
			payload: CallVaultToolBody,
			success: VaultToolCallResult,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Call a connected server's tool")
			.annotate(
				OpenApi.Description,
				"Call one tool of an MCP server with a credential of this vault, without an agent or a model. A tool its server does not mark read-only is refused unless allow_writes is true. The call may take up to five minutes, a request for input from the server is declined, and the audit log records it. A call whose answer did not arrive comes back with is_error true: check the tool before calling it again.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults.toolCalls",
				"x-forge-method-name": "create",
				"x-checkfu-cli": { groupDescription: "Call a tool of a connected MCP server" },
				"x-checkfu-endpoint": { group: "vaults", endpoint: "callTool" },
				"x-checkfu-mcp": { name: "vaults_callTool" },
			}),
	)
	.add(
		HttpApiEndpoint.get("listCredentials", "/v1/vaults/:vault_id/credentials", {
			params: vaultParams,
			query: resourceListQuery,
			success: ListCredentialsResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List credentials")
			.annotate(
				OpenApi.Description,
				"List a vault's credentials in creation order, newest first by default. Archived credentials are left out unless include_archived is true.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults.credentials",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "vaults", endpoint: "listCredentials" },
				"x-checkfu-mcp": { name: "vaults_listCredentials" },
			}),
	)
	.add(
		HttpApiEndpoint.get("getCredential", "/v1/vaults/:vault_id/credentials/:credential_id", {
			params: credentialParams,
			success: CredentialResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a credential")
			.annotate(OpenApi.Description, "Retrieve a credential by ID. Its secret is never returned.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults.credentials",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "vaults", endpoint: "getCredential" },
				"x-checkfu-mcp": { name: "vaults_getCredential" },
			}),
	)
	.add(
		HttpApiEndpoint.post("updateCredential", "/v1/vaults/:vault_id/credentials/:credential_id", {
			params: credentialParams,
			payload: UpdateCredentialBody,
			success: CredentialResponse,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update a credential")
			.annotate(OpenApi.Description, "Rename a credential or replace its secret")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults.credentials",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "vaults", endpoint: "updateCredential" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.delete("deleteCredential", "/v1/vaults/:vault_id/credentials/:credential_id", {
			params: credentialParams,
			success: CredentialDeleted,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete a credential")
			.annotate(
				OpenApi.Description,
				"Delete a credential. The delete is recorded when this returns; erasing its stored secret may finish in the background. Sessions cannot start new MCP requests using a revoked credential after the change is recorded. Sending the delete again is safe.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults.credentials",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "vaults", endpoint: "deleteCredential" },
				"x-checkfu-mcp": { name: "vaults_deleteCredential" },
			}),
	)
	.add(
		HttpApiEndpoint.post(
			"archiveCredential",
			"/v1/vaults/:vault_id/credentials/:credential_id/archive",
			{
				params: credentialParams,
				success: CredentialResponse,
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Archive a credential")
			.annotate(
				OpenApi.Description,
				"Archive a credential and return it. custody is erased once storage confirmed its secret gone, or erasing while that finishes in the background; read the credential again to follow it. Sessions cannot start new MCP requests using a revoked credential after the change is recorded.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "vaults.credentials",
				"x-forge-method-name": "archive",
				"x-checkfu-endpoint": { group: "vaults", endpoint: "archiveCredential" },
				"x-checkfu-mcp": { name: "vaults_archiveCredential" },
				"x-checkfu-idempotent": true,
			}),
	)
	.annotate(OpenApi.Description, "Manage vaults and the credentials they hold")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const Exporters = ExporterApi.middleware(WorkspaceScope).middleware(Authentication)

const GoalId = Schema.String.check(
	Schema.isPattern(/^goal_[0-9a-f]{24}$/u, { expected: "a goal ID returned by goals create" }),
)
const goalParams = { goal_id: GoalId.annotate({ description: "The goal ID." }) }
const GoalResource = Schema.Struct({
	id: GoalId,
	...RunGoalConfig.fields,
	created_at: Schema.DateTimeUtc,
})
const Goals = HttpApiGroup.make("goals")
	.add(
		HttpApiEndpoint.post("create", "/v1/goals", {
			payload: RunGoalConfig,
			success: GoalResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a goal")
			.annotate(
				OpenApi.Description,
				"Measure one agent across versions from now on. Each workspace can have 50 goals. Create a new goal to change the matcher.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "goals",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "goals", endpoint: "create" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": { groupDescription: "Measure agent outcomes by day and version" },
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/goals", {
			success: Schema.Struct({ data: Schema.Array(GoalResource) }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List goals")
			.annotate(OpenApi.Description, "Read all goals in this workspace.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "goals",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "goals", endpoint: "list" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": { groupDescription: "Measure agent outcomes by day and version" },
			}),
	)
	.add(
		HttpApiEndpoint.get("rate", "/v1/goals/:goal_id/rate", {
			params: goalParams,
			query: { page: Schema.optionalKey(NextPage) },
			success: listResponse(
				Schema.Struct({
					day: Schema.String,
					agent_version: PositiveInt,
					runs: NonNegativeInt,
					hits: NonNegativeInt,
					rate: Schema.Finite,
				}),
			),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Read daily goal rates")
			.annotate(
				OpenApi.Description,
				"Read hits divided by measured runs by UTC completion day and agent version, newest day first. Includes only days with measured runs in the retained 90 day index. Compare weeks by dividing total hits by total runs in each week.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "goals",
				"x-forge-method-name": "rate",
				"x-checkfu-endpoint": { group: "goals", endpoint: "rate" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": { groupDescription: "Measure agent outcomes by day and version" },
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/goals/:goal_id", {
			params: goalParams,
			success: Schema.Struct({ id: GoalId, deleted: Schema.Boolean }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete a goal")
			.annotate(
				OpenApi.Description,
				"Stop evaluating this goal and remove its configuration. No sessions or runs are deleted.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "goals",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "goals", endpoint: "delete" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": { groupDescription: "Measure agent outcomes by day and version" },
			}),
	)

	.middleware(WorkspaceScope)
	.middleware(Authentication)

const historyStoreParams = {
	history_store_id: SessionId.annotate({
		description: "The reader session ID, also the ID of its history store.",
	}),
}
const HistoryStoreResource = Schema.Struct({
	id: SessionId,
	type: Schema.Literal("history_store"),
	...HistoryStoreConfig.fields,
})
const HistoryPassage = Schema.Struct({
	session_id: Schema.String,
	seq: PositiveInt,
	turn: PositiveInt,
	author: Schema.Literals(["user", "agent"]),
	text: Schema.String,
	truncated: Schema.Boolean,
})
const HistoryStores = HttpApiGroup.make("history_stores")
	.add(
		HttpApiEndpoint.put("set", "/v1/history_stores/:history_store_id", {
			params: historyStoreParams,
			payload: HistoryStoreConfig,
			success: HistoryStoreResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Set a history store")
			.annotate(
				OpenApi.Description,
				"Grant one reader session access to earlier messages for one actor. Use the reader session ID as the store ID. Replaces the previous grant. Enable history_search and history_read explicitly on the reader agent.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "historyStores",
				"x-forge-method-name": "set",
				"x-checkfu-endpoint": { group: "history_stores", endpoint: "set" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Grant a session access to earlier messages and search them",
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("retrieve", "/v1/history_stores/:history_store_id", {
			params: historyStoreParams,
			success: HistoryStoreResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a history store")
			.annotate(
				OpenApi.Description,
				"Read the actor and source membership granted to the reader session.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "historyStores",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "history_stores", endpoint: "retrieve" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Grant a session access to earlier messages and search them",
				},
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/history_stores/:history_store_id", {
			params: historyStoreParams,
			success: Schema.Struct({ id: SessionId, deleted: Schema.Boolean }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete a history store")
			.annotate(OpenApi.Description, "Revoke access without deleting the original sessions.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "historyStores",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "history_stores", endpoint: "delete" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Grant a session access to earlier messages and search them",
				},
			}),
	)
	.add(
		HttpApiEndpoint.post("search", "/v1/history_stores/:history_store_id/search", {
			params: historyStoreParams,
			payload: Schema.Struct({
				query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({
					description: "Words to search for.",
				}),
			}),
			success: Schema.Struct({
				matches: Schema.Array(HistoryPassage),
				skipped: Schema.Array(Schema.String),
				more: Schema.Boolean,
			}),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Search a history store")
			.annotate(
				OpenApi.Description,
				"Search up to 50 recent member sessions with settled runs for the configured actor. Return ranked passages and the sessions skipped.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "historyStores",
				"x-forge-method-name": "search",
				"x-checkfu-endpoint": { group: "history_stores", endpoint: "search" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Grant a session access to earlier messages and search them",
				},
			}),
	)
	.add(
		HttpApiEndpoint.post("read", "/v1/history_stores/:history_store_id/read", {
			params: historyStoreParams,
			payload: Schema.Struct({
				session_id: SessionId.annotate({ description: "The session ID returned by search." }),
				seq: PositiveInt.annotate({ description: "Event sequence returned by search." }),
			}),
			success: HistoryPassage,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Read a history passage")
			.annotate(
				OpenApi.Description,
				"Read one matching user or agent message by session and event sequence. Membership is checked again on every read.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "historyStores",
				"x-forge-method-name": "read",
				"x-checkfu-endpoint": { group: "history_stores", endpoint: "read" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Grant a session access to earlier messages and search them",
				},
			}),
	)
	.annotate(OpenApi.Description, "Share selected earlier sessions with one reader session.")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const MemoryStores = HttpApiGroup.make("memory_stores")
	.add(
		HttpApiEndpoint.post("create", "/v1/memory_stores", {
			headers: IdempotencyHeaders,
			payload: CreateMemoryStoreBody,
			success: MemoryStoreSnapshot.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a memory store")
			.annotate(
				OpenApi.Description,
				"Create a memory store, where an agent keeps what it should remember between conversations. Sessions can share one store.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "create" },
				"x-checkfu-mcp": { name: "memoryStores_createMemoryStore", destructive: false },
				"x-checkfu-cli": {
					groupDescription: "Create, update, archive and delete memory stores",
					fileFields: ["description"],
					examples: [
						{
							command:
								'checkfu memory-stores create --name "User Preferences" --description "Per-user preferences"',
							description: "Create a memory store",
						},
					],
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/memory_stores", {
			query: {
				page: Schema.optionalKey(
					ResourceListCursor.annotate({
						description: "Opaque page token from the previous response's next_page.",
					}),
				),
				limit: resourceListQuery.limit,
				order: resourceListQuery.order,
				include_archived: resourceListQuery.include_archived,
			},
			success: ListMemoryStoresResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List memory stores")
			.annotate(
				OpenApi.Description,
				"List memory stores in creation order, newest first by default. Archived stores are left out unless include_archived is true; deleted ones never appear.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "list" },
				"x-checkfu-mcp": { name: "memoryStores_listMemoryStores" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/memory_stores/:memory_store_id", {
			params: memoryStoreParams,
			success: MemoryStoreSnapshot,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a memory store")
			.annotate(OpenApi.Description, "Retrieve a memory store by ID")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "get" },
				"x-checkfu-mcp": { name: "memoryStores_getMemoryStore" },
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/memory_stores/:memory_store_id", {
			params: memoryStoreParams,
			payload: UpdateMemoryStoreBody,
			success: MemoryStoreSnapshot,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update a memory store")
			.annotate(OpenApi.Description, "Rename a memory store or change its description")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "update" },
				"x-checkfu-mcp": { name: "memoryStores_updateMemoryStore" },
				"x-checkfu-cli": { fileFields: ["description"] },
			}),
	)
	.add(
		HttpApiEndpoint.post("archive", "/v1/memory_stores/:memory_store_id/archive", {
			params: memoryStoreParams,
			query: {
				configuration_sha256: Schema.optionalKey(
					Sha256Hex.annotate({
						description: "Archive only if the current configuration has this SHA-256.",
					}),
				),
			},
			success: MemoryStoreSnapshot,
			error: GuardedArchiveErrors,
		})
			.annotate(OpenApi.Summary, "Archive a memory store")
			.annotate(
				OpenApi.Description,
				"Make a memory store read-only and stop new sessions from attaching it. An agent whose memory_stores name it starts no new session until you remove it there. Answers 409 while an automation that is not archived mounts it or writes to it.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores",
				"x-forge-method-name": "archive",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "archive" },
				"x-checkfu-idempotent": true,
				"x-checkfu-mcp": { name: "memoryStores_archiveMemoryStore" },
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/memory_stores/:memory_store_id", {
			params: memoryStoreParams,
			success: Schema.Struct({ id: Schema.String, type: Schema.Literal("memory_store_deleted") }),
			error: GuardedArchiveErrors,
		})
			.annotate(OpenApi.Summary, "Delete a memory store")
			.annotate(
				OpenApi.Description,
				"Delete a memory store and make its memories unreachable. Answers 409 while an automation that is not archived uses it.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "delete" },
				"x-checkfu-mcp": { name: "memoryStores_deleteMemoryStore" },
			}),
	)
	.add(
		HttpApiEndpoint.post("createMemory", "/v1/memory_stores/:memory_store_id/memories", {
			params: memoryStoreParams,
			payload: CreateMemoryBody,
			success: MemorySnapshot.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a memory")
			.annotate(
				OpenApi.Description,
				`Create a memory at a path. A store holds at most ${MAX_MEMORIES_PER_STORE} memories: to make room in a full one, delete a memory first. Repeating the same content returns the existing memory. If the path holds different content, the request returns 409.`,
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores.memories",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "createMemory" },
				"x-checkfu-mcp": { name: "memoryStores_createMemory", destructive: false },
				"x-checkfu-cli": {
					groupDescription: "Read and edit the memories in a store",
					fileFields: ["content"],
				},
			})
			.middleware(MemoryBodyLimit),
	)
	.add(
		HttpApiEndpoint.get("listMemories", "/v1/memory_stores/:memory_store_id/memories", {
			params: memoryStoreParams,
			query: {
				page: Schema.optionalKey(MemoryListPage),
				limit: Schema.optionalKey(ListLimitFromString),
				path_prefix: Schema.optionalKey(
					Schema.String.check(Schema.isStartingWith("/"), Schema.isEndingWith("/")).annotate({
						description: "List only memories under this directory. Must start and end with /",
					}),
				),
				depth: Schema.optionalKey(
					Schema.Literals(["0", "1"]).annotate({
						description: "1 lists only the directory's own memories; 0 lists the whole subtree",
					}),
				),
			},
			success: listResponse(MemoryListItem),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List memories")
			.annotate(
				OpenApi.Description,
				"List memories by path, without their content. Follow next_page to continue.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores.memories",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "listMemories" },
				"x-checkfu-mcp": { name: "memoryStores_listMemories" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("getMemory", "/v1/memory_stores/:memory_store_id/memories/:memory_id", {
			params: memoryParams,
			success: MemorySnapshot,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a memory")
			.annotate(OpenApi.Description, "Retrieve a memory with its content")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores.memories",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "getMemory" },
				"x-checkfu-mcp": { name: "memoryStores_getMemory" },
			}),
	)
	.add(
		HttpApiEndpoint.get(
			"listMemoryVersions",
			"/v1/memory_stores/:memory_store_id/memories/:memory_id/versions",
			{
				params: memoryParams,
				query: {
					page: Schema.optionalKey(MemoryListPage),
					limit: Schema.optionalKey(ListLimitFromString),
				},
				success: listResponse(MemoryVersionSummary),
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "List a memory's versions")
			.annotate(
				OpenApi.Description,
				"List the versions saved for a memory, newest first, with who saved each and when. Follow next_page to continue.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores.memories.versions",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "listMemoryVersions" },
				"x-checkfu-mcp": { name: "memoryStores_listMemoryVersions" },
				"x-checkfu-cli": {
					...resourceListCli,
					groupDescription: "List and read the saved versions of a memory",
				},
			}),
	)
	.add(
		HttpApiEndpoint.get(
			"getMemoryVersion",
			"/v1/memory_stores/:memory_store_id/memories/:memory_id/versions/:version_id",
			{
				params: memoryVersionParams,
				success: MemoryVersion,
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Retrieve a memory version")
			.annotate(
				OpenApi.Description,
				"Retrieve one version of a memory with the content it had then. A redacted version answers without content.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores.memories.versions",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "getMemoryVersion" },
				"x-checkfu-mcp": { name: "memoryStores_getMemoryVersion" },
			}),
	)
	.add(
		HttpApiEndpoint.post(
			"redactMemory",
			"/v1/memory_stores/:memory_store_id/memories/:memory_id/redact",
			{
				params: memoryParams,
				payload: RedactMemoryBody,
				success: MemoryVersion,
				error: BodyErrors,
			},
		)
			.annotate(OpenApi.Summary, "Redact a memory")
			.annotate(
				OpenApi.Description,
				"Hide a memory version's content from reads, with a reason. Without a version, the latest one is redacted and the memory's live content becomes a redaction marker, so sessions stop seeing it. An archived store takes a redaction too, and no other change. Redaction hides the content from reads only: its bytes stay in the store's history until the store is deleted.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores.memories",
				"x-forge-method-name": "redact",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "redactMemory" },
				"x-checkfu-mcp": { name: "memoryStores_redactMemory" },
			}),
	)
	.add(
		HttpApiEndpoint.post("updateMemory", "/v1/memory_stores/:memory_store_id/memories/:memory_id", {
			params: memoryParams,
			payload: UpdateMemoryBody,
			success: MemorySnapshot,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update a memory")
			.annotate(
				OpenApi.Description,
				"Change a memory: correct or replace its content, optionally only if it is unchanged since it was read",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores.memories",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "updateMemory" },
				"x-checkfu-mcp": { name: "memoryStores_updateMemory" },
				"x-checkfu-cli": { fileFields: ["content"] },
			})
			.middleware(MemoryBodyLimit),
	)
	.add(
		HttpApiEndpoint.delete(
			"deleteMemory",
			"/v1/memory_stores/:memory_store_id/memories/:memory_id",
			{
				params: memoryParams,
				query: {
					expected_content_sha256: Schema.optionalKey(
						ContentSha256.annotate({
							description: "Delete only if the stored content still has this SHA-256",
						}),
					),
				},
				success: Schema.Struct({ id: Schema.String, type: Schema.Literal("memory_deleted") }),
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Delete a memory")
			.annotate(
				OpenApi.Description,
				"Delete a memory from its store. After that no request returns it or its versions, but their text stays in the store's history until the store is deleted.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "memoryStores.memories",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "memory_stores", endpoint: "deleteMemory" },
				"x-checkfu-mcp": { name: "memoryStores_deleteMemory" },
				"x-checkfu-idempotent": false,
			}),
	)
	.annotate(OpenApi.Description, "Manage memory stores")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const webhookListQuery = {
	...artifactListQuery,
	id: Schema.optionalKey(WebhookId).annotate({
		description: "Filter to a single webhook endpoint ID to check listing readiness in O(1).",
	}),
}

const connectHtml = (description: string) => ({
	description,
	content: { "text/html": { schema: { type: "string" } } },
})
const connectRefusals = {
	401: connectHtml("The link is not valid."),
	404: connectHtml("The link cannot connect that service."),
	409: connectHtml("The workspace is paused (workspace_paused) and saves no new credentials."),
	410: connectHtml("The link has expired, or its vault no longer accepts credentials."),
}
const connectParams = Schema.Struct({ token: Schema.String })

const ConnectPages = HttpApiGroup.make("connect_pages").add(
	HttpApiEndpoint.get("show", "/connect/:token", {
		params: connectParams,
		query: {
			service: Schema.optionalKey(
				Schema.String.annotate({ description: "Catalog entry ID to show the form for" }),
			),
		},
		success: Schema.String.pipe(HttpApiSchema.asText()),
	})
		.annotate(OpenApi.Summary, "Show a connect session's page")
		.annotate(OpenApi.Override, {
			"x-forge-skip": true,
			description:
				"The page an end user opens. The token in the path is the only authorization. It lists the services the link allows, or shows one service's form. The page has no scripts.",
			responses: {
				200: connectHtml("The list of services, or one service's form."),
				...connectRefusals,
			},
		}),
	HttpApiEndpoint.post("submit", "/connect/:token", {
		params: connectParams,
		success: Schema.String.pipe(HttpApiSchema.asText()),
	})
		.annotate(OpenApi.Summary, "Submit a connect session's form")
		.annotate(OpenApi.Override, {
			"x-forge-skip": true,
			description:
				"Checks the submitted key with the service, then saves it into the link's vault. With intent=sign_in, starts the service's OAuth sign-in with the workspace's OAuth client for it instead. The token in the path is the only authorization.",
			requestBody: {
				required: true,
				description:
					"The page's form, up to 16,384 bytes. Each setting is sent as setting.<id>. A sign-in form sends only service and intent=sign_in.",
				content: {
					"application/x-www-form-urlencoded": {
						schema: {
							type: "object",
							required: ["service"],
							additionalProperties: { type: "string" },
						},
					},
				},
			},
			responses: {
				200: connectHtml("The key was saved and the link has no return_url."),
				303: {
					description:
						"The key was saved, and Location is return_url with status and service. For a sign-in, Location is the service's authorization endpoint.",
				},
				400: connectHtml("The service refused the key. The form is shown again."),
				...connectRefusals,
				413: connectHtml("The form exceeds 16,384 bytes."),
				415: connectHtml("The body is not a URL-encoded form."),
			},
		}),
	HttpApiEndpoint.get("callback", "/connect/callback/:issuer", {
		params: Schema.Struct({ issuer: Schema.String }),
		success: Schema.String.pipe(HttpApiSchema.asText()),
	})
		.annotate(OpenApi.Summary, "Finish a connect page sign-in")
		.annotate(OpenApi.Override, {
			"x-forge-skip": true,
			description:
				"Where a service sends the end user back after OAuth sign-in. The path names the authorization server. The signed state, bound to the connect link, its vault, the service and a single-use attempt, is the only authorization. The code is exchanged with the OAuth client's secret and the tokens are saved in the link's vault as an api_oauth credential.",
			responses: {
				200: connectHtml("The credential was saved and the link has no return_url."),
				303: {
					description: "The credential was saved. Location is return_url with status and service.",
				},
				400: connectHtml(
					"The state is forged or was already used, the attempt expired, or the service returned an error.",
				),
				409: connectRefusals[409],
				410: connectHtml(
					"The link has expired, its vault no longer accepts credentials, or the OAuth client changed.",
				),
				502: connectHtml("The service did not issue tokens."),
			},
		}),
)

const Webhooks = HttpApiGroup.make("webhooks")
	.add(
		HttpApiEndpoint.post("create", "/v1/webhooks", {
			headers: IdempotencyHeaders,
			payload: CreateWebhookBody,
			success: WebhookCreatedResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Create a webhook")
			.annotate(
				OpenApi.Description,
				"Notify your server when something happens, such as when a session finishes its turn or a run fails: register an HTTPS endpoint for the event types you name, and return its Standard Webhooks signing secret once.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "webhooks",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "webhooks", endpoint: "create" },
				"x-checkfu-mcp": { name: "webhooks_createWebhook", destructive: false },
				"x-checkfu-cli": {
					groupDescription: "Create, pause, test and rotate outgoing webhooks",
					examples: [
						{
							command:
								'checkfu webhooks create --url "https://hooks.example.com/checkfu" --event-types \'["session.status_idled","automation_run.failed"]\'',
							description: "Create a webhook subscribed to session and automation events",
						},
					],
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/webhooks", {
			query: webhookListQuery,
			success: ListWebhooksResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List webhooks")
			.annotate(
				OpenApi.Description,
				"List webhook endpoints in creation order, newest first by default, each with its status and recent failures. An endpoint that failed for a day, or answered with a redirect, is turned off and stops sending until you resume it. Deleted endpoints never appear.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "webhooks",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "webhooks", endpoint: "list" },
				"x-checkfu-mcp": { name: "webhooks_listWebhooks" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/webhooks/:webhook_id", {
			params: webhookParams,
			success: WebhookResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a webhook")
			.annotate(OpenApi.Description, "Retrieve a webhook endpoint by ID")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "webhooks",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "webhooks", endpoint: "get" },
				"x-checkfu-mcp": { name: "webhooks_getWebhook" },
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/webhooks/:webhook_id", {
			params: webhookParams,
			payload: UpdateWebhookBody,
			success: WebhookResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Update a webhook")
			.annotate(
				OpenApi.Description,
				"Update a webhook endpoint's URL, description, or subscribed event types, and optionally reactivate it.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "webhooks",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "webhooks", endpoint: "update" },
				"x-checkfu-mcp": { name: "webhooks_updateWebhook" },
			}),
	)
	.add(
		HttpApiEndpoint.post("pause", "/v1/webhooks/:webhook_id/pause", {
			params: webhookParams,
			success: WebhookResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Pause a webhook")
			.annotate(
				OpenApi.Description,
				"Turn a webhook off for a while: pause deliveries to its endpoint without deleting it.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "webhooks",
				"x-forge-method-name": "pause",
				"x-checkfu-endpoint": { group: "webhooks", endpoint: "pause" },
				"x-checkfu-mcp": { name: "webhooks_pauseWebhook" },
				"x-checkfu-idempotent": true,
			}),
	)
	.add(
		HttpApiEndpoint.post("resume", "/v1/webhooks/:webhook_id/resume", {
			params: webhookParams,
			success: WebhookResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Resume a webhook")
			.annotate(
				OpenApi.Description,
				"Turn a paused or auto-disabled webhook endpoint back on and clear its failure window.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "webhooks",
				"x-forge-method-name": "resume",
				"x-checkfu-endpoint": { group: "webhooks", endpoint: "resume" },
				"x-checkfu-mcp": { name: "webhooks_resumeWebhook" },
				"x-checkfu-idempotent": true,
			}),
	)
	.add(
		HttpApiEndpoint.post("rotateSecret", "/v1/webhooks/:webhook_id/rotate_secret", {
			params: webhookParams,
			headers: IdempotencyHeaders,
			success: WebhookSecretRotatedResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Rotate a webhook signing secret")
			.annotate(
				OpenApi.Description,
				"Generate a new signing secret for a webhook endpoint and return it once. The previous signing secret continues to be included in webhook-signature for 24 hours; overlapping rotations during an active grace period return 409 Conflict.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "webhooks",
				"x-forge-method-name": "rotateSecret",
				"x-checkfu-endpoint": { group: "webhooks", endpoint: "rotateSecret" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.post("test", "/v1/webhooks/:webhook_id/test", {
			params: webhookParams,
			success: WebhookDeliveryResource.pipe(HttpApiSchema.status(201)),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Send a test webhook event")
			.annotate(
				OpenApi.Description,
				"Queue a signed webhook.test delivery for an active webhook endpoint.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "webhooks",
				"x-forge-method-name": "test",
				"x-checkfu-endpoint": { group: "webhooks", endpoint: "test" },
				"x-checkfu-mcp": { name: "webhooks_testWebhook" },
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/webhooks/:webhook_id", {
			params: webhookParams,
			success: WebhookDeletedResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Delete a webhook")
			.annotate(
				OpenApi.Description,
				"Delete a webhook endpoint, discard its signing secrets, and purge its delivery queue.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "webhooks",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "webhooks", endpoint: "delete" },
				"x-checkfu-mcp": { name: "webhooks_deleteWebhook" },
			}),
	)
	.add(
		HttpApiEndpoint.get("listDeliveries", "/v1/webhooks/:webhook_id/deliveries", {
			params: webhookParams,
			query: webhookDeliveryListQuery,
			success: ListWebhookDeliveriesResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List webhook deliveries")
			.annotate(
				OpenApi.Description,
				"List recent delivery attempts for a webhook endpoint, newest first.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "webhooks.deliveries",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "webhooks", endpoint: "listDeliveries" },
				"x-checkfu-mcp": { name: "webhooks_listDeliveries" },
				"x-checkfu-cli": {
					groupDescription: "Inspect and replay webhook deliveries",
					...resourceListCli,
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("getDelivery", "/v1/webhooks/:webhook_id/deliveries/:delivery_id", {
			params: webhookDeliveryParams,
			success: WebhookDeliveryResource,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Retrieve a webhook delivery")
			.annotate(OpenApi.Description, "Retrieve one delivery record for a webhook endpoint.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "webhooks.deliveries",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "webhooks", endpoint: "getDelivery" },
				"x-checkfu-mcp": { name: "webhooks_getDelivery" },
			}),
	)
	.add(
		HttpApiEndpoint.post(
			"redeliver",
			"/v1/webhooks/:webhook_id/deliveries/:delivery_id/redeliver",
			{
				params: webhookDeliveryParams,
				success: WebhookDeliveryResource.pipe(HttpApiSchema.status(201)),
				error: HandlerErrors,
			},
		)
			.annotate(OpenApi.Summary, "Redeliver a webhook event")
			.annotate(
				OpenApi.Description,
				"Send a webhook delivery again, such as one that failed: queue a fresh attempt with the same payload.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "webhooks.deliveries",
				"x-forge-method-name": "redeliver",
				"x-checkfu-endpoint": { group: "webhooks", endpoint: "redeliver" },
				"x-checkfu-mcp": { name: "webhooks_redeliver" },
			}),
	)
	.annotate(OpenApi.Description, "Manage outbound webhooks")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

/** Request body schema for creating a new workspace. */
export const CreateWorkspaceBody = Schema.Struct({
	name: WorkspaceName.check(isNotBlank("Workspace name"), hasNoControlCharacters).annotate({
		description: "Human-readable workspace name.",
	}),
	description: Schema.optionalKey(
		Schema.NullOr(WorkspaceDescription).annotate({
			description: "Optional description of the workspace.",
		}),
	),
	metadata: Schema.optionalKey(
		ResourceMetadataInput.annotate({ description: "Key-value metadata for the workspace." }),
	),
})
/** Decoded request body type for creating a new workspace. */
export type CreateWorkspaceBody = typeof CreateWorkspaceBody.Type

const WorkspaceModelInput = Schema.Struct({
	id: ModelIdInput.annotate({ description: "Model ID, as an agent names one." }),
	provider_credential_id: Schema.optionalKey(Schema.NullOr(ProviderCredentialId)).annotate({
		description:
			"The saved credential the model runs on. Null uses deployment credentials. Unset uses the one saved credential of the model's provider when the deployment has none.",
	}),
})

/** Request body schema for updating a workspace's name, description, metadata, or admission. */
export const UpdateWorkspaceBody = Schema.Struct({
	name: Schema.optionalKey(
		Schema.NullOr(
			WorkspaceName.check(isNotBlank("Workspace name"), hasNoControlCharacters),
		).annotate({
			description: "Updated workspace name.",
		}),
	),
	description: Schema.optionalKey(
		Schema.NullOr(WorkspaceDescription).annotate({
			description: "Updated workspace description. Null clears the description.",
		}),
	),
	metadata: Schema.optionalKey(
		Schema.NullOr(ResourceMetadataPatch).annotate({
			description: "Patch metadata. Null values remove keys. A null map clears metadata.",
		}),
	),
	admission: Schema.optionalKey(
		Schema.Struct({
			new_work: WorkspaceNewWork,
			reason: Schema.optionalKey(Schema.NullOr(WorkspaceAdmissionReason)),
			stop_running_work: Schema.optionalKey(
				Schema.Boolean.annotate({
					description:
						"With new_work paused, also interrupt every running turn and cancel every queued, running or waiting automation run. The stop continues after the response; admission.stop reports when it completes.",
				}),
			),
		}).annotate({
			description:
				"Pause or resume new work. Root API key only. A paused workspace refuses new turns, runs, and machines with workspace_paused and leaves running work alone unless stop_running_work is set, except that a process left running ends when its machine is next checked for idleness. An omitted reason is cleared.",
		}),
	),
	limits: Schema.optionalKey(
		Schema.Struct({
			requests_per_minute: Schema.optionalKey(WorkspaceRequestsPerMinute),
			max_running_sessions: Schema.optionalKey(WorkspaceMaxRunningSessions),
			when_full: Schema.optionalKey(Schema.Literals(["reject", "queue"])),
		}).annotate({
			description:
				"Change the workspace's request rate or concurrent running-session ceiling. Root API key only. An omitted field keeps its value. The default workspace's request rate cannot change.",
		}),
	),
	event_archive_after_turns: Schema.optionalKey(WorkspaceEventArchiveAfterTurns),
	default_model: Schema.optionalKey(
		Schema.NullOr(WorkspaceModelInput).annotate({
			description: `The model of agents whose model is "${WORKSPACE_DEFAULT_MODEL}". Root API key only. Sessions that are open keep theirs. Null clears it, and is refused with 409 while an active agent runs on it.`,
		}),
	),
	default_fast_model: Schema.optionalKey(
		Schema.NullOr(WorkspaceModelInput).annotate({
			description: `The model of agents whose model is "${WORKSPACE_FAST_MODEL}", under the same rules as default_model.`,
		}),
	),
})
/** Decoded request body type for updating a workspace. */
export type UpdateWorkspaceBody = typeof UpdateWorkspaceBody.Type

const workspaceParams = {
	workspace_id: WorkspaceId.annotate({ description: "Workspace ID" }),
}

const MemberId = Schema.String.check(
	Schema.isPattern(/^mem_[0-9a-f]{24}$/u, { expected: "a workspace member ID" }),
).annotate({ description: "The workspace member ID." })
const MemberInput = Schema.Struct({
	identifier: Schema.String.check(
		Schema.isMaxLength(254),
		Schema.isPattern(/^\S(?:.*\S)?$/u, {
			expected: "a name or email without surrounding whitespace",
		}),
	).annotate({ description: "A distinct name or email in this workspace." }),
	display_name: Schema.String.check(
		Schema.isMaxLength(120),
		Schema.isPattern(/\S/u, { expected: "a display name" }),
	).annotate({ description: "Name to show in the members list." }),
	role: MemberRole.annotate({ description: "The permissions this member has." }),
})
const MemberResource = Schema.Struct({
	...MemberInput.fields,
	id: MemberId,
	created_at: Schema.DateTimeUtc,
})
const MemberList = Schema.Struct({
	revision: Schema.Int,
	watermark: Schema.NullOr(Schema.Int),
	members: Schema.Array(MemberResource),
})
const memberParams = { ...workspaceParams, member_id: MemberId }
const InviteId = Schema.String.check(
	Schema.isPattern(/^inv_[0-9a-f]{24}$/u, { expected: "a workspace invitation ID" }),
).annotate({ description: "The invitation ID." })
const InviteInput = Schema.Struct({
	...MemberInput.fields,
	display_name: Schema.optionalKey(MemberInput.fields.display_name),
})
const InviteResource = Schema.Struct({
	...MemberInput.fields,
	id: InviteId,
	workspace_id: WorkspaceId,
	created_by: Schema.String,
	created_at: Schema.DateTimeUtc,
	expires_at: Schema.DateTimeUtc,
})
const InviteToken = Schema.String.check(
	Schema.isPattern(/^invite_[A-Za-z0-9_-]{43}$/u, { expected: "an invitation token" }),
)
const CreatedInvite = Schema.Struct({
	...InviteResource.fields,
	token: InviteToken,
	accept_url: Schema.String,
})
const InvitePage = HttpApiGroup.make("invite_page").add(
	HttpApiEndpoint.get("show", "/v1/invites/accept", {
		success: Schema.String.pipe(HttpApiSchema.asText()),
	})
		.annotate(OpenApi.Summary, "Open the invitation confirmation page")
		.annotate(OpenApi.Override, {
			"x-forge-skip": true,
			responses: { 200: connectHtml("Confirm before redeeming the token in the link fragment.") },
		}),
)
const Invitation = HttpApiGroup.make("invitation").add(
	HttpApiEndpoint.post("accept", "/v1/invites/accept", {
		payload: Schema.Struct({ token: InviteToken }),
		success: Schema.Struct({ member: MemberResource, api_key: ApiKey }).pipe(
			HttpApiSchema.status(201),
		),
		error: BodyErrors,
	})
		.annotate(OpenApi.Summary, "Accept a workspace invitation")
		.annotate(
			OpenApi.Description,
			"Redeem the invitation token once. Save the returned member key now. Its secret cannot be retrieved again.",
		)
		.annotate(OpenApi.Override, { "x-forge-skip": true }),
)
const Invites = HttpApiGroup.make("workspace_invites")
	.add(
		HttpApiEndpoint.post("create", "/v1/workspaces/:workspace_id/invites", {
			params: workspaceParams,
			payload: InviteInput,
			success: CreatedInvite.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Invite a workspace member")
			.annotate(
				OpenApi.Description,
				"Invite a workspace member. The invitation link works once and expires after 24 hours.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces.invites",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "workspace_invites", endpoint: "create" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Invite people to a workspace and revoke pending invitations",
				},
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/workspaces/:workspace_id/invites/:invite_id", {
			params: { ...workspaceParams, invite_id: InviteId },
			success: Schema.Struct({ id: InviteId, deleted: Schema.Boolean }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Revoke a workspace invitation")
			.annotate(
				OpenApi.Description,
				"Revoke a workspace invitation. The invitation link works once and expires after 24 hours.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces.invites",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "workspace_invites", endpoint: "delete" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Invite people to a workspace and revoke pending invitations",
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/workspaces/:workspace_id/invites", {
			params: workspaceParams,
			success: Schema.Struct({ data: Schema.Array(InviteResource) }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List pending workspace invitations")
			.annotate(
				OpenApi.Description,
				"List pending workspace invitations. The invitation link works once and expires after 24 hours.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces.invites",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "workspace_invites", endpoint: "list" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Invite people to a workspace and revoke pending invitations",
				},
			}),
	)
	.middleware(WorkspaceScope)
	.middleware(Authentication)
const Members = HttpApiGroup.make("workspace_members")
	.add(
		HttpApiEndpoint.post("create", "/v1/workspaces/:workspace_id/members", {
			params: workspaceParams,
			payload: MemberInput,
			success: MemberResource.pipe(HttpApiSchema.status(201)),
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Add a workspace member")
			.annotate(
				OpenApi.Description,
				"Add a workspace member. Changes take effect on the next request made with a member key.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces.members",
				"x-forge-method-name": "create",
				"x-checkfu-endpoint": { group: "workspace_members", endpoint: "create" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Add members, change roles and synchronize membership",
				},
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/workspaces/:workspace_id/members/:member_id", {
			params: memberParams,
			success: Schema.Struct({ id: MemberId, deleted: Schema.Boolean }),
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "Remove a workspace member")
			.annotate(
				OpenApi.Description,
				"Remove a workspace member. Changes take effect on the next request made with a member key.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces.members",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "workspace_members", endpoint: "delete" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Add members, change roles and synchronize membership",
				},
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/workspaces/:workspace_id/members", {
			params: workspaceParams,
			success: MemberList,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List workspace members")
			.annotate(
				OpenApi.Description,
				"List workspace members. Changes take effect on the next request made with a member key.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces.members",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "workspace_members", endpoint: "list" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Add members, change roles and synchronize membership",
				},
			}),
	)
	.add(
		HttpApiEndpoint.post("sync", "/v1/workspaces/:workspace_id/members/sync", {
			params: workspaceParams,
			payload: Schema.Struct({
				revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
					description: "Current membership revision.",
				}),
				watermark: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
					description: "Increasing source sequence number.",
				}),
				members: Schema.Array(MemberInput)
					.check(Schema.isMaxLength(100))
					.annotate({ description: "Complete active membership, replacing the previous list." }),
			}),
			success: MemberList,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Synchronize workspace members")
			.annotate(
				OpenApi.Description,
				"Synchronize workspace members. Changes take effect on the next request made with a member key.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces.members",
				"x-forge-method-name": "sync",
				"x-checkfu-endpoint": { group: "workspace_members", endpoint: "sync" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Add members, change roles and synchronize membership",
				},
			}),
	)
	.add(
		HttpApiEndpoint.patch("update", "/v1/workspaces/:workspace_id/members/:member_id", {
			params: memberParams,
			payload: Schema.Struct({ role: MemberInput.fields.role }),
			success: MemberResource,
			error: BodyErrors,
		})
			.annotate(OpenApi.Summary, "Change a workspace role")
			.annotate(
				OpenApi.Description,
				"Change a workspace role. Changes take effect on the next request made with a member key.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces.members",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "workspace_members", endpoint: "update" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": {
					groupDescription: "Add members, change roles and synchronize membership",
				},
			}),
	)
	.middleware(WorkspaceScope)
	.middleware(Authentication)
const workspaceListQuery = {
	...resourceListQuery,
	name: Schema.optionalKey(
		Schema.String.check(Schema.isMaxCodePoints(256)).annotate({
			description: "Filter workspaces whose name contains this substring (case-insensitive).",
		}),
	),
}

const Workspaces = HttpApiGroup.make("workspaces")
	.add(
		HttpApiEndpoint.post("create", "/v1/workspaces", {
			headers: IdempotencyHeaders,
			payload: CreateWorkspaceBody,
			success: Workspace.pipe(HttpApiSchema.status(201)),
			error: [...BodyErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Create a workspace")
			.annotate(
				OpenApi.Description,
				"Create an isolated workspace for agents, sessions, and resources.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces",
				"x-forge-method-name": "create",
				"x-checkfu-cli": {
					groupDescription: "Create, update, archive, restore and delete workspaces",
				},
				"x-checkfu-endpoint": { group: "workspaces", endpoint: "create" },
				"x-checkfu-mcp": { name: "workspaces_createWorkspace", destructive: false },
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/workspaces", {
			query: workspaceListQuery,
			success: ListWorkspacesResponse,
			error: HandlerErrors,
		})
			.annotate(OpenApi.Summary, "List workspaces")
			.annotate(
				OpenApi.Description,
				"List workspaces in creation order, newest first by default. Archived workspaces are excluded unless include_archived is true.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "workspaces", endpoint: "list" },
				"x-checkfu-mcp": { name: "workspaces_listWorkspaces" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/workspaces/:workspace_id", {
			params: workspaceParams,
			success: Workspace,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Retrieve a workspace")
			.annotate(OpenApi.Description, "Retrieve a workspace by ID.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "workspaces", endpoint: "get" },
				"x-checkfu-mcp": { name: "workspaces_getWorkspace" },
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/workspaces/:workspace_id", {
			params: workspaceParams,
			payload: UpdateWorkspaceBody,
			success: Workspace,
			error: [...BodyErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Update a workspace")
			.annotate(
				OpenApi.Description,
				"Update a workspace's name, description, metadata or limits, set its default models, or pause and resume its new work. A pause with stop_running_work also stops everything that runs in the workspace: running turns are interrupted and unfinished automation runs are cancelled.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "workspaces", endpoint: "update" },
				"x-checkfu-mcp": { name: "workspaces_updateWorkspace" },
			}),
	)
	.annotateEndpoints(ApiAccess, apiKeys)
	.add(
		HttpApiEndpoint.post("archive", "/v1/workspaces/:workspace_id/archive", {
			params: workspaceParams,
			success: Workspace,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(ApiAccess, rootKey)
			.annotate(OpenApi.Summary, "Archive a workspace")
			.annotate(
				OpenApi.Description,
				"Archive a non-default workspace. Archived workspaces cannot be mutated until restored.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces",
				"x-forge-method-name": "archive",
				"x-checkfu-endpoint": { group: "workspaces", endpoint: "archive" },
				"x-checkfu-mcp": { name: "workspaces_archiveWorkspace" },
				"x-checkfu-idempotent": true,
			}),
	)
	.add(
		HttpApiEndpoint.post("restore", "/v1/workspaces/:workspace_id/restore", {
			params: workspaceParams,
			success: Workspace,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(ApiAccess, rootKey)
			.annotate(OpenApi.Summary, "Restore a workspace")
			.annotate(OpenApi.Description, "Restore an archived workspace to active status.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces",
				"x-forge-method-name": "restore",
				"x-checkfu-endpoint": { group: "workspaces", endpoint: "restore" },
				"x-checkfu-mcp": { name: "workspaces_restoreWorkspace" },
				"x-checkfu-idempotent": true,
			}),
	)
	.add(
		HttpApiEndpoint.delete("delete", "/v1/workspaces/:workspace_id", {
			params: workspaceParams,
			success: DeletedWorkspace,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(ApiAccess, rootKey)
			.annotate(OpenApi.Summary, "Delete a workspace")
			.annotate(
				OpenApi.Description,
				"Delete a non-default workspace and purge its sessions with their workspace files, vaults with their secrets, usage and audit records, and cancel its unsettled automation runs. The purge continues after the response: the workspace reads with status erasing until it is done, then as not found. Sending the delete again is safe.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "workspaces",
				"x-forge-method-name": "delete",
				"x-checkfu-endpoint": { group: "workspaces", endpoint: "delete" },
				"x-checkfu-mcp": { name: "workspaces_deleteWorkspace" },
			}),
	)
	.annotate(OpenApi.Description, "Manage workspaces")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

/** Request body schema for creating a named API key with optional workspace scoping. */
export const CreateApiKeyBody = Schema.Struct({
	member_id: Schema.optionalKey(MemberId),
	name: ApiKeyName.check(isNotBlank("API key name"), hasNoControlCharacters).annotate({
		description: "A name that says where the key is used.",
	}),
	workspace_id: Schema.optionalKey(
		WorkspaceId.annotate({
			description:
				"Optional workspace ID to scope this key to. Omit for a deployment-wide named key.",
		}),
	),
	expires_at: Schema.optionalKey(
		Schema.String.check(
			Schema.isPattern(
				/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/u,
				{ expected: "an RFC 3339 time such as 2027-01-01T00:00:00Z" },
			),
		).annotate({
			description:
				"When the key stops working: an RFC 3339 time in the future. Omit for a key that does not expire.",
		}),
	),
	scopes: Schema.optionalKey(
		Schema.Array(ApiKeyScope).check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
			description:
				"What the key may do: <group>:read for the group's GET operations and <group>:write for the rest, such as sessions:read or agents:write. Omit for a key that may do everything its workspace can.",
		}),
	),
})
/** Decoded request body type for creating a named API key. */
export type CreateApiKeyBody = typeof CreateApiKeyBody.Type

const apiKeyParams = {
	api_key_id: ApiKeyId.annotate({ description: "API key ID" }),
}

const ApiKeys = HttpApiGroup.make("api_keys")
	.add(
		HttpApiEndpoint.post("create", "/v1/api_keys", {
			payload: CreateApiKeyBody,
			success: ApiKey.pipe(HttpApiSchema.status(201)),
			error: [...BodyErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Create an API key")
			.annotate(
				OpenApi.Description,
				"Create a named API key. The response holds the key in `secret`, the only time it is returned.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "apiKeys",
				"x-forge-method-name": "create",
				"x-checkfu-cli": { groupDescription: "Create, list and archive API keys" },
				"x-checkfu-endpoint": { group: "api_keys", endpoint: "create" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/api_keys", {
			query: {
				...resourceListQuery,
				workspace_id: Schema.optionalKey(
					WorkspaceId.annotate({
						description: "Filter to API keys scoped to this workspace ID.",
					}),
				),
			},
			success: ListApiKeysResponse,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "List API keys")
			.annotate(
				OpenApi.Description,
				"List named API keys in creation order, newest first by default. Archived keys are excluded unless include_archived is true.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "apiKeys",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "api_keys", endpoint: "list" },
				"x-checkfu-mcp": false,
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/api_keys/:api_key_id", {
			params: apiKeyParams,
			success: ApiKey,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Retrieve an API key")
			.annotate(
				OpenApi.Description,
				"Retrieve a named API key by ID. The key itself is not returned.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "apiKeys",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "api_keys", endpoint: "get" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.post("archive", "/v1/api_keys/:api_key_id/archive", {
			params: apiKeyParams,
			success: ApiKey,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Archive an API key")
			.annotate(
				OpenApi.Description,
				"Archive a named API key. It stops authenticating at once and cannot be restored.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "apiKeys",
				"x-forge-method-name": "archive",
				"x-checkfu-endpoint": { group: "api_keys", endpoint: "archive" },
				"x-checkfu-mcp": false,
				"x-checkfu-idempotent": true,
			}),
	)
	.annotate(
		OpenApi.Description,
		"Manage named API keys. Only the deployment's root key may call these routes.",
	)
	.middleware(Authentication)

/** Request body schema for sealing or rotating stored secrets under the active vault encryption key. */
export const RewrapCustodyBody = Schema.Struct({
	direction: Schema.Literals(["seal", "rotate"]).annotate({
		description:
			'"rotate" seals every secret again under the first key of CHECKFU_VAULT_ENCRYPTION_KEYS when an older key sealed it. "seal" encrypts secrets still stored in plaintext.',
	}),
	cursor: Schema.optionalKey(
		Schema.String.annotate({
			description: "The next_cursor of the previous call. Omit to start a sweep.",
		}),
	),
})
/** Decoded request body type for a custody rewrap. */
export type RewrapCustodyBody = typeof RewrapCustodyBody.Type

/** One page of a custody rewrap sweep and the stored secrets it touched. */
export const CustodyRewrap = Schema.Struct({
	type: Schema.Literal("custody_rewrap"),
	updated: NonNegativeInt.annotate({ description: "Secrets sealed again in this call." }),
	skipped: NonNegativeInt.annotate({
		description: "Secrets that already were as the direction asks.",
	}),
	locked: NonNegativeInt.annotate({
		description:
			"Secrets no configured key opens, which stay as they are, and those of a part of the deployment that still runs the previous deploy, which can take up to 24 hours. A later sweep reaches the second kind.",
	}),
	next_cursor: Schema.NullOr(Schema.String).annotate({
		description: "Pass it to continue the sweep; null once every vault and session is done.",
	}),
})
/** Decoded response type for one page of a custody rewrap sweep. */
export type CustodyRewrap = typeof CustodyRewrap.Type

const Custody = HttpApiGroup.make("custody")
	.add(
		HttpApiEndpoint.post("rewrap", "/v1/custody/rewrap", {
			payload: RewrapCustodyBody,
			success: CustodyRewrap,
			error: [...BodyErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Rewrap stored secrets")
			.annotate(
				OpenApi.Description,
				"Seal every stored secret (vault credentials, OAuth grants and apps, model provider keys, caller signing keys, trace exporter headers and session repository tokens) under the active vault encryption key, one page of a workspace's vaults or of sessions per call. To rotate keys: put the new key first in CHECKFU_VAULT_ENCRYPTION_KEYS and keep the old one after it, deploy, and call this with direction rotate until next_cursor is null. Repeat the whole sweep until one adds up to 0 updated and 0 locked, then remove the old key and deploy again.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "custody",
				"x-forge-method-name": "rewrap",
				"x-checkfu-cli": {
					groupDescription: "Rewrap the stored secrets under the current custody key",
				},
				"x-checkfu-endpoint": { group: "custody", endpoint: "rewrap" },
				"x-checkfu-mcp": false,
			}),
	)
	.annotate(
		OpenApi.Description,
		"Manage the encryption of stored secrets. Only the deployment's root key may call these routes.",
	)
	.middleware(Authentication)

/** Request body schema for creating a spend or token usage budget. */
export const CreateBudgetBody = Schema.Struct({
	name: BudgetName.check(isNotBlank("Budget name"), hasNoControlCharacters).annotate({
		description: "Human-readable name for the budget.",
	}),
	scope_kind: Schema.optionalKey(
		BudgetScopeKind.annotate({
			description:
				'Scope of spend tracked by this budget: "workspace" (default), "agent", or "session".',
		}),
	),
	scope_resource_id: Schema.optionalKey(
		Schema.NullOr(ResourceId).annotate({
			description: "Target agent_id or session_id when scope_kind is agent or session.",
		}),
	),
	metric: Schema.optionalKey(
		BudgetMetric.annotate({
			description:
				'Tracked unit: "total_spend_micro_usd" (default), millionths of a US dollar, "total_tokens", "machine_ms", the milliseconds sessions\' machines spent working, a process left running included, "agent_ms", the milliseconds their turns spent running, or "storage_bytes", the bytes the workspace stores in files, artifacts and memories as of the last daily count (workspace scope, action alert).',
		}),
	),
	window_kind: Schema.optionalKey(
		BudgetWindowKind.annotate({
			description: 'Budget reset cadence: "daily", "monthly" (default), or "lifetime".',
		}),
	),
	soft_limit: Schema.optionalKey(
		NonNegativeInt.annotate({
			description:
				"Warning threshold in the same units as hard_limit (defaults to 80% of it, and at least 1).",
		}),
	),
	hard_limit: PositiveInt.annotate({
		description:
			"Maximum threshold in metric units before the configured action fires. For total_spend_micro_usd the unit is a millionth of a US dollar: 5000000 is 5 dollars.",
	}),
	action: Schema.optionalKey(
		BudgetAction.annotate({
			description: 'Action when hard_limit is reached: "alert" (default) or "block".',
		}),
	),
	dry_run: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Preview the new budget and its effect without saving it or reserving the idempotency key. The returned ID is temporary.",
		}),
	),
})
/** Decoded request body type for creating a usage budget. */
export type CreateBudgetBody = typeof CreateBudgetBody.Type

/** Request body schema for updating a budget's name, thresholds, or enforcement action. */
export const UpdateBudgetBody = Schema.Struct({
	confirm: Schema.optionalKey(
		Schema.Boolean.annotate({
			description:
				"Set true and give a reason to confirm a change that would immediately start blocking model requests.",
		}),
	),
	name: Schema.optionalKey(
		BudgetName.check(isNotBlank("Budget name"), hasNoControlCharacters).annotate({
			description: "Updated budget name.",
		}),
	),
	soft_limit: Schema.optionalKey(
		NonNegativeInt.annotate({
			description:
				"Updated soft threshold in metric units. Left out, a threshold at the default 80% of the old hard_limit moves to 80% of the new one, and any other value stays unless hard_limit is lower.",
		}),
	),
	hard_limit: Schema.optionalKey(
		PositiveInt.annotate({
			description:
				"Updated hard threshold in metric units. For total_spend_micro_usd, 5000000 is 5 dollars.",
		}),
	),
	action: Schema.optionalKey(
		BudgetAction.annotate({ description: 'Updated hard-limit action: "alert" or "block".' }),
	),
	dry_run: Schema.optionalKey(
		Schema.Boolean.annotate({
			description: "Answer with the budget as it would be, and with its effect, and save nothing.",
		}),
	),
	reason: Schema.optionalKey(
		Schema.String.check(isNotBlank("Reason"), Schema.isMaxLength(500)).annotate({
			description: "Why the budget changes, kept in the audit log.",
		}),
	),
})
/** Decoded request body type for updating a usage budget. */
export type UpdateBudgetBody = typeof UpdateBudgetBody.Type

const budgetParams = {
	budget_id: BudgetId.annotate({ description: "Budget ID" }),
}

const Budgets = HttpApiGroup.make("budgets")
	.add(
		HttpApiEndpoint.post("create", "/v1/budgets", {
			headers: IdempotencyHeaders,
			payload: CreateBudgetBody,
			success: Budget.pipe(HttpApiSchema.status(201)),
			error: [...BodyErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Create a budget")
			.annotate(
				OpenApi.Description,
				"Create a workspace, agent, or session spend/token budget with alert or hard-block enforcement.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "budgets",
				"x-forge-method-name": "create",
				"x-checkfu-cli": { groupDescription: "Create, pause, resume and archive spending budgets" },
				"x-checkfu-endpoint": { group: "budgets", endpoint: "create" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.get("list", "/v1/budgets", {
			query: resourceListQuery,
			success: ListBudgetsResponse,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "List budgets")
			.annotate(
				OpenApi.Description,
				"List budgets, the limits on what the workspace, an agent or a session may spend, in creation order, newest first by default. Archived budgets are left out unless include_archived is true.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "budgets",
				"x-forge-method-name": "list",
				"x-checkfu-endpoint": { group: "budgets", endpoint: "list" },
				"x-checkfu-mcp": { name: "budgets_listBudgets" },
				"x-checkfu-cli": resourceListCli,
			}),
	)
	.add(
		HttpApiEndpoint.get("get", "/v1/budgets/:budget_id", {
			params: budgetParams,
			success: Budget,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Retrieve a budget")
			.annotate(OpenApi.Description, "Retrieve a budget in the current workspace by ID.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "budgets",
				"x-forge-method-name": "retrieve",
				"x-checkfu-endpoint": { group: "budgets", endpoint: "get" },
				"x-checkfu-mcp": { name: "budgets_getBudget" },
			}),
	)
	.add(
		HttpApiEndpoint.post("update", "/v1/budgets/:budget_id", {
			params: budgetParams,
			payload: UpdateBudgetBody,
			success: Budget,
			error: BudgetUpdateErrors,
		})
			.annotate(OpenApi.Summary, "Update a budget")
			.annotate(
				OpenApi.Description,
				"Update a budget's name, thresholds, or enforcement action. dry_run previews the change.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "budgets",
				"x-forge-method-name": "update",
				"x-checkfu-endpoint": { group: "budgets", endpoint: "update" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.post("pause", "/v1/budgets/:budget_id/pause", {
			params: budgetParams,
			success: Budget,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Pause a budget")
			.annotate(OpenApi.Description, "Pause enforcement for a budget.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "budgets",
				"x-forge-method-name": "pause",
				"x-checkfu-endpoint": { group: "budgets", endpoint: "pause" },
				"x-checkfu-mcp": false,
				"x-checkfu-idempotent": true,
			}),
	)
	.add(
		HttpApiEndpoint.post("resume", "/v1/budgets/:budget_id/resume", {
			params: budgetParams,
			success: Budget,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Resume a budget")
			.annotate(OpenApi.Description, "Resume enforcement for a paused budget.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "budgets",
				"x-forge-method-name": "resume",
				"x-checkfu-endpoint": { group: "budgets", endpoint: "resume" },
				"x-checkfu-mcp": false,
				"x-checkfu-idempotent": true,
			}),
	)
	.add(
		HttpApiEndpoint.post("archive", "/v1/budgets/:budget_id/archive", {
			params: budgetParams,
			success: Budget,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Archive a budget")
			.annotate(OpenApi.Description, "Archive a budget permanently.")
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "budgets",
				"x-forge-method-name": "archive",
				"x-checkfu-endpoint": { group: "budgets", endpoint: "archive" },
				"x-checkfu-mcp": false,
				"x-checkfu-idempotent": true,
			}),
	)
	.annotate(OpenApi.Description, "Manage workspace, agent, and session spend budgets.")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

const usageRangeQuery = {
	from: timeBound(
		"Inclusive start: an RFC 3339 UTC time such as 2026-12-18T00:00:00Z, or a date. Not after to.",
	),
	to: timeBound(
		"Inclusive end: an RFC 3339 UTC time such as 2026-12-19T00:00:00Z, or a date. Not before from.",
	),
	agent_id: Schema.optionalKey(AgentId.annotate({ description: "Filter to one agent ID." })),
	session_id: Schema.optionalKey(SessionId.annotate({ description: "Filter to one session ID." })),
	automation_id: Schema.optionalKey(
		AutomationId.annotate({
			description:
				"Filter to one automation ID: its own model and decide steps, and the machine and agent time of its Sessions. What those Sessions spent on models is not in it: read that by session_id, which the run's agent steps name.",
		}),
	),
}

const Usage = HttpApiGroup.make("usage")
	.add(
		HttpApiEndpoint.get("list", "/v1/usage", {
			query: {
				...usageRangeQuery,
				actor: Schema.optionalKey(
					Schema.String.annotate({
						description:
							'Only the usage of the turns this person opened: the actor their opening message named, and what subagents used on messages from those turns. Usage recorded before v0.0.9 names no person and is not in this answer; group_by "actor" shows it under the null key. Machine and agent time are not kept per person and are 0 with it. Not with group_by "model".',
					}),
				),
				limit: Schema.optionalKey(ListLimitFromString),
				page: Schema.optionalKey(NextPage),
				group_by: Schema.optionalKey(
					UsageGroupBy.annotate({
						description:
							'Also return totals per "agent", "model", "session" or "actor". Actor is the person named by the opening message of the turn, or for a subagent by that of the turn that sent it the message. Requests without a recorded actor share the null group.',
					}),
				),
			},
			success: ListUsageResponse,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "List workspace usage")
			.annotate(
				OpenApi.Description,
				"List what the current workspace spent on models: the cost and tokens of each request, with totals and groups. Entries are kept for 35 days. Totals and groups cover 400 days at whole UTC day resolution: a range that starts or ends inside a day older than 35 days counts that whole day. They do not depend on limit: send limit=1 when you need only them. automation_id counts what an automation's own model and decide steps spent; for what a Session it opened spent, use session_id.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "usage",
				"x-forge-method-name": "list",
				"x-checkfu-cli": { groupDescription: "Read model usage and cost across the workspace" },
				"x-checkfu-endpoint": { group: "usage", endpoint: "list" },
				"x-checkfu-mcp": { name: "usage_listUsage" },
			}),
	)
	.add(
		HttpApiEndpoint.get("series", "/v1/usage/series", {
			query: {
				...usageRangeQuery,
				granularity: Schema.optionalKey(
					UsageSeriesGranularity.annotate({
						description: 'Bucket granularity: "hour" or "day" (default).',
					}),
				),
			},
			success: UsageSeriesResponse,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Get usage time series")
			.annotate(
				OpenApi.Description,
				"See how many tokens the current workspace used and what it spent, per hour or per day. Daily buckets cover 400 days; hourly buckets cover the last 35 days.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "usage",
				"x-forge-method-name": "series",
				"x-checkfu-endpoint": { group: "usage", endpoint: "series" },
				"x-checkfu-mcp": { name: "usage_getUsageSeries" },
			}),
	)
	.annotate(OpenApi.Description, "Query workspace model token and cost rollups.")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

/** Request body for asking the decision model one or more questions, outside any automation. */
export const CreateDecisionsBody = Schema.Struct({
	decisions: Schema.Array(
		Schema.Struct({
			input: Schema.String.annotate({
				description: `The text the question is about, at most ${MAX_AUTOMATION_DECISION_INPUT_BYTES} bytes.`,
			}),
			question: AutomationQuestion.annotate({
				description: "The question, as a decide node asks it: yes_no, choose or score.",
			}),
		}),
	)
		.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_DECISIONS_PER_REQUEST))
		.annotate({
			description: `The questions to answer, 1 to ${MAX_DECISIONS_PER_REQUEST}, each on its own input.`,
		}),
	model: Schema.optionalKey(
		Schema.String.check(
			Schema.isMinLength(1),
			Schema.isMaxLength(MAX_AUTOMATION_MODEL_LENGTH),
		).annotate({
			description: "Decision model ID, as a decide node takes it. Omit for the default model.",
		}),
	),
	provider_credential_id: Schema.optionalKey(
		ProviderCredentialId.annotate({
			description:
				"A saved decision model credential to ask with. Omit to use the deployment's key.",
		}),
	),
})
/** Request body for asking the decision model one or more questions. */
export type CreateDecisionsBody = typeof CreateDecisionsBody.Type

const Decisions = HttpApiGroup.make("decisions")
	.add(
		HttpApiEndpoint.post("create", "/v1/decisions", {
			payload: CreateDecisionsBody,
			success: DecisionsResponse,
			error: [...BodyErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Ask the decision model")
			.annotate(
				OpenApi.Description,
				"Answer yes/no, multiple-choice or score questions with the decision model a decide node uses, without a session or an automation. Each question is counted as a model request in the workspace's usage and held to its budgets.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "decisions",
				"x-forge-method-name": "create",
				"x-checkfu-cli": {
					groupDescription: "Ask the decision model yes/no, choice or score questions",
				},
				"x-checkfu-endpoint": { group: "decisions", endpoint: "create" },
				"x-checkfu-mcp": { name: "decisions_createDecisions" },
			}),
	)
	.annotate(OpenApi.Description, "Ask the decision model questions outside an automation.")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

/** Query parameters that narrow an audit log listing. */
export const AuditFilterQuery = Schema.Struct({
	action: Schema.optionalKey(Schema.String.annotate({ description: "Only this action." })),
	actor_id: Schema.optionalKey(
		Schema.String.annotate({
			description: "Only changes made by this actor: an API key ID, `root` or a session ID.",
		}),
	),
	resource_id: Schema.optionalKey(
		Schema.String.annotate({ description: "Only changes to this resource." }),
	),
	from: timeBound("Only records from this RFC 3339 UTC time or date (its start in UTC) on."),
	to: timeBound("Only records before this RFC 3339 UTC time or date (its start in UTC)."),
})

const Audit = HttpApiGroup.make("audit")
	.add(
		HttpApiEndpoint.get("list", "/v1/audit", {
			query: {
				...AuditFilterQuery.fields,
				limit: Schema.optionalKey(ListLimitFromString),
				page: Schema.optionalKey(NextPage),
			},
			success: ListAuditResponse,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "List audit records")
			.annotate(
				OpenApi.Description,
				"See who changed what in the current workspace, and when: list its hash-chained audit records, newest first. They cover the workspace, its members, API keys, budgets, vaults and their credentials, provider credentials, webhooks, new environments and their networking, and more. Changes to agents and automations are not in it: an agent's versions show how the agent changed.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "audit",
				"x-forge-method-name": "list",
				"x-checkfu-cli": { groupDescription: "List, verify and export the audit log" },
				"x-checkfu-endpoint": { group: "audit", endpoint: "list" },
				"x-checkfu-mcp": { name: "audit_listAuditRecords" },
			}),
	)
	.add(
		HttpApiEndpoint.get("verify", "/v1/audit/verify", {
			success: AuditVerifyResponse,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Verify audit hash chain")
			.annotate(
				OpenApi.Description,
				"Recompute every record hash in the current workspace's audit chain and verify continuity against the authoritative chain head.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "audit",
				"x-forge-method-name": "verify",
				"x-checkfu-endpoint": { group: "audit", endpoint: "verify" },
				"x-checkfu-mcp": { name: "audit_verifyAuditChain" },
			}),
	)
	.add(
		HttpApiEndpoint.get("export", "/v1/audit/export", {
			query: AuditFilterQuery.fields,
			success: AuditExportResponse,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Export audit log")
			.annotate(
				OpenApi.Description,
				"Export the current workspace's hash-chained audit log in chronological sequence order.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "audit",
				"x-forge-method-name": "export",
				"x-checkfu-endpoint": { group: "audit", endpoint: "export" },
				"x-checkfu-mcp": false,
			}),
	)
	.annotate(OpenApi.Description, "Inspect, verify, and export the workspace audit chain.")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

/** One tool call an agent made. */
export const ActivityToolCall = Schema.Struct({
	type: Schema.Literal("tool_call"),
	id: Schema.String.annotate({ description: "The ID of the tool call's event." }),
	created_at: Schema.DateTimeUtc.annotate({ description: "When the agent made the call." }),
	agent_id: AgentId,
	agent_version: PositiveInt,
	session_id: SessionId,
	run_id: Schema.String,
	actor: Schema.NullOr(Schema.String).annotate({
		description: "The person the run is for. Null when its opening message named no one.",
	}),
	name: Schema.String.annotate({ description: "The tool." }),
	mcp_server_name: Schema.NullOr(Schema.String).annotate({
		description: "The MCP server the tool belongs to. Null for a built-in or custom tool.",
	}),
	permission: Schema.NullOr(EvaluatedPermission).annotate({
		description:
			"allow: the call ran without asking. ask: it waited for a confirmation. Null when no permission was recorded for it.",
	}),
	permission_source: Schema.NullOr(PermissionSource),
	approved: Schema.NullOr(Schema.Boolean).annotate({
		description:
			"The answer to a call that waited for a confirmation: true when it was allowed, false when it was denied. Null when no one answered.",
	}),
	approved_by: Schema.NullOr(Schema.String).annotate({
		description: "The actor that answer named. Null when it named no one.",
	}),
	is_error: Schema.NullOr(Schema.Boolean).annotate({
		description: "Whether the call's result was an error. Null when the call has no result.",
	}),
	input: Schema.optionalKey(
		Schema.String.annotate({
			description: `The call's input as JSON, cut to ${MAX_ACTIVITY_INPUT_LENGTH} characters. Present only with include=inputs.`,
		}),
	),
}).annotate({ identifier: "ActivityToolCall" })
/** Decoded tool call an agent made. */
export type ActivityToolCall = typeof ActivityToolCall.Type

/** Response of GET /v1/activity. */
export const ListActivityResponse = Schema.Struct({
	data: Schema.Array(ActivityToolCall),
	unreadable_calls: NonNegativeInt.annotate({
		description:
			"How many calls this page leaves out because their stored event can no longer be read.",
	}),
	next_page: Schema.NullOr(Schema.String).annotate({
		description:
			"Token for the next page, or null when there are no more. A page can be empty and still have a next one.",
	}),
}).annotate({ identifier: "ListActivityResponse" })
/** Decoded response of GET /v1/activity. */
export type ListActivityResponse = typeof ListActivityResponse.Type

const activityQuery = {
	from: timeBound(
		`Calls of runs that finished at or after this RFC 3339 UTC time or date (its start in UTC); ${MAX_ACTIVITY_DAYS} days before to when left out.`,
	),
	to: timeBound(
		`Calls of runs that finished before this RFC 3339 UTC time or date (its start in UTC), at most ${MAX_ACTIVITY_DAYS} days after from; now when left out.`,
	),
	agent_id: Schema.optionalKey(AgentId.annotate({ description: "Only the calls of this agent." })),
	session_id: Schema.optionalKey(
		SessionId.annotate({ description: "Only the calls of this session." }),
	),
	actor: Schema.optionalKey(
		Schema.String.annotate({
			description: "Only the calls of runs for this person.",
		}),
	),
	include: Schema.optionalKey(
		Schema.Literal("inputs").annotate({
			description:
				"inputs adds each call's input, as the session's events show it, and records the request in the audit log. Outputs are never included.",
		}),
	),
	limit: Schema.optionalKey(ListLimitFromString),
	page: Schema.optionalKey(NextPage),
}

const Activity = HttpApiGroup.make("activity")
	.add(
		HttpApiEndpoint.get("list", "/v1/activity", {
			query: activityQuery,
			success: ListActivityResponse,
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "List tool calls across sessions")
			.annotate(
				OpenApi.Description,
				"List the tool calls the workspace's agents made in settled runs, newest finished run first and in order within a run. Runs are kept for 90 days. A request with include=inputs is recorded in the audit log.",
			)
			.annotate(OpenApi.Override, {
				"x-forge-group-name": "activity",
				"x-forge-method-name": "list",
				"x-checkfu-cli": {
					groupDescription: "List what agents did across sessions",
					intQueryParams: { limit: { min: 1, max: 100, metavar: "N" } },
				},
				"x-checkfu-endpoint": { group: "activity", endpoint: "list" },
				"x-checkfu-mcp": false,
			}),
	)
	.add(
		HttpApiEndpoint.get("export", "/v1/activity/export", {
			query: activityQuery,
			success: Schema.String.pipe(HttpApiSchema.asText({ contentType: "application/x-ndjson" })),
			error: [...HandlerErrors, ERRORS[403]],
		})
			.annotate(OpenApi.Summary, "Export tool calls as newline-delimited JSON")
			.annotate(
				OpenApi.Description,
				"Each line is one tool call. Pass the Checkfu-Next-Page header as page until the header is absent, even for an empty body. Checkfu-Unreadable-Calls counts omitted calls on this page. Each exported page is audited.",
			)
			.annotate(OpenApi.Override, { "x-forge-skip": true }),
	)
	.annotate(OpenApi.Description, "List the tool calls agents made.")
	.middleware(WorkspaceScope)
	.middleware(Authentication)

type CheckfuApiGroup =
	| typeof Health
	| typeof CallerKeys
	| typeof ToolCallbacks
	| typeof Auth
	| typeof Invites
	| typeof Invitation
	| typeof InvitePage
	| typeof Members
	| typeof Workspaces
	| typeof ApiKeys
	| typeof Custody
	| typeof Budgets
	| typeof Usage
	| typeof Decisions
	| typeof Audit
	| typeof Activity
	| typeof Agents
	| typeof Models
	| typeof CatalogEntries
	| typeof ProviderCredentials
	| typeof OAuthClients
	| typeof InboundBindings
	| typeof InboundChannels
	| typeof InboundDeliveries
	| typeof Environments
	| typeof Sessions
	| typeof Automations
	| typeof Artifacts
	| typeof Files
	| typeof Vaults
	| typeof ConnectPages
	| typeof Webhooks
	| typeof MemoryStores
	| typeof Exporters
	| typeof Goals
	| typeof HistoryStores
	| typeof Runner

/** Complete Checkfu HTTP API definition aggregating all endpoint groups and middleware; each group says who may call it. */
export const CheckfuApi: HttpApi.HttpApi<
	"checkfu",
	HttpApiGroup.AddMiddleware<CheckfuApiGroup, RequestValidation>
> = HttpApi.make("checkfu")
	.add(
		Health.annotateEndpoints(ApiAccess, ["anyone"]),
		CallerKeys.annotateEndpoints(ApiAccess, ["anyone"]),
		ToolCallbacks.annotateEndpoints(ApiAccess, ["callback_token"]),
		Auth.annotateEndpoints(ApiAccess, apiKeys),
		Invites.annotateEndpoints(ApiAccess, rootKey),
		Invitation.annotateEndpoints(ApiAccess, ["invite_token"]),
		InvitePage.annotateEndpoints(ApiAccess, ["anyone"]),
		Members.annotateEndpoints(ApiAccess, rootKey),
		Workspaces,
		ApiKeys.annotateEndpoints(ApiAccess, rootKey),
		Custody.annotateEndpoints(ApiAccess, rootKey),
		Budgets.annotateEndpoints(ApiAccess, apiKeys),
		Usage.annotateEndpoints(ApiAccess, apiKeys),
		Decisions.annotateEndpoints(ApiAccess, apiKeys),
		Audit.annotateEndpoints(ApiAccess, apiKeys),
		Activity.annotateEndpoints(ApiAccess, apiKeys),
		Agents.annotateEndpoints(ApiAccess, apiKeys),
		Models.annotateEndpoints(ApiAccess, apiKeys),
		CatalogEntries.annotateEndpoints(ApiAccess, apiKeys),
		ProviderCredentials.annotateEndpoints(ApiAccess, apiKeys),
		OAuthClients.annotateEndpoints(ApiAccess, apiKeys),
		InboundBindings.annotateEndpoints(ApiAccess, apiKeys),
		InboundChannels.annotateEndpoints(ApiAccess, apiKeys),
		InboundDeliveries.annotateEndpoints(ApiAccess, ["vendor_signature"]),
		Environments.annotateEndpoints(ApiAccess, apiKeys),
		Sessions.annotateEndpoints(ApiAccess, apiKeys),
		Automations.annotateEndpoints(ApiAccess, apiKeys),
		Artifacts,
		Files,
		Vaults.annotateEndpoints(ApiAccess, apiKeys),
		ConnectPages.annotateEndpoints(ApiAccess, ["connect_link"]),
		Webhooks.annotateEndpoints(ApiAccess, apiKeys),
		MemoryStores.annotateEndpoints(ApiAccess, apiKeys),
		Exporters.annotateEndpoints(ApiAccess, rootKey),
		Goals.annotateEndpoints(ApiAccess, rootKey),
		HistoryStores.annotateEndpoints(ApiAccess, rootKey),
		Runner.annotateEndpoints(ApiAccess, ["runner_key"]),
	)
	.annotate(OpenApi.Title, "Checkfu API")
	.annotate(OpenApi.Version, RELEASE_VERSION)
	.annotate(
		OpenApi.Description,
		"Managed agents API for managing agents, environments, sessions, automations, artifacts, vaults, memory stores, and outbound webhooks.",
	)
	.annotate(HttpApi.PayloadParseOptions, { onExcessProperty: "error" })
	.middleware(RequestValidation)

/** Every scope a named key can be given: the scope of each operation a named key may call, sorted. */
export const namedKeyScopes = (): ReadonlyArray<string> => {
	const scopes = new Set<string>()
	HttpApi.reflect(CheckfuApi, {
		onGroup: () => undefined,
		onEndpoint: ({ group, endpoint }) => {
			if (endpointAccess(endpoint)?.includes("named_key") === true) {
				scopes.add(operationScope(group, endpoint))
			}
		},
	})
	return [...scopes].sort()
}

/** Typed Effect HTTP API client interface derived from `CheckfuApi`. */
export type CheckfuHttpApiClient<E = never, R = never> = HttpApiClient.ForApi<
	typeof CheckfuApi,
	E,
	R
>

/** Creates a typed Checkfu HTTP API client using the `HttpClient` service from the Effect context. */
export const makeCheckfuHttpApiClient = (options?: {
	readonly transformClient?: ((client: HttpClient.HttpClient) => HttpClient.HttpClient) | undefined
	readonly transformResponse?:
		| ((
				effect: Effect.Effect<unknown, unknown, unknown>,
		  ) => Effect.Effect<unknown, unknown, unknown>)
		| undefined
	readonly baseUrl?: URL | string | undefined
}): Effect.Effect<CheckfuHttpApiClient, never, HttpClient.HttpClient> =>
	HttpApiClient.make(CheckfuApi, options)

/** Creates a typed Checkfu HTTP API client bound to an explicitly provided `HttpClient` instance. */
export const makeCheckfuHttpApiClientWith = <E, R>(options: {
	readonly httpClient: HttpClient.HttpClient.With<E, R>
	readonly transformResponse?:
		| ((
				effect: Effect.Effect<unknown, unknown, unknown>,
		  ) => Effect.Effect<unknown, unknown, unknown>)
		| undefined
	readonly baseUrl?: URL | string | undefined
}): Effect.Effect<CheckfuHttpApiClient<Exclude<E, HttpClientError.HttpClientError>, R>> =>
	HttpApiClient.makeWith(CheckfuApi, options)

export {
	GitHubRepositoryParams,
	MemoryStoreParams,
	ArtifactMountParams,
	SkillMountParams,
	FileMountParams,
	AutomationRepositoryParams,
	AutomationSessionResource,
	AutomationCustomTools,
	AutomationApprovals,
	AutomationSessionInputs,
}
