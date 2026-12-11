import * as SubscriptionRef from "effect/SubscriptionRef"
import { ProviderCredentialRegistry } from "../Connection/ProviderCredentialRegistry.ts"
import {
	SelectSessionRuntime,
	sessionModelSpendLimitOf,
	Session,
	sessionWasAdmitted,
	SessionView,
	createdSessionSnapshot,
	ArchiveSession,
	SessionId,
	sessionEventId,
	modelEventId,
	submittedSessionEventId,
	toolUseEventId,
	toolUseIdFromEvent,
	Harness,
	MAX_CUSTOM_TOOL_RESULT_LENGTH,
	MAX_MESSAGE_TEXT_LENGTH,
	ResourceId,
	decodeToolUseIds,
	toolConfirmationId,
	decodeSessionOverrides,
	encodeSessionOverrides,
	sessionToolConfiguration,
	FileMount,
	SessionResources,
	SendUserMessage,
	UserMessageBlocks,
	UserMessageContent,
	AdmitSession,
	AdmitSessionWithMessages,
	repositoryTokensOf,
	AdmitMountedSession,
	AdmitMountedSessionDecision,
	SessionToolsBusy,
	UpdateSession,
	SessionTerminated,
	AddSessionFile,
	RemoveSessionResource,
	AddSessionFileDecision,
	DeleteSession,
	encodeInitialMessages,
	initialMessagesBytes,
	recordInitialMessages,
	ClaimIdempotencyKey,
	SendSystemMessageDecision,
	encodeSystemMessage,
	SendSystemMessage,
	SendUserInterrupt,
	TurnInput,
	SessionTurnCompletion,
	sessionTurnKey,
	AdmitSessionWithMessagesDecision,
	AdmitSessionDecision,
	ConfirmTool,
	ConfirmToolDecision,
	encodeToolResult,
	ReturnCustomToolResult,
	ToolResultContent,
	ReturnCustomToolResultDecision,
} from "@checkfu/domain/Session"
import { encodeResourceMetadata, resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import { isAgentHarness, normalizeAgentModel } from "@checkfu/sdk/AgentInput"
import {
	harnessModelProvider,
	managedModelToolConflict,
	resolveHarnessModel,
	supportsHarnessModel,
	MAX_MODEL_ID_LENGTH,
} from "@checkfu/harnesses/providers"
import { customHarnessEnabled } from "../Harness/CustomHarnessDeployment.ts"
import { configuredApiCustomProviders, resolveCatalogModel } from "../Pi/PiCatalog.ts"
import { conversationName, subagentCredentialConflict } from "@checkfu/harnesses/session-protocol"
import { subagentAgentOf } from "../Harness/Subagents.ts"
import { relativeFileMountPath } from "@checkfu/sdk/PathSegment"
import { AgentEffort, DEFAULT_WORKSPACE_ID, ProviderCredentialId } from "@checkfu/sdk/Schemas"
import type {
	AgentHarness,
	SessionAgentOverrides,
	ContentBlock,
	SessionEventType,
	TextBlock,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import type * as Domain from "@alchemy.run/domain"
import * as Model from "@alchemy.run/domain/Model"
import {
	Agent,
	AgentId,
	AgentVersionByNumberView,
	agentVersionLookupKey,
	agentVersionSnapshotFromState,
} from "@checkfu/domain/Agent"
import type { AgentVersionSnapshot } from "@checkfu/domain/Agent"
import { CreateEnvironment, Environment, EnvironmentId } from "@checkfu/domain/Environment"
import { environmentMetadata, materializeEnvironmentConfig } from "@checkfu/sdk/EnvironmentDefaults"
import { mintSessionToken } from "../Session/SessionToken.ts"
import type { SessionTokenScope } from "../Session/SessionToken.ts"
import { makeCloseAndArchiveSessionAutomations } from "@checkfu/domain/Automation"
import {
	MAX_OUTPUT_HISTORY_PAGE_SIZE,
	MAX_SESSION_INITIAL_MESSAGES_BYTES,
	DEFAULT_MODEL_USAGE_PAGE_SIZE,
} from "@checkfu/sdk/Limits"
import type {
	MessageImage,
	MessageImages,
	RepositoryToken,
	SessionResourceId,
	SessionViewSnapshot,
} from "@checkfu/domain/Session"
import { makeStoreFile } from "../Files/StoreFile.ts"
import {
	checkImageBytes,
	queuedImagesTooLarge,
	requireImageInput as requireHarnessImageInput,
	splitImages,
	storeImages,
} from "./MessageImages.ts"
import type { ImageInputSource } from "./MessageImages.ts"
import { SessionWorkspaces } from "../Workspace/SessionWorkspaces.ts"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Cache from "effect/Cache"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Sse from "effect/encoding/Sse"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Struct from "effect/Struct"
import * as Unify from "effect/Unify"
import { File, FileId } from "@checkfu/domain/File"
import {
	MAX_OUTPUT_FILES,
	decodeSavedOutputs,
	decodeSkippedOutputs,
	SessionOutputs,
	SessionOutputHistory,
} from "@checkfu/domain/Outputs"
import { SessionUsage, ModelRequest, ModelUsageHistory } from "@checkfu/domain/Usage"
import { modelUsageResource, sessionUsageResource } from "./ModelUsageResources.ts"
import {
	LIST_PAGE_MAX,
	containsListingTime,
	listingCursor,
	parseListingCursor,
	listingSearchKey,
} from "@checkfu/domain/Listing"
import type { ListingOrder } from "@checkfu/domain/Listing"
import { NO_MCP_SERVER_CREDENTIALS, harnessTools, openApiServers } from "@checkfu/domain/Mcp"
import type { AgentTool, McpServer } from "@checkfu/domain/Mcp"
import type { AgentToolInput } from "@checkfu/sdk/Api"
import { OpenApiDocumentFetch, importedTools } from "./OpenApiTools.ts"
import {
	declaredMcpServers,
	declaredTools,
	toolsetsNameServers,
	validateBuiltinToolset,
	validateManagedModelTool,
} from "./AgentToolInputs.ts"
import { fileResource } from "./FileResources.ts"
import { makeSessionInputs, repositoryName, withAgentSkills } from "./SessionInputs.ts"
import { AgentVersionWaitTimeout } from "./AgentsHandlers.ts"
import {
	CheckfuApi,
	CursorFromString,
	SessionEvent,
	SessionEventTypes,
	apiError,
	statusOf,
} from "./Api.ts"
import type {
	ClientEventId,
	CreateSessionResource,
	SendSessionEventReceipt,
	SessionResourceItem,
} from "./Api.ts"
import {
	reusedKey,
	verifyIdempotencyClaim,
	archiveAndRead,
	bestEffortAfterCommit,
	commitForStream,
	currentRequestId,
	errorResponse,
	handled,
	idempotentCommandId,
	idempotentId,
	orCommitted,
	retryAfterCommit,
	RetryHint,
	present,
	randomId,
	readExisting,
	recordedAt,
	reject,
	settled,
	sha256Json,
	toApiError,
	recordCommandRejection,
} from "./HttpHelpers.ts"
import { createIdentity, workspaceCreationScope } from "./ResourceCreation.ts"
import { LIST_PAGE_BYTES, hydratePage, listPage, makeLister } from "./Listing.ts"
import {
	sessionPreviewOrder,
	SessionPreviewSource,
	keepSessionPreviews,
} from "./SessionPreviewSource.ts"
import { ViewEventsOverObjectSockets, objectSocketChanges } from "./ObjectSocketEvents.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

export const SSE_CATCHUP_PAGE_SIZE = 100
export const DEFAULT_SSE_KEEPALIVE_INTERVAL: Duration.Input = "15 seconds"
export const DEFAULT_SSE_MAX_CONNECTION_DURATION: Duration.Input = "4 minutes"

export const SseKeepaliveInterval = Context.Reference<Duration.Input>(
	"@checkfu/api/SseKeepaliveInterval",
	{ defaultValue: () => DEFAULT_SSE_KEEPALIVE_INTERVAL },
)

export const SseMaxConnectionDuration = Context.Reference<Duration.Input>(
	"@checkfu/api/SseMaxConnectionDuration",
	{ defaultValue: () => DEFAULT_SSE_MAX_CONNECTION_DURATION },
)

// Reserve enough room for the list envelope and its largest sequence cursor.
const historyDataBytes =
	LIST_PAGE_BYTES - (JSON.stringify(listPage([], Number.MAX_SAFE_INTEGER)).length - 2)

const decodeCursor = Schema.decodeEffect(CursorFromString)

export const SessionReadWaitTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/SessionReadWaitTimeout",
	{ defaultValue: () => "5 seconds" },
)

const notReadable = (id: string) => retryAfterCommit(`Session ${id} is not readable yet.`)

const deleteUnfinished = (id: string, step: string) =>
	Effect.flatMap(RetryHint, (hint) => {
		hint.retry = true
		return reject(503, `Session ${id} was archived but ${step}. Retry the delete to finish it.`)
	})

const SSE_KEEPALIVE_FRAME = ": keepalive\n\n"
const reusedEventId = reject(409, "Event id was already used for a different event.")

const sessionEventCommandId = (
	digest: Digest.Digest["Service"],
	sessionId: SessionId,
	scope:
		| { readonly kind: "event"; readonly eventId: string }
		| { readonly kind: "batch"; readonly key: string; readonly index: number },
) =>
	idempotentCommandId(
		digest,
		"evt",
		scope.kind === "event"
			? [sessionId, "event", scope.eventId]
			: [sessionId, "batch", scope.key, scope.index],
	)

type PreparedEvent =
	| { readonly type: "user.interrupt" }
	| {
			readonly type: "user.message"
			readonly content: UserMessageContent
			readonly images?: MessageImages
	  }
	| { readonly type: "system.message"; readonly content: ReadonlyArray<TextBlock> }
	| {
			readonly type: "user.tool_confirmation"
			readonly tool_use_id: string
			readonly result: "allow" | "deny"
			readonly deny_message: string
	  }
	| {
			readonly type: "user.custom_tool_result"
			readonly custom_tool_use_id: string
			readonly content: ToolResultContent
			readonly is_error: boolean
	  }

const readToolUseId = (sessionId: string, eventId: string) =>
	Schema.decodeEffect(ResourceId)(toolUseIdFromEvent(sessionId, eventId)).pipe(
		Effect.catch(() => reject(400, "Invalid tool use ID.")),
	)

const eventFields = (item: PreparedEvent) => {
	switch (item.type) {
		case "user.interrupt":
			return {}
		case "user.message":
			return item.images === undefined
				? { content: item.content }
				: { content: item.content, images: item.images }
		case "system.message":
			return { content: item.content }
		case "user.tool_confirmation":
			return { tool_use_id: item.tool_use_id, result: item.result, deny_message: item.deny_message }
		case "user.custom_tool_result":
			return {
				custom_tool_use_id: item.custom_tool_use_id,
				content: item.content,
				is_error: item.is_error,
			}
	}
}

const eventBatchFingerprint = (
	digest: Digest.Digest["Service"],
	items: ReadonlyArray<PreparedEvent & { readonly eventId: string | undefined }>,
) =>
	sha256Json(
		digest,
		items.map((item) => ({
			type: item.type,
			...(item.eventId === undefined ? {} : { id: item.eventId }),
			...eventFields(item),
		})),
	)

const serializeResources = (
	resources: SessionResources,
	{
		created_at,
		resources_added_at,
	}: {
		readonly created_at: DateTime.Utc
		readonly resources_added_at?: SessionViewSnapshot["resources_added_at"] | undefined
	},
): ReadonlyArray<SessionResourceItem> =>
	resources.map((resource) => {
		const added = resources_added_at?.[resource.id] ?? created_at
		return {
			...(resource.type === "github_repository"
				? Struct.omit(resource, ["requires_token"])
				: resource),
			created_at: added,
			updated_at: added,
		}
	})

const sessionPageMarker = /^(\d{1,15}):~(asc|desc)-(next|prev)~([^/\\]+)$/u

const sessionPageToken = (
	cursor: string | null,
	order: ListingOrder,
	direction: "next" | "prev",
) => {
	if (cursor === null) {
		return null
	}
	const separator = cursor.indexOf(":")
	return `${cursor.slice(0, separator)}:~${order}-${direction}~${cursor.slice(separator + 1)}`
}

const sessionPagePosition = (
	session: { readonly id: string; readonly created_at: DateTime.Utc } | undefined,
) =>
	session === undefined
		? null
		: listingCursor({ id: session.id, created_at: DateTime.toEpochMillis(session.created_at) })

const sessionCreationRange = (query: {
	readonly "created_at[gt]"?: DateTime.Utc
	readonly "created_at[gte]"?: DateTime.Utc
	readonly "created_at[lt]"?: DateTime.Utc
	readonly "created_at[lte]"?: DateTime.Utc
}) => {
	const gt = query["created_at[gt]"]
	const gte = query["created_at[gte]"]
	const lt = query["created_at[lt]"]
	const lte = query["created_at[lte]"]
	const from = Math.max(
		gt === undefined ? -Infinity : DateTime.toEpochMillis(gt) + 1,
		gte === undefined ? -Infinity : DateTime.toEpochMillis(gte),
	)
	const through = Math.min(
		lt === undefined ? Infinity : DateTime.toEpochMillis(lt) - 1,
		lte === undefined ? Infinity : DateTime.toEpochMillis(lte),
	)
	return {
		...(from === -Infinity ? {} : { created_from: from }),
		...(through === Infinity ? {} : { created_through: through }),
	}
}

const isAgentEffort = Schema.is(AgentEffort)

const pinnedAgent = ({
	agent_id,
	type,
	version,
	name,
	harness,
	model,
	system,
	description,
	mcp_servers,
	tools,
}: AgentVersionSnapshot) => ({
	id: agent_id,
	type,
	version,
	name,
	harness,
	model: {
		id: model.id,
		provider_credential_id: model.provider_credential_id,
		...(isAgentEffort(model.effort) ? { effort: model.effort } : {}),
	},
	system,
	description,
	mcp_servers,
	tools,
})

const serverUrls = ({
	mcp_servers,
	tools,
}: {
	readonly mcp_servers: ReadonlyArray<McpServer>
	readonly tools: ReadonlyArray<AgentTool>
}) => new Map([...mcp_servers, ...openApiServers(tools)].map((server) => [server.name, server.url]))

const sessionOverridesOf = (overrides: SessionAgentOverrides | undefined) =>
	overrides === undefined ? {} : { overrides }

const serializeSession = (
	{
		workspace_id: _workspaceId,
		agent_id: _agentId,
		agent_version: _agentVersion,
		preview: _preview,
		resources_added_at,
		metadata,
		overrides,
		...snapshot
	}: SessionViewSnapshot,
	agent: AgentVersionSnapshot,
) => ({
	...snapshot,
	...sessionOverridesOf(decodeSessionOverrides(overrides)),
	...resourceMetadataFields(metadata),
	agent: pinnedAgent(agent),
	resources: serializeResources(snapshot.resources, { ...snapshot, resources_added_at }),
})

const decodeResources = Schema.decodeUnknownEffect(SessionResources)
const decodeFileMount = Schema.decodeUnknownEffect(FileMount)

export type DomainSessionEvent = Domain.View.EventOf<typeof SessionView>

const eventTypeFilters = {
	"system.message": { _tag: "system.message" },
	"user.message": { _tag: "user.message" },
	"user.interrupt": { _tag: "user.interrupt" },
	"user.tool_confirmation": { _tag: "user.tool_confirmation" },
	"user.custom_tool_result": { _tag: "user.custom_tool_result" },
	"session.status_running": { _tag: "session.status_running" },
	"span.model_request_start": { _tag: "span.model_request_start" },
	"agent.tool_use": { _tag: "agent.tool_use" },
	"agent.tool_result": { _tag: "agent.tool_result" },
	"agent.mcp_tool_use": { _tag: "agent.mcp_tool_use" },
	"agent.mcp_tool_result": { _tag: "agent.mcp_tool_result" },
	"agent.custom_tool_use": { _tag: "agent.custom_tool_use" },
	"agent.thinking": { _tag: "agent.thinking" },
	"agent.message": { _tag: "agent.message" },
	"span.model_request_end": { _tag: "span.model_request_end" },
	"session.status_idle": { _tag: "session.status_idle" },
	"session.error": { _tag: "session.error" },
	"session.status_terminated": { _tag: "session.status_terminated" },
	"session.archived": { _tag: "session.archived" },
} as const satisfies { readonly [Type in SessionEventType]: { readonly _tag: Type } }

const epochMillisOr = (value: DateTime.Utc | undefined, fallback: number) =>
	value === undefined ? fallback : DateTime.toEpochMillis(value)

export interface SessionEventEntry {
	readonly envelope: {
		readonly id: string
		readonly commandId: string
		readonly seq: number
		readonly at: DateTime.Utc
	}
	readonly event: DomainSessionEvent
}

const encodeSessionEventJson = Schema.encodeSync(
	Schema.fromJsonString(Schema.toCodecJson(SessionEvent)),
)

const isSessionEvent = Schema.is(SessionEvent)

const messageBlocks = (
	content: ReadonlyArray<TextBlock>,
	images: MessageImages | undefined,
): ReadonlyArray<ContentBlock> =>
	images === undefined
		? content
		: [
				...(content.length === 1 && content[0]?.text === "" ? [] : content),
				...images.map((image) => ({ type: "image" as const, ...image })),
			]

const messageContent = (text: ReadonlyArray<TextBlock>, withImages: boolean) =>
	withImages
		? Schema.decodeEffect(UserMessageBlocks)(
				text.length === 0 ? [{ type: "text", text: "" }] : text,
			)
		: Schema.decodeEffect(UserMessageContent)(text)

export const serializeSessionEvent = (
	{ envelope, event }: SessionEventEntry,
	completedAt?: DateTime.Utc | null,
	startEventId?: string,
): SessionEvent => {
	const { id, commandId, seq, at } = envelope
	const { _tag: type, ...fields } = event
	const input = type.startsWith("user.") || type === "system.message"
	const preview =
		event._tag === "agent.message" || event._tag === "agent.thinking"
			? event.preview_origin
			: undefined
	const eventId =
		preview !== undefined && (type === "agent.message" || type === "agent.thinking")
			? modelEventId(id, preview.turn, preview.started_at, type)
			: input && (commandId.startsWith("evt:") || commandId.startsWith("evt_"))
				? submittedSessionEventId(id, commandId)
				: sessionEventId(id, seq)
	const processedAt =
		event._tag === "user.message" || event._tag === "user.interrupt" ? (completedAt ?? null) : at
	const base = { id: eventId, seq, created_at: at, processed_at: processedAt }

	switch (type) {
		case "system.message":
			return {
				...base,
				type,
				content: event.content,
				processed_at: event.processed_at,
			}
		case "user.message":
			return { ...base, type, content: messageBlocks(event.content, event.images) }
		case "user.interrupt":
		case "agent.thinking":
			return { ...base, type }
		case "agent.message":
			return {
				...base,
				type,
				content: event.content,
				...(event.truncated === true ? { truncated: true as const } : {}),
			}
		case "session.status_idle": {
			const unanswered = decodeToolUseIds(event.event_ids).map((call) => toolUseEventId(id, call))
			const usage = event.usage ?? { input_tokens: 0, output_tokens: 0 }
			return event.stop_reason.type === "requires_action"
				? {
						...base,
						type,
						stop_reason: { type: "requires_action", event_ids: unanswered },
						turn: event.turn,
						stop_details: null,
						usage,
					}
				: {
						...base,
						type,
						stop_reason: {
							type: event.interrupted_by_user === true ? "end_turn" : event.stop_reason.type,
						},
						turn: event.turn,
						stop_details: null,
						...(unanswered.length === 0 ? {} : { cancelled_event_ids: unanswered }),
						usage,
					}
		}
		case "session.status_terminated": {
			const unanswered = decodeToolUseIds(event.event_ids).map((call) => toolUseEventId(id, call))
			return {
				...base,
				type,
				...(unanswered.length === 0 ? {} : { cancelled_event_ids: unanswered }),
			}
		}
		case "session.archived":
			return { ...base, type }
		case "span.model_request_end":
			return {
				...base,
				type,
				model_request_start_id: event.model_request_start_id,
				model_usage: event.model_usage,
				is_error: event.is_error,
				...(startEventId === undefined ? {} : { start_event_id: startEventId }),
			}
		case "agent.mcp_tool_result": {
			const useId = toolUseEventId(id, event.tool_use_id)
			return {
				...base,
				type,
				tool_use_id: useId,
				mcp_tool_use_id: useId,
				content: event.content,
				is_error: event.is_error,
				...(event.truncated === true ? { truncated: true as const } : {}),
				...(event.rejected === undefined ? {} : { rejected: event.rejected }),
				...(event.unconfirmed === true ? { unconfirmed: true as const } : {}),
				...(event.subagent_id === undefined
					? {}
					: { subagent_id: toolUseEventId(id, event.subagent_id) }),
			}
		}
		default: {
			const payload = { ...base, type, ...fields }
			if ("tool_use_id" in payload) {
				payload.tool_use_id = toolUseEventId(id, payload.tool_use_id)
				if (
					type === "agent.tool_use" ||
					type === "agent.mcp_tool_use" ||
					type === "agent.custom_tool_use"
				) {
					payload.id = payload.tool_use_id
				}
			}
			if ("subagent_id" in payload && payload.subagent_id !== undefined) {
				payload.subagent_id = toolUseEventId(id, payload.subagent_id)
			}
			if ("custom_tool_use_id" in payload) {
				payload.custom_tool_use_id = toolUseEventId(id, payload.custom_tool_use_id)
			}
			if (isSessionEvent(payload)) {
				return payload
			}
			throw new Error(`Invalid payload for session event ${type}.`)
		}
	}
}

const askedResource = (resource: CreateSessionResource) => {
	switch (resource.type) {
		case "github_repository":
			return {
				type: resource.type,
				url: resource.url,
				mount_path: resource.mount_path ?? `/workspace/${repositoryName(resource.url)}`,
				checkout: resource.checkout ?? null,
				access: resource.access ?? "read_write",
				...(resource.authorization_token === undefined ? {} : { requires_token: true as const }),
			}
		case "memory_store":
			return {
				type: resource.type,
				memory_store_id: resource.memory_store_id,
				access: resource.access ?? "read_write",
				instructions: resource.instructions ?? null,
			}
		case "file":
			return {
				type: resource.type,
				file_id: resource.file_id,
				mount_path: relativeFileMountPath(resource.file_id, resource.mount_path) ?? null,
			}
		case "artifact":
			return {
				type: resource.type,
				artifact_id: resource.artifact_id,
				version: resource.version ?? null,
				mount_path: resource.mount_path ?? null,
			}
		case "skill":
			return {
				type: resource.type,
				artifact_id: resource.artifact_id,
				version: resource.version ?? null,
			}
	}
}

export const SessionTokenSigningSecret = Context.Reference<string>(
	"@checkfu/api/SessionTokenSigningSecret",
	{ defaultValue: () => "checkfu-session-token-signing-secret" },
)

export const SessionsLive = HttpApiBuilder.group(CheckfuApi, "sessions", (handlers) =>
	Effect.gen(function* () {
		const agents = yield* Agent
		const environments = yield* Environment
		const sessionTokenSecret = yield* SessionTokenSigningSecret
		const agentVersionsByNumber = yield* AgentVersionByNumberView
		const customProviders = yield* configuredApiCustomProviders
		const hasCustomHarness = yield* customHarnessEnabled
		const admitSession = yield* AdmitSessionDecision
		const admitMounted = yield* AdmitMountedSessionDecision
		const admitWithMessages = yield* AdmitSessionWithMessagesDecision
		const confirmTool = yield* ConfirmToolDecision
		const returnCustomToolResult = yield* ReturnCustomToolResultDecision
		const sendSystem = yield* SendSystemMessageDecision
		const addSessionFile = yield* AddSessionFileDecision
		const sessions = yield* Session
		const closeAndArchiveSessionAutomations = yield* makeCloseAndArchiveSessionAutomations
		const sessionViews = yield* SessionView
		const turnInputs = yield* TurnInput
		const files = yield* File
		const outputs = yield* SessionOutputs
		const outputHistory = yield* SessionOutputHistory
		const usage = yield* SessionUsage
		const usageRequests = yield* ModelRequest
		const usageHistory = yield* ModelUsageHistory
		const harness = yield* Harness
		const workspaces = yield* Effect.serviceOption(SessionWorkspaces)
		const completions = yield* SessionTurnCompletion
		const publishedEvents = (capacity: number, live: boolean) =>
			Effect.map(
				Cache.makeWith((key: ReturnType<typeof sessionTurnKey>) => completions.get(key), {
					capacity,
					timeToLive: (exit) =>
						Exit.isSuccess(exit) && (!live || Option.getOrNull(exit.value) !== null)
							? Duration.infinity
							: Duration.zero,
				}),
				(cache) => (entry: SessionEventEntry) => {
					const event = entry.event
					if (event._tag === "span.model_request_end") {
						const id = SessionId.make(entry.envelope.id)
						return sessionViews
							.list(Session.ref(id), {
								after: entry.envelope.seq,
								order: "desc",
								take: 1,
								where: {
									_tag: "span.model_request_start",
									model_request_start_id: event.model_request_start_id,
								},
							})
							.pipe(
								Effect.map(({ entries: [start] }) =>
									serializeSessionEvent(
										entry,
										undefined,
										start === undefined ? undefined : sessionEventId(id, start.envelope.seq),
									),
								),
							)
					}
					const turn =
						event._tag === "user.message" || event._tag === "user.interrupt"
							? event.turn
							: undefined
					return turn === null || turn === undefined
						? Effect.succeed(serializeSessionEvent(entry))
						: Effect.map(Cache.get(cache, sessionTurnKey(entry.envelope.id, turn)), (finished) =>
								serializeSessionEvent(entry, Option.getOrNull(finished)),
							)
				},
			)
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const intake = { digest, files, storeFile: yield* makeStoreFile }
		const sseKeepaliveInterval = yield* SseKeepaliveInterval
		const sseMaxConnectionDuration = yield* SseMaxConnectionDuration
		const list = yield* makeLister
		const overObjectSockets = yield* ViewEventsOverObjectSockets
		const watchPreviews = yield* SessionPreviewSource
		const connectSessionView = overObjectSockets
			? (yield* Model.Internals).views.get(SessionView.viewName)?.connect
			: undefined
		if (overObjectSockets && connectSessionView === undefined) {
			return yield* Effect.die(new Error("SessionView is not pushed over object sockets."))
		}
		const { credentialsFor, mcpCredentialsFor, pinnedSkills, requestedResource } =
			yield* makeSessionInputs
		const documentFetch = yield* OpenApiDocumentFetch

		const declareSessionTools = (
			asked: {
				readonly mcp_servers?: ReadonlyArray<McpServer> | null
				readonly tools?: ReadonlyArray<AgentToolInput> | null
			},
			current: SessionAgentOverrides | undefined,
			agent: AgentVersionSnapshot,
			harness: AgentHarness,
			modelId: string,
		) =>
			Effect.gen(function* () {
				const servers =
					asked.mcp_servers === undefined
						? current?.mcp_servers
						: asked.mcp_servers === null
							? undefined
							: (yield* declaredMcpServers(asked.mcp_servers)).servers
				const names = (servers ?? agent.mcp_servers).map((server) => server.name)
				const tools =
					asked.tools === undefined
						? current?.tools
						: asked.tools === null
							? undefined
							: (yield* declaredTools(
									yield* importedTools(asked.tools, names, current?.tools ?? agent.tools).pipe(
										Effect.provideService(OpenApiDocumentFetch, documentFetch),
									),
									names,
								)).tools
				const effective = tools ?? agent.tools
				if (tools === undefined || asked.tools === undefined) {
					yield* toolsetsNameServers(effective, names)
				}
				yield* validateManagedModelTool(harness, { id: modelId }, effective)
				yield* validateBuiltinToolset(agent.replies_only, effective)
				return {
					...(servers === undefined ? {} : { mcp_servers: servers }),
					...(tools === undefined ? {} : { tools }),
				}
			})

		const waitForPinnedAgentVersion = (agentId: string, version: number, timeout: Duration.Input) =>
			Effect.gen(function* () {
				const lookupKey = agentVersionLookupKey(agentId, version)
				const found = yield* agentVersionsByNumber.get(lookupKey)
				if (Option.isSome(found) && found.value !== null) {
					return found.value
				}
				const typedAgentId = AgentId.make(agentId)
				const head = yield* agents.get(typedAgentId)
				const committed =
					head.version === version ? agentVersionSnapshotFromState(typedAgentId, head) : null
				if (committed !== null) {
					return committed
				}
				const pinned = yield* agentVersionsByNumber.waitFor(lookupKey, { version }, { timeout })
				return pinned === null
					? yield* reject(503, `Agent ${agentId} version ${version} projection is not ready.`)
					: pinned
			})

		const requireAdmitted = (id: SessionId) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const committed = yield* sessions.get(id)
				if (!sessionWasAdmitted(committed) || committed.workspace_id !== workspaceId) {
					return yield* reject(404, `Session ${id} not found.`)
				}
				return committed
			})

		const existing = (id: SessionId) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const ref = Session.ref(id)
				const snapshot = yield* readExisting({
					current: sessionViews.get(ref),
					missing: Effect.flatMap(sessions.get(id), (committed) =>
						!sessionWasAdmitted(committed) || committed.workspace_id !== workspaceId
							? reject(404, `Session ${id} not found.`)
							: Effect.void,
					),
					projected: Effect.flatMap(SessionReadWaitTimeout, (timeout) =>
						sessionViews.waitFor(ref, { id }, { timeout }),
					),
				})
				if (snapshot.workspace_id !== workspaceId) {
					return yield* reject(404, `Session ${id} not found.`)
				}
				return snapshot
			})

		const resolvePinnedAgent = (agentId: string, version: number) =>
			Effect.gen(function* () {
				const timeout = Duration.min(
					Duration.fromInputUnsafe(yield* SessionReadWaitTimeout),
					Duration.fromInputUnsafe(yield* AgentVersionWaitTimeout),
				)
				return yield* waitForPinnedAgentVersion(agentId, version, timeout)
			})

		const requireImageInput = (harness: string, modelId: string, source: ImageInputSource) =>
			requireHarnessImageInput(harness, modelId, source, customProviders)

		const requireSessionImageInput = (id: SessionId, source: ImageInputSource) =>
			Effect.gen(function* () {
				const session = yield* existing(id)
				const pinned = yield* resolvePinnedAgent(session.agent_id, session.agent_version)
				const modelId =
					session.runtime?.model.id ??
					decodeSessionOverrides(session.overrides)?.model?.id ??
					pinned.model.id
				return yield* requireImageInput(session.runtime?.harness ?? pinned.harness, modelId, source)
			})

		const checkQueuedImages = Effect.fn("Sessions.checkQueuedImages")(function* (
			id: SessionId,
			messages: ReadonlyArray<{
				readonly content: ReadonlyArray<TextBlock>
				readonly images?: MessageImages
				readonly commandId: string
			}>,
		) {
			const session = yield* existing(id)
			const running = session.status === "running"
			const state = running
				? Option.getOrNull(yield* Effect.orDie(turnInputs.get(Session.ref(id))))
				: null
			// Exact retries still pass through Alchemy's command receipt check. Their
			// queued bytes are already in this same snapshot.
			const queued = new Set(state?.unsent_command_ids)
			const joining = running
				? messages.filter(({ commandId }) => !queued.has(commandId))
				: messages.slice(1)
			const images = [
				...(state?.unsent_images ?? []),
				...joining.flatMap((message) => message.images ?? []),
			]
			if (joining.length === 0 || images.length === 0) {
				return
			}
			const sizes = yield* Effect.forEach(images, ({ file_id }) =>
				Effect.map(files.get(FileId.make(file_id)), (file) =>
					file.status === "ready" ? file.size : 0,
				),
			)
			const text = [
				...(state?.unsent ?? []),
				...joining.map((message) => message.content.map((block) => block.text).join("\n")),
			]
			const refused = queuedImagesTooLarge(text, sizes)
			if (refused !== undefined) {
				return yield* reject(400, refused)
			}
		})

		const intakeImages = Effect.fn("Sessions.intakeImages")(function* <E, R>(
			{ text, pending }: Effect.Success<ReturnType<typeof splitImages>>,
			where: string,
			admit: Effect.Effect<void, E, R>,
			scope: readonly [sessionId: SessionId, ...coordinates: ReadonlyArray<unknown>],
			workspaceId: WorkspaceId,
		) {
			if (pending.length === 0) {
				return [] as MessageImages
			}
			yield* admit
			yield* checkImageBytes(where, text.map((block) => block.text).join("\n"), pending)
			return yield* storeImages(intake, pending, scope, workspaceId)
		})

		const checkRuntime = (
			harness: AgentHarness,
			modelId: string,
			agent: AgentVersionSnapshot,
			workspaceId: WorkspaceId,
			tools: ReadonlyArray<AgentTool> = agent.tools,
		) =>
			Effect.gen(function* () {
				if (harness === "custom" && !hasCustomHarness) {
					return yield* reject(400, "The custom harness is not configured for this deployment.")
				}
				const resolved = resolveHarnessModel(
					harness,
					modelId,
					resolveCatalogModel(modelId, customProviders),
					customProviders,
				)
				if (
					modelId.length > MAX_MODEL_ID_LENGTH ||
					resolved === null ||
					!supportsHarnessModel(harness, resolved, customProviders)
				) {
					return yield* reject(400, `Harness "${harness}" does not support model "${modelId}".`)
				}
				const declared = harnessTools(tools)
				const conflict = managedModelToolConflict(harness, modelId, declared)
				if (conflict !== null) {
					return yield* reject(400, conflict)
				}
				const credentialId = agent.model.provider_credential_id
				if (harness === "pi" && agent.subagents !== null) {
					const listed = yield* Effect.forEach(
						agent.subagents.agents ?? [],
						(entry) => resolvePinnedAgent(entry.agent_id, entry.version ?? 0),
						{ concurrency: 8 },
					)
					const roster = listed.flatMap((version) => {
						const subagent = subagentAgentOf(version, customProviders)
						return subagent === null ? [] : [subagent]
					})
					const conflict = subagentCredentialConflict(
						{
							provider: resolved.provider,
							...(credentialId === "" ? {} : { modelCredentialId: credentialId }),
						},
						{ maxConcurrent: agent.subagents.max_concurrent, agents: roster },
					)
					if (conflict !== undefined) {
						return yield* reject(400, conflict)
					}
				}
				if (credentialId !== "") {
					const registry = yield* ProviderCredentialRegistry
					const credential =
						registry === null
							? null
							: yield* registry.getProviderCredential(
									ProviderCredentialId.make(credentialId),
									workspaceId,
								)
					if (
						credential === null ||
						credential.provider !==
							harnessModelProvider(harness, resolved.provider, resolved.modelId, customProviders)
					) {
						return yield* reject(
							400,
							"Choose a model that uses the Agent's active provider credential.",
						)
					}
				}
			})

		const reconfigure = (
			session: SessionViewSnapshot,
			asked: {
				readonly mcp_servers?: ReadonlyArray<McpServer> | null
				readonly tools?: ReadonlyArray<AgentToolInput> | null
				readonly mcp_server_credentials?: ReadonlyArray<{
					readonly mcp_server_name: string
					readonly credential_id: string
				}>
			},
		) =>
			Effect.gen(function* () {
				if (
					asked.mcp_servers === undefined &&
					asked.tools === undefined &&
					asked.mcp_server_credentials === undefined
				) {
					return undefined
				}
				if (session.status === "terminated") {
					return yield* new SessionTerminated({ session_id: session.id })
				}
				if (session.status === "running") {
					return yield* new SessionToolsBusy({ session_id: session.id })
				}
				const agent = yield* resolvePinnedAgent(session.agent_id, session.agent_version)
				const before = decodeSessionOverrides(session.overrides)
				const harness = session.runtime?.harness ?? agent.harness
				if (!isAgentHarness(harness)) {
					return yield* reject(400, `Agent ${session.agent_id} has no available harness.`)
				}
				const configured = yield* declareSessionTools(
					asked,
					before,
					agent,
					harness,
					session.runtime?.model.id ?? before?.model?.id ?? agent.model.id,
				)
				const { mcp_servers: _servers, tools: _tools, ...kept } = before ?? {}
				const effective = sessionToolConfiguration(agent, configured)
				const was = serverUrls(sessionToolConfiguration(agent, before))
				const now = serverUrls(effective)
				const named = new Set(
					(asked.mcp_server_credentials ?? []).map((pair) => pair.mcp_server_name),
				)
				const carried = session.mcp_server_credentials.flatMap(
					({ mcp_server_name, credential_id }) =>
						named.has(mcp_server_name) ||
						was.get(mcp_server_name) === undefined ||
						was.get(mcp_server_name) !== now.get(mcp_server_name)
							? []
							: [{ mcp_server_name, credential_id }],
				)
				const mcp_server_credentials = yield* mcpCredentialsFor({
					servers: effective.mcp_servers,
					tools: effective.tools,
					environment_id: EnvironmentId.make(session.environment_id),
					vault_ids: session.vault_ids,
					explicit: [...(asked.mcp_server_credentials ?? []), ...carried],
					workspace_id: session.workspace_id,
				})
				const next = { ...kept, ...configured }
				const overrides = encodeSessionOverrides(next)
				if (overrides === undefined && Object.keys(next).length > 0) {
					return yield* reject(400, "The session's overrides could not be stored.")
				}
				return { overrides: overrides ?? null, mcp_server_credentials }
			})

		const retrieve = (id: SessionId, resolve: typeof resolvePinnedAgent = resolvePinnedAgent) =>
			Effect.gen(function* () {
				const snapshot = yield* existing(id)
				const agent = yield* resolve(snapshot.agent_id, snapshot.agent_version)
				return serializeSession(snapshot, agent)
			})

		const storeToken = (
			sessionId: SessionId,
			resourceId: SessionResourceId,
			authorization_token: RepositoryToken,
			replace: boolean,
		) =>
			harness
				.storeRepositoryToken({
					session_id: sessionId,
					resource_id: resourceId,
					authorization_token,
					replace,
				})
				.pipe(
					Effect.catchTag("HarnessUnavailable", () =>
						reject(
							503,
							`The token for resource ${resourceId} of session ${sessionId} could not be stored. Send it again with POST /v1/sessions/${sessionId}/resources/${resourceId}.`,
						),
					),
				)

		const existingResource = (sessionId: SessionId, resourceId: SessionResourceId) =>
			Effect.gen(function* () {
				const session = yield* existing(sessionId)
				const resource = session.resources.find(({ id }) => id === resourceId)
				if (resource === undefined) {
					return yield* reject(404, `Resource ${resourceId} not found in session ${sessionId}.`)
				}
				return { session, resource }
			})

		const ensureDefaultEnvironment = (workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const identity = yield* createIdentity(digest, random, {
					resource: "environment",
					key: "checkfu:default-environment",
					scope: workspaceCreationScope(workspaceId),
					body: { name: "default" },
				})
				const defaultId = EnvironmentId.make(identity.id)
				const current = yield* environments.get(defaultId)
				if (current.status === "" || current.status === "deleted") {
					yield* environments
						.send(
							new CreateEnvironment({
								environment_id: defaultId,
								workspace_id: workspaceId,
								name: "default",
								description: "Auto-provisioned default environment",
								config: materializeEnvironmentConfig(undefined),
								metadata: encodeResourceMetadata(environmentMetadata(undefined)),
							}),
						)
						.pipe(Effect.catchTag("EnvironmentAlreadyExists", () => Effect.void))
				}
				return defaultId
			})

		return handlers
			.handle("create", ({ payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const idempotencyKey = headers["idempotency-key"]
					const agent = payload.agent
					const rawAgentId = typeof agent === "string" ? agent : agent.id
					const decodedAgentId = Schema.decodeOption(AgentId)(rawAgentId)
					if (Option.isNone(decodedAgentId)) {
						return yield* reject(404, `Agent ${rawAgentId} not found.`)
					}
					const agentId = decodedAgentId.value
					const environmentId =
						payload.environment_id === undefined
							? yield* ensureDefaultEnvironment(workspaceId)
							: yield* Option.match(Schema.decodeOption(EnvironmentId)(payload.environment_id), {
									onNone: () => reject(404, `Environment ${payload.environment_id} not found.`),
									onSome: Effect.succeed,
								})
					const missing = {
						AgentNotFound: () => reject(404, `Agent ${agentId} not found.`),
						AgentVersionNotFound: ({ version }: { readonly version: number }) =>
							reject(404, `Agent ${agentId} has no version ${version}.`),
						EnvironmentNotFound: () => reject(404, `Environment ${environmentId} not found.`),
					}
					const agentVersion = typeof agent === "string" ? null : (agent.version ?? null)
					const askedOverrides = typeof agent === "string" ? undefined : agent.overrides
					const overrideModel =
						askedOverrides?.model === undefined
							? undefined
							: normalizeAgentModel(askedOverrides.model)
					const chosen = {
						...(overrideModel === undefined ? {} : { model: { id: overrideModel.id } }),
						...(askedOverrides?.effort === undefined ? {} : { effort: askedOverrides.effort }),
						...(askedOverrides?.system === undefined ? {} : { system: askedOverrides.system }),
					}
					const askedTools =
						askedOverrides?.mcp_servers === undefined && askedOverrides?.tools === undefined
							? undefined
							: {
									...(askedOverrides.mcp_servers === undefined
										? {}
										: { mcp_servers: askedOverrides.mcp_servers }),
									...(askedOverrides.tools === undefined ? {} : { tools: askedOverrides.tools }),
								}
					const chosenText = encodeSessionOverrides(chosen)
					const title = payload.title ?? null
					const splits = yield* Effect.forEach(payload.initial_events ?? [], ({ content }, index) =>
						splitImages(intake, content, `initial_events[${index}]`, workspaceId),
					)
					const imageCount = splits.reduce((count, { pending }) => count + pending.length, 0)
					const messages = yield* Effect.forEach(splits, ({ text, pending }, index) =>
						messageContent(text, pending.length > 0).pipe(
							Effect.catch(() =>
								reject(
									400,
									`initial_events[${index}] combined text must be at most ${MAX_MESSAGE_TEXT_LENGTH} characters, and at least 1 without images.`,
								),
							),
						),
					)
					const initialMessage = messages[0]
					const initialPlan =
						messages.length <= 1
							? undefined
							: { count: messages.length, messages: encodeInitialMessages(messages) }
					if (
						initialPlan !== undefined &&
						initialMessagesBytes(initialPlan.messages) > MAX_SESSION_INITIAL_MESSAGES_BYTES
					) {
						return yield* errorResponse(
							apiError(
								413,
								`Initial messages exceed ${MAX_SESSION_INITIAL_MESSAGES_BYTES} bytes of JSON-encoded text.`,
								yield* currentRequestId,
							),
						)
					}
					const asked = (payload.resources ?? []).map(askedResource)
					const identity = yield* createIdentity(digest, random, {
						resource: "session",

						key: idempotencyKey,
						scope: workspaceCreationScope(workspaceId),
						body: {
							agent_id: agentId,
							agent_version: agentVersion,
							environment_id: environmentId,
							title,
							...(chosenText === undefined ? {} : { overrides: chosenText }),
							...(askedTools === undefined ? {} : { tool_overrides: askedTools }),
							...sessionModelSpendLimitOf(payload),
							initial_events: messages,
							...(imageCount === 0
								? {}
								: {
										initial_images: (payload.initial_events ?? []).map(({ content }) =>
											content.filter((block) => block.type === "image"),
										),
									}),
							vault_ids: payload.vault_ids,
							mcp_server_credentials: payload.mcp_server_credentials,
							...(payload.machine_credentials === undefined
								? {}
								: { machine_credentials: payload.machine_credentials }),
							...(asked.length === 0 ? {} : { resources: asked }),
							...(payload.metadata === undefined ? {} : { metadata: payload.metadata }),
						},
					})
					const id = SessionId.make(identity.id)
					const sendOptions = identity.options
					const unverified = reject(
						503,
						`The creation receipt for session ${id} is unavailable. Retry the request.`,
					)
					let replay = false
					if (sendOptions !== undefined) {
						const committed = yield* sessions.get(id).pipe(Effect.catchDefect(() => unverified))
						if (committed._tag === "AdmissionFenced") {
							return yield* reusedKey
						}
						if (sessionWasAdmitted(committed) && committed.workspace_id !== workspaceId) {
							return yield* reusedKey
						}
						replay = sessionWasAdmitted(committed)
					}
					const given = replay
						? {
								agent_version: agentVersion,
								agent: undefined,
								text: NO_MCP_SERVER_CREDENTIALS,
								machine: undefined,
								skills: yield* pinnedSkills(agentId, agentVersion),
								overrides: undefined,
							}
						: yield* credentialsFor(
								agentId,
								agentVersion,
								environmentId,
								payload,
								workspaceId,
								askedTools === undefined
									? undefined
									: (version, resolvedAgent) =>
											Effect.gen(function* () {
												const pinned =
													resolvedAgent ?? (yield* resolvePinnedAgent(agentId, version))
												if (!isAgentHarness(pinned.harness)) {
													return yield* reject(400, `Agent ${agentId} has no available harness.`)
												}
												return yield* declareSessionTools(
													askedTools,
													undefined,
													pinned,
													pinned.harness,
													overrideModel?.id ?? pinned.model.id,
												)
											}),
							).pipe(Effect.catchTags(missing))
					const overrides =
						askedTools === undefined
							? chosenText
							: replay
								? chosenText
								: encodeSessionOverrides({ ...chosen, ...given.overrides })
					if (!replay && askedTools !== undefined && overrides === undefined) {
						return yield* reject(400, "The session's overrides could not be stored.")
					}
					const mounting = withAgentSkills(payload.resources ?? [], given.skills)
					const givenVersion = given.agent_version
					if (!replay && overrideModel !== undefined && givenVersion !== null) {
						const pinned = given.agent ?? (yield* resolvePinnedAgent(agentId, givenVersion))
						if (!isAgentHarness(pinned.harness)) {
							return yield* reject(400, `Agent ${agentId} has no available harness.`)
						}
						yield* checkRuntime(
							pinned.harness,
							overrideModel.id,
							pinned,
							workspaceId,
							sessionToolConfiguration(pinned, given.overrides).tools,
						)
					}
					let initialImages: ReadonlyArray<ReadonlyArray<MessageImage>> = []
					if (imageCount > 0) {
						if (!replay && givenVersion !== null) {
							const pinned = given.agent ?? (yield* resolvePinnedAgent(agentId, givenVersion))
							yield* requireImageInput(
								pinned.harness,
								overrideModel?.id ?? pinned.model.id,
								"user_message",
							)
						}
						yield* checkImageBytes(
							"initial_events",
							messages.flatMap((blocks) => blocks.map((block) => block.text)).join("\n"),
							splits.flatMap(({ pending }) => pending),
						)
						initialImages = yield* Effect.forEach(splits, ({ pending }, index) =>
							storeImages(intake, pending, [id, "initial", index], workspaceId),
						)
					}
					const plan =
						imageCount === 0
							? initialPlan
							: {
									count: messages.length,
									messages: encodeInitialMessages(
										messages,
										initialImages.map((images) => (images.length === 0 ? undefined : images)),
									),
								}
					const resources = replay
						? []
						: yield* decodeResources(
								yield* Effect.forEach(
									yield* Effect.forEach(mounting, (resource) =>
										requestedResource(resource, workspaceId),
									),
									(resource, index) =>
										Effect.map(
											idempotencyKey === undefined
												? randomId(random, "sesrsc")
												: idempotentId(digest, "sesrsc", [
														"create",
														"session",
														"resource",
														...(workspaceId === DEFAULT_WORKSPACE_ID ? [] : [workspaceId]),
														idempotencyKey,
														index,
													]),
											(resourceId) => ({ id: resourceId, ...resource }),
										),
								),
							).pipe(Effect.catchTag("SchemaError", (error) => reject(400, error.message)))
					const admission = {
						session_id: id,
						workspace_id: workspaceId,
						agent_id: agentId,
						agent_version: given.agent_version,
						mcp_server_credentials: given.text,
						...(given.machine === undefined ? {} : { machine_credentials: given.machine }),
						environment_id: environmentId,
						title,
						...sessionModelSpendLimitOf(payload),
						resources,
						...repositoryTokensOf(resources),
						vault_ids: [...new Set(payload.vault_ids)],
						...(payload.metadata === undefined
							? {}
							: { metadata: encodeResourceMetadata(payload.metadata) }),
					}
					const refused = {
						SessionAlreadyExists: () => reusedKey,
						FileNotFound: ({ file_id }: { file_id: string }) =>
							reject(404, `File ${file_id} not found.`),
						ArtifactNotFound: ({ artifact_id }: { artifact_id: string }) =>
							reject(404, `Artifact ${artifact_id} not found.`),
						ArtifactVersionNotFound: ({
							artifact_id,
							version,
						}: {
							artifact_id: string
							version: number
						}) => reject(404, `Artifact ${artifact_id} has no version ${version}.`),
						MemoryStoreNotFound: ({ memory_store_id }: { memory_store_id: string }) =>
							reject(404, `Memory store ${memory_store_id} not found.`),
						MemoryStoreArchived: ({ memory_store_id }: { memory_store_id: string }) =>
							reject(409, `Memory store ${memory_store_id} is archived.`),
						...missing,
					}
					// The host looks up the original command receipt before deciding against the current state.
					const send =
						initialMessage !== undefined ||
						askedTools !== undefined ||
						overrides !== undefined ||
						mounting.some((resource) => resource.type !== "github_repository")
							? admitMounted.send(
									new AdmitMountedSession({
										...admission,
										...(overrides === undefined ? {} : { overrides }),
										initial:
											plan !== undefined
												? { type: "queue", plan }
												: initialMessage === undefined
													? { type: "idle" }
													: { type: "start", content: initialMessage },
									}),
									sendOptions,
								)
							: plan !== undefined
								? admitWithMessages.send(
										new AdmitSessionWithMessages({ ...admission, initial_messages: plan }),
										sendOptions,
									)
								: admitSession.send(new AdmitSession(admission), sendOptions)
					const receipt = yield* Unify.unify(send).pipe(
						Effect.catchTags(refused),
						Effect.catchDefect((cause) => (replay ? unverified : Effect.die(cause))),
					)
					const created = receipt.events.find((event) => event._tag === "session.created")
					if (created?._tag !== "session.created") {
						return yield* unverified
					}
					const unstored = yield* Effect.forEach(payload.resources ?? [], (resource, index) =>
						Effect.gen(function* () {
							if (
								resource.type !== "github_repository" ||
								resource.authorization_token === undefined
							) {
								return []
							}
							const stored = created.resources[index]
							if (stored?.type !== "github_repository" || stored.requires_token !== true) {
								return yield* unverified
							}
							return yield* harness
								.storeRepositoryToken({
									session_id: id,
									resource_id: stored.id,
									authorization_token: Redacted.make(resource.authorization_token),
									replace: false,
								})
								.pipe(
									Effect.as([]),
									Effect.catchTag("HarnessUnavailable", () => Effect.succeed([stored.id])),
								)
						}),
					)
					if (unstored.flat().length > 0) {
						return yield* reject(
							503,
							`The tokens for resources ${unstored.flat().join(", ")} of session ${id} could not be stored. Send each again with POST /v1/sessions/${id}/resources/{resource_id}.`,
						)
					}
					const pinnedReady =
						given.agent !== undefined && created.agent_version === given.agent.version
							? given.agent
							: yield* waitForPinnedAgentVersion(
									created.agent_id,
									created.agent_version,
									yield* AgentVersionWaitTimeout,
								).pipe(orCommitted(notReadable(id)))
					const finished =
						created.initial_messages === undefined
							? undefined
							: (yield* recordInitialMessages(sessions, id, created.initial_messages.messages)).at(
									-1,
								)
					const ref = Session.ref(id)
					const createdResponse = (snapshot: SessionViewSnapshot) => ({
						...serializeSession(snapshot, pinnedReady),
						status: initialMessage === undefined ? ("idle" as const) : ("running" as const),
						requires_action: false,
						turn: initialMessage === undefined ? 0 : 1,
						usage: { input_tokens: 0, output_tokens: 0 },
						updated_at: snapshot.created_at,
						archived_at: null,
					})
					const committedCreated = (archivedDuringSeeding: boolean) =>
						Effect.gen(function* () {
							const state = yield* sessions.get(id)
							if (!sessionWasAdmitted(state)) {
								return yield* reject(404, `Session ${id} not found.`)
							}
							if (state.created_at === 0) {
								return yield* notReadable(id)
							}
							const base = createdSessionSnapshot(id, created, recordedAt(state.created_at))
							if (archivedDuringSeeding) {
								if (state._tag !== "Terminated" || state.archived_at === null) {
									return yield* notReadable(id)
								}
								return serializeSession(
									{
										...base,
										status: "terminated",
										turn: 0,
										updated_at: recordedAt(state.updated_at),
										archived_at: recordedAt(state.archived_at),
									},
									pinnedReady,
								)
							}
							return createdResponse(base)
						})
					if (
						created.initial_messages !== undefined &&
						finished?.events.some(
							(event) => event._tag === "session.status_running" && event.turn === 1,
						) !== true
					) {
						return yield* sessionViews
							.waitFor(
								ref,
								{ status: "terminated", turn: 0, archived_at: { not: null } },
								{ timeout: yield* SessionReadWaitTimeout },
							)
							.pipe(
								Effect.flatMap((archived) =>
									archived === null
										? committedCreated(true)
										: Effect.succeed(serializeSession(archived, pinnedReady)),
								),
								orCommitted(committedCreated(true)),
							)
					}
					const sessionCommit = commitForStream(
						finished?.commits ?? receipt.commits,
						`Session/${id}`,
					)
					const sessionTimeout = yield* SessionReadWaitTimeout
					return yield* sessionViews
						.get(
							ref,
							sessionCommit === undefined
								? {}
								: { atLeast: sessionCommit, timeout: sessionTimeout },
						)
						.pipe(
							Effect.flatMap((result) =>
								Option.match(result, {
									onNone: () => committedCreated(false),
									onSome: (snapshot) =>
										snapshot === null
											? committedCreated(false)
											: Effect.succeed(createdResponse(snapshot)),
								}),
							),
							orCommitted(committedCreated(false)),
						)
				}).pipe(handled),
			)
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					if (query.agent_version !== undefined && query.agent_id === undefined) {
						return yield* reject(400, "Specify agent_id when filtering by agent_version.")
					}
					const marker = query.page === undefined ? null : sessionPageMarker.exec(query.page)
					if (query.page !== undefined && marker === null) {
						return yield* reject(400, "Invalid Session page cursor.")
					}
					const cursorOrder = marker === null ? undefined : marker[2] === "asc" ? "asc" : "desc"
					if (
						cursorOrder !== undefined &&
						query.order !== undefined &&
						cursorOrder !== query.order
					) {
						return yield* reject(400, "The page cursor was issued for a different order.")
					}
					const order = cursorOrder ?? query.order ?? "desc"
					const cursor = marker === null ? undefined : `${marker[1]}:${marker[4]}`
					const dates = sessionCreationRange(query)
					const title = listingSearchKey(query.title ?? "")
					const filters = {
						workspace_id: workspaceId,
						...dates,
						...(query.agent_id === undefined ? {} : { agent_id: query.agent_id }),
						...(query.agent_version === undefined ? {} : { agent_version: query.agent_version }),
						...(title === "" ? {} : { title_contains: title }),
						...(query.automation_id === undefined ? {} : { deployment_id: query.automation_id }),
						...(query.memory_store_id === undefined
							? {}
							: { memory_store_id: query.memory_store_id }),
						...(query.statuses === undefined ? {} : { statuses: query.statuses }),
						...(query.requires_action === undefined
							? {}
							: { requires_action: query.requires_action }),
						...(query.include_archived === true ? { include_archived: true } : {}),
					}
					if (
						cursor !== undefined &&
						!containsListingTime(parseListingCursor(cursor).created_at, dates)
					) {
						return yield* reject(
							400,
							"The page cursor is outside the requested creation time range.",
						)
					}
					const previous = marker?.[3] === "prev"
					const reverseOrder = order === "asc" ? "desc" : "asc"
					const pinned = yield* Cache.make({
						capacity: LIST_PAGE_MAX,
						lookup: (key: string) =>
							resolvePinnedAgent(
								key.slice(key.indexOf(":") + 1),
								Number(key.slice(0, key.indexOf(":"))),
							),
					})
					const readPage = (order: ListingOrder, page?: string, limit?: number) =>
						list.scan(
							"session",
							{
								...filters,
								order,
								...(page === undefined ? {} : { page }),
								...(limit === undefined ? {} : { limit }),
							},
							(id) =>
								retrieve(SessionId.make(id), (agentId, version) =>
									Cache.get(pinned, `${version}:${agentId}`),
								),
							(resource) =>
								(query.statuses?.includes(resource.status) ?? true) &&
								(query.requires_action === undefined ||
									query.requires_action === resource.requires_action),
						)
					const { page, lastScanned } = yield* readPage(
						previous ? reverseOrder : order,
						cursor,
						query.limit,
					)
					const data = previous ? page.data.toReversed() : page.data
					const oppositeEdge =
						sessionPagePosition(previous ? data.at(-1) : data[0]) ?? lastScanned ?? cursor ?? null
					let opposite: string | null = null
					if (cursor !== undefined && oppositeEdge !== null) {
						// The current filters may exclude the row that originally produced the cursor.
						const { page: probe } = yield* readPage(
							previous ? order : reverseOrder,
							oppositeEdge,
							1,
						)
						if (probe.data.length > 0 || probe.next_page !== null) {
							opposite = oppositeEdge
						}
					}
					return {
						data,
						next_page: sessionPageToken(previous ? opposite : page.next_page, order, "next"),
						prev_page: sessionPageToken(previous ? page.next_page : opposite, order, "prev"),
					}
				}).pipe(handled),
			)
			.handle("get", ({ params }) => retrieve(params.session_id).pipe(handled))
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const sessionId = params.session_id
					const current = yield* existing(sessionId)
					const metadata =
						payload.metadata === undefined
							? undefined
							: yield* applyMetadataPatch(current.metadata, payload.metadata)
					const configuration = yield* reconfigure(current, payload)
					const receipt = yield* sessions.send(
						new UpdateSession({
							session_id: sessionId,
							changes: {
								...(payload.title === undefined ? {} : { title: payload.title }),
								...(metadata === undefined || metadata === current.metadata ? {} : { metadata }),
								...(configuration === undefined ? {} : { configuration }),
								...(payload.model_spend_limit_micro_usd === undefined
									? {}
									: { model_spend_limit_micro_usd: payload.model_spend_limit_micro_usd }),
							},
						}),
					)
					const updated = yield* sessionViews
						.get(Session.ref(sessionId), { atLeast: receipt })
						.pipe(orCommitted(notReadable(sessionId)))
					const snapshot = yield* present(updated, 500, "Failed to load updated session.")
					const agent = yield* resolvePinnedAgent(snapshot.agent_id, snapshot.agent_version).pipe(
						orCommitted(notReadable(sessionId)),
					)
					return serializeSession(snapshot, agent)
				}).pipe(handled),
			)
			.handle("selectRuntime", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const model = normalizeAgentModel(payload.model)
					const { harness } = payload
					const sessionId = params.session_id
					const current = yield* existing(sessionId)
					const agent = yield* resolvePinnedAgent(current.agent_id, current.agent_version)
					if (agent.subagents !== null && harness !== "pi") {
						return yield* reject(409, "This Session uses subagents, which require the Pi harness.")
					}
					yield* checkRuntime(
						harness,
						model.id,
						agent,
						workspaceId,
						sessionToolConfiguration(agent, decodeSessionOverrides(current.overrides)).tools,
					)
					if (Option.isSome(workspaces) && current.turn > 0) {
						yield* workspaces.value.checkpointWorkspace(sessionId, { turn: current.turn }).pipe(
							Effect.timeoutOption("6 seconds"),
							Effect.tapError((error) =>
								Effect.logWarning(
									"Workspace checkpoint failed before runtime switch",
									sessionId,
									error.cause,
								),
							),
							Effect.ignore,
						)
					}
					const receipt = yield* sessions.send(
						new SelectSessionRuntime({
							session_id: sessionId,
							harness,
							model,
						}),
					)
					const selected = yield* sessionViews.get(Session.ref(sessionId), { atLeast: receipt })
					const snapshot = Option.getOrNull(selected)
					if (snapshot === null) {
						return yield* reject(503, `Session ${sessionId} is not ready yet.`)
					}
					return serializeSession(snapshot, agent)
				}).pipe(handled),
			)
			.handle("archive", ({ params }) =>
				Effect.gen(function* () {
					yield* requireAdmitted(params.session_id)
					const result = yield* archiveAndRead(
						params.session_id,
						"Session",
						sessions.send(new ArchiveSession({ session_id: params.session_id })),
						(receipt) => sessionViews.get(Session.ref(params.session_id), { atLeast: receipt }),
						notReadable(params.session_id),
					)
					const agent = yield* resolvePinnedAgent(result.agent_id, result.agent_version).pipe(
						orCommitted(notReadable(params.session_id)),
					)
					return serializeSession(result, agent)
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const id = params.session_id
					yield* requireAdmitted(id)
					const archived = yield* sessions.send(new ArchiveSession({ session_id: id }))
					const view = Option.getOrNull(
						yield* sessionViews
							.get(Session.ref(id), { atLeast: archived })
							.pipe(orCommitted(Effect.succeedNone)),
					)
					if (view === null) {
						return yield* deleteUnfinished(id, "its runtime could not be read")
					}
					const {
						entries: [termination],
					} = yield* sessionViews.list(Session.ref(id), {
						take: 1,
						order: "desc",
						where: { _tag: "session.status_terminated" },
					})
					const stopped = termination?.event
					if (stopped?._tag === "session.status_terminated" && stopped.running_turn !== null) {
						yield* harness
							.interrupt({
								session_id: id,
								turn: stopped.running_turn,
								...(stopped.runtime === undefined ? {} : { runtime: stopped.runtime }),
							})
							.pipe(
								Effect.catchTag("HarnessUnavailable", () =>
									deleteUnfinished(id, "its running turn could not be stopped"),
								),
							)
					}
					yield* harness
						.eraseSession({ session_id: id, generation: view.runtime?.generation ?? 0 })
						.pipe(
							Effect.catchTag("HarnessUnavailable", () =>
								deleteUnfinished(id, "its runtime could not be erased"),
							),
						)
					yield* closeAndArchiveSessionAutomations(id)
					const receipt = yield* Effect.orDie(
						sessions.rewrite(id, new DeleteSession(), { rewriteId: "session-delete" }),
					)
					yield* sessions.rewritten(receipt).pipe(bestEffortAfterCommit)
					return { id, type: "session_deleted" as const }
				}).pipe(handled),
			)
			.handle("getOutputs", ({ params }) =>
				Effect.gen(function* () {
					const sessionId = params.session_id
					yield* requireAdmitted(sessionId)
					const record = yield* outputs.get(sessionId)
					const saved = yield* Effect.forEach(
						decodeSavedOutputs(record.files),
						({ file_id }) =>
							Effect.map(files.get(file_id), (state) =>
								state.status === "ready" && state.origin_session_id === sessionId
									? [fileResource(file_id, state)]
									: [],
							),
						{ concurrency: 8 },
					)
					return {
						type: "session_outputs" as const,
						session_id: sessionId,
						turn: record.turn,
						status:
							record.outcome === "saved"
								? ("saved" as const)
								: record.outcome === "skipped"
									? ("skipped" as const)
									: ("none" as const),
						reason: record.reason === "" ? null : record.reason,
						files: saved.flat(),
						skipped: decodeSkippedOutputs(record.skipped),
						recorded_at: record.turn === 0 ? null : DateTime.makeUnsafe(record.recorded_at),
					}
				}).pipe(handled),
			)
			.handle("getUsage", ({ params }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					return sessionUsageResource(params.session_id, yield* usage.get(params.session_id))
				}).pipe(handled),
			)
			.handle("listUsageRequests", ({ params, query }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					const page = yield* usageHistory.list(SessionUsage.ref(params.session_id), {
						...(query.page === undefined ? {} : { after: Number(query.page) }),
						take: query.limit ?? DEFAULT_MODEL_USAGE_PAGE_SIZE,
						order: query.order ?? "asc",
					})
					const { data, lastHandled, firstOmitted } = yield* hydratePage(
						page.entries,
						({ event }) =>
							Effect.map(usageRequests.get(event.request_id), (state) =>
								modelUsageResource(params.session_id, event.request_id, state),
							),
					)
					return listPage(
						data,
						firstOmitted === undefined ? page.cursor : (lastHandled?.envelope.seq ?? page.cursor),
					)
				}).pipe(handled),
			)
			.handle("listOutputHistory", ({ params, query }) =>
				Effect.gen(function* () {
					const sessionId = params.session_id
					yield* existing(sessionId)
					const page = yield* outputHistory.list(SessionOutputs.ref(sessionId), {
						...(query.page === undefined ? {} : { after: Number(query.page) }),
						take: query.limit ?? MAX_OUTPUT_HISTORY_PAGE_SIZE,
						order: query.order ?? "asc",
					})
					const savedFiles = yield* Cache.make({
						capacity: MAX_OUTPUT_HISTORY_PAGE_SIZE * MAX_OUTPUT_FILES,
						lookup: (fileId: FileId) =>
							Effect.map(files.get(fileId), (state) =>
								state.status === "ready" && state.origin_session_id === sessionId
									? [fileResource(fileId, state)]
									: [],
							),
					})
					const { data, lastHandled, firstOmitted } = yield* hydratePage(
						page.entries,
						({ event, envelope }) =>
							Effect.gen(function* () {
								const captured = event._tag === "session_outputs.saved"
								const saved = captured
									? yield* Effect.forEach(
											decodeSavedOutputs(event.files),
											({ file_id }) => Cache.get(savedFiles, file_id),
											{ concurrency: 8 },
										)
									: []
								return {
									type: "session_output_capture" as const,
									session_id: sessionId,
									turn: event.turn,
									status: captured ? ("saved" as const) : ("skipped" as const),
									reason: captured ? null : event.reason,
									files: saved.flat(),
									skipped: captured ? decodeSkippedOutputs(event.skipped) : [],
									recorded_at: envelope.at,
								}
							}),
					)
					return listPage(
						data,
						firstOmitted === undefined ? page.cursor : (lastHandled?.envelope.seq ?? page.cursor),
					)
				}).pipe(handled),
			)
			.handle("listResources", ({ params, query }) =>
				Effect.gen(function* () {
					const session = yield* existing(params.session_id)
					const { resources } = session
					const cursor = query.page
					const start =
						cursor === undefined ? 0 : resources.findIndex(({ id }) => id === cursor) + 1
					if (cursor !== undefined && start === 0) {
						return yield* reject(
							400,
							"The page cursor does not identify a resource in this session.",
						)
					}
					const end = query.limit === undefined ? resources.length : start + query.limit
					const data = serializeResources(resources.slice(start, end), session)
					return listPage(data, end < resources.length ? (data.at(-1)?.id ?? null) : null)
				}).pipe(handled),
			)
			.handle("getResource", ({ params }) =>
				Effect.gen(function* () {
					const { session, resource } = yield* existingResource(
						params.session_id,
						params.resource_id,
					)
					const [item] = serializeResources([resource], session)
					return yield* present(Option.fromNullishOr(item), 404, "Resource not found.")
				}).pipe(handled),
			)
			.handle("addResource", ({ params, payload }) =>
				Effect.gen(function* () {
					const sessionId = params.session_id
					const session = yield* existing(sessionId)
					if (session.status === "terminated") {
						return yield* reject(409, `Session ${sessionId} is terminated.`)
					}
					const resource = yield* decodeFileMount({
						id: yield* randomId(random, "sesrsc"),
						...(yield* requestedResource(payload, session.workspace_id)),
					}).pipe(Effect.orDie)
					yield* decodeResources([...session.resources, resource]).pipe(
						Effect.catchTag("SchemaError", (error) => reject(400, error.message)),
					)
					const receipt = yield* addSessionFile
						.send(new AddSessionFile({ session_id: sessionId, resource }))
						.pipe(
							Effect.catchTags({
								SessionNotFound: () => reject(404, `Session ${sessionId} not found.`),
								SessionTerminated: () => reject(409, `Session ${sessionId} is terminated.`),
								FileNotFound: ({ file_id }) => reject(404, `File ${file_id} not found.`),
							}),
						)
					const ref = Session.ref(sessionId)
					const commit = receipt.commits.find(({ stream }) => stream === `Session/${sessionId}`)
					const updated = yield* sessionViews
						.get(ref, commit === undefined ? {} : { atLeast: commit })
						.pipe(orCommitted(notReadable(sessionId)))
					const snapshot = yield* present(updated, 500, "Failed to load updated session.")
					const [item] = serializeResources(
						snapshot.resources.filter(({ id }) => id === resource.id),
						snapshot,
					)
					return yield* present(
						Option.fromNullishOr(item),
						409,
						`Another change to session ${sessionId}'s resources took ${resource.mount_path}. List the resources and try again.`,
					)
				}).pipe(handled),
			)
			.handle("deleteResource", ({ params }) =>
				Effect.gen(function* () {
					const { session, resource } = yield* existingResource(
						params.session_id,
						params.resource_id,
					)
					if (resource.type !== "file") {
						return yield* reject(400, `Resource ${resource.id} is not a file.`)
					}
					if (session.status === "terminated") {
						return yield* reject(409, `Session ${session.id} is terminated.`)
					}
					const receipt = yield* sessions.send(
						new RemoveSessionResource({ session_id: session.id, resource_id: resource.id }),
					)
					yield* sessionViews
						.get(Session.ref(session.id), { atLeast: receipt })
						.pipe(orCommitted(notReadable(session.id)))
					return { id: resource.id, type: "session_resource_deleted" as const }
				}).pipe(handled),
			)
			.handle("updateResource", ({ params, payload }) =>
				Effect.gen(function* () {
					const { session, resource } = yield* existingResource(
						params.session_id,
						params.resource_id,
					)
					if (resource.type !== "github_repository") {
						return yield* reject(400, `Resource ${resource.id} is not a repository.`)
					}
					if (session.status === "terminated") {
						return yield* reject(409, `Session ${session.id} is terminated.`)
					}
					yield* storeToken(
						session.id,
						resource.id,
						Redacted.make(payload.authorization_token),
						true,
					)
					if ((yield* sessions.get(session.id))._tag === "Terminated") {
						return yield* reject(409, `Session ${session.id} is terminated.`)
					}
					const [item] = serializeResources([resource], session)
					return yield* present(Option.fromNullishOr(item), 404, "Resource not found.")
				}).pipe(handled),
			)
			.handle("sendEvents", ({ params, headers, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.session_id
					const committedSession = yield* sessions.get(id)
					if (
						sessionWasAdmitted(committedSession) &&
						committedSession.workspace_id !== workspaceId
					) {
						return yield* reject(404, `Session ${id} not found.`)
					}
					const idempotencyKey = headers["idempotency-key"]
					const seenEventIds = new Set<string>()
					const prepared: Array<
						PreparedEvent & {
							readonly eventId: ClientEventId | undefined
							readonly commandId: string
						}
					> = []
					for (const [index, event] of payload.events.entries()) {
						if (event.id !== undefined) {
							if (seenEventIds.has(event.id)) {
								return yield* reject(400, `Duplicate event id "${event.id}" in batch.`)
							}
							seenEventIds.add(event.id)
						}
						const commandId =
							event.id !== undefined
								? yield* sessionEventCommandId(digest, id, { kind: "event", eventId: event.id })
								: idempotencyKey !== undefined
									? yield* sessionEventCommandId(digest, id, {
											kind: "batch",
											key: idempotencyKey,
											index,
										})
									: yield* randomId(random, "evt")
						if (event.type === "user.interrupt") {
							prepared.push({ type: "user.interrupt", eventId: event.id, commandId })
							continue
						}
						if (event.type === "user.tool_confirmation") {
							if (
								event.result === "allow" &&
								event.deny_message !== undefined &&
								event.deny_message !== null
							) {
								return yield* reject(
									400,
									`events[${index}] has a deny_message but allows the call.`,
								)
							}
							prepared.push({
								type: "user.tool_confirmation",
								eventId: event.id,
								commandId,
								tool_use_id: yield* readToolUseId(id, event.tool_use_id),
								result: event.result,
								deny_message: event.deny_message ?? "",
							})
							continue
						}
						if (event.type === "user.custom_tool_result") {
							const split = yield* splitImages(
								intake,
								event.content,
								`events[${index}]`,
								workspaceId,
							)
							const images = yield* intakeImages(
								split,
								`events[${index}]`,
								requireSessionImageInput(id, "custom_tool_result"),
								[id, commandId],
								workspaceId,
							)
							const text = split.text
							const content = yield* Schema.decodeEffect(ToolResultContent)([
								...text,
								...images.map((image) => ({ type: "image" as const, ...image })),
							]).pipe(
								Effect.catch(() =>
									reject(
										400,
										`events[${index}] content is more than ${MAX_CUSTOM_TOOL_RESULT_LENGTH} characters.`,
									),
								),
							)
							prepared.push({
								type: "user.custom_tool_result",
								eventId: event.id,
								commandId,
								custom_tool_use_id: yield* readToolUseId(id, event.custom_tool_use_id),
								content,
								is_error: event.is_error === true,
							})
							continue
						}
						if (event.type === "system.message") {
							prepared.push({
								type: event.type,
								eventId: event.id,
								commandId,
								content: event.content,
							})
							continue
						}
						const split = yield* splitImages(intake, event.content, `events[${index}]`, workspaceId)
						const content = yield* messageContent(split.text, split.pending.length > 0).pipe(
							Effect.catch(() =>
								reject(
									400,
									`events[${index}] combined text must be at most ${MAX_MESSAGE_TEXT_LENGTH} characters, and at least 1 without images.`,
								),
							),
						)
						const images = yield* intakeImages(
							split,
							`events[${index}]`,
							requireSessionImageInput(id, "user_message"),
							[id, commandId],
							workspaceId,
						)
						prepared.push({
							type: event.type,
							eventId: event.id,
							commandId,
							content,
							...(images.length === 0 ? {} : { images }),
						})
					}

					yield* checkQueuedImages(
						id,
						prepared.flatMap((item) => (item.type === "user.message" ? [item] : [])),
					)

					if (idempotencyKey !== undefined) {
						const fingerprint = yield* eventBatchFingerprint(digest, prepared)
						const claim = yield* sessions.send(
							new ClaimIdempotencyKey({ session_id: id, fingerprint }),
							{ commandId: yield* idempotentCommandId(digest, "batch", [id, idempotencyKey]) },
						)
						yield* verifyIdempotencyClaim(claim.events, "idempotency_key.claimed", fingerprint)
					}

					const accepted: Array<SendSessionEventReceipt> = []
					for (const [index, item] of prepared.entries()) {
						const sendOptions = { commandId: item.commandId }
						const eventId = submittedSessionEventId(id, item.commandId)
						const eventConflict =
							item.eventId === undefined && idempotencyKey !== undefined ? reusedKey : reusedEventId
						const claimed =
							item.eventId === undefined && idempotencyKey === undefined
								? Effect.void
								: Effect.gen(function* () {
										const fingerprint = yield* eventBatchFingerprint(digest, [item])
										const claim = yield* sessions
											.send(new ClaimIdempotencyKey({ session_id: id, fingerprint }), sendOptions)
											.pipe(Effect.catchTag("CommandIdReused", () => eventConflict))
										yield* verifyIdempotencyClaim(
											claim.events,
											"idempotency_key.claimed",
											fingerprint,
											eventConflict,
										)
									})
						const outcome =
							item.type === "system.message"
								? yield* settled(
										claimed.pipe(
											Effect.andThen(
												sendSystem.send(
													new SendSystemMessage({
														session_id: id,
														content_json: encodeSystemMessage(item.content),
													}),
													sendOptions,
												),
											),
											Effect.flatMap((receipt) => {
												const recorded = receipt.events.find(
													(event) => event._tag === "system.message",
												)
												return recorded === undefined
													? eventConflict
													: Effect.succeed({
															type: "system.message" as const,
															id: eventId,
															content: recorded.content,
															processed_at: recorded.processed_at,
														})
											}),
										),
									)
								: item.type === "user.tool_confirmation"
									? yield* settled(
											claimed.pipe(
												Effect.andThen(
													confirmTool.send(
														new ConfirmTool({
															session_id: id,
															confirmation_id: toolConfirmationId(id, item.tool_use_id),
															tool_use_id: item.tool_use_id,
															result: item.result,
															deny_message: item.deny_message,
														}),
														sendOptions,
													),
												),
												Effect.map((receipt) => ({
													type: "user.tool_confirmation" as const,
													id: eventId,
													processed_at:
														receipt.events.find((event) => event._tag === "user.tool_confirmation")
															?.processed_at ?? null,
													tool_use_id: toolUseEventId(id, item.tool_use_id),
													result: item.result,
													...(item.deny_message === "" ? {} : { deny_message: item.deny_message }),
												})),
											),
										)
									: item.type === "user.custom_tool_result"
										? yield* settled(
												claimed.pipe(
													Effect.andThen(
														returnCustomToolResult.send(
															new ReturnCustomToolResult({
																session_id: id,
																confirmation_id: toolConfirmationId(id, item.custom_tool_use_id),
																custom_tool_use_id: item.custom_tool_use_id,
																content_json: encodeToolResult(item.content),
																is_error: item.is_error,
															}),
															sendOptions,
														),
													),
													Effect.flatMap((receipt) => {
														const committed = receipt.events.find(
															(event) => event._tag === "user.custom_tool_result",
														)
														if (committed === undefined) {
															return eventConflict
														}
														return Effect.succeed({
															type: "user.custom_tool_result" as const,
															id: eventId,
															processed_at: committed.processed_at,
															custom_tool_use_id: toolUseEventId(id, committed.custom_tool_use_id),
															content: committed.content,
															...(committed.is_error ? { is_error: true } : {}),
														})
													}),
												),
											)
										: item.type === "user.interrupt"
											? yield* settled(
													sessions
														.send(new SendUserInterrupt({ session_id: id }), sendOptions)
														.pipe(
															Effect.catchTag("CommandIdReused", () => eventConflict),
															Effect.flatMap((receipt) =>
																receipt.events.some((event) => event._tag === "user.interrupt")
																	? Effect.succeed({
																			type: "user.interrupt" as const,
																			id: eventId,
																			processed_at: null,
																		})
																	: eventConflict,
															),
														),
												)
											: yield* settled(
													sessions
														.send(
															new SendUserMessage({
																session_id: id,
																content: item.content,
																...(item.images === undefined ? {} : { images: item.images }),
															}),
															sendOptions,
														)
														.pipe(
															Effect.catchTag("CommandIdReused", () => eventConflict),
															Effect.flatMap((receipt) => {
																const committed = receipt.events.find(
																	(event) => event._tag === "user.message",
																)
																const committedImages = committed?.images ?? []
																const requestedImages = item.images ?? []
																if (
																	committed?._tag !== "user.message" ||
																	committed.content.length !== item.content.length ||
																	committed.content.some(
																		({ text }, index) => text !== item.content[index]?.text,
																	) ||
																	committedImages.length !== requestedImages.length ||
																	committedImages.some(({ file_id, media_type }, index) => {
																		const requested = requestedImages[index]
																		return (
																			requested?.file_id !== file_id ||
																			requested.media_type !== media_type
																		)
																	})
																) {
																	return eventConflict
																}
																if (receipt.reply === undefined) {
																	return Effect.die(
																		new Error("SendUserMessage receipt is missing reply."),
																	)
																}
																const queued = !receipt.events.some(
																	(event) => event._tag === "session.status_running",
																)
																return Effect.succeed({
																	type: "user.message" as const,
																	id: eventId,
																	processed_at: null,
																	turn: receipt.reply.turn,
																	queued,
																	content: messageBlocks(committed.content, committed.images),
																})
															}),
														),
												)
						if (outcome._tag === "Failure") {
							const { confirmed, error } = outcome.failure
							yield* recordCommandRejection(error)
							const mapped = toApiError(error, yield* currentRequestId)
							const isUnconfirmed = !confirmed || statusOf(mapped) >= 500
							if (isUnconfirmed) {
								return yield* Effect.fail({
									...mapped,
									...(accepted.length > 0 ? { accepted } : {}),
									unconfirmed_index: index,
								})
							}
							return yield* Effect.fail(
								accepted.length > 0 ? { ...mapped, accepted, failed_index: index } : mapped,
							)
						}
						accepted.push(outcome.success)
					}
					return { data: accepted }
				}).pipe(handled),
			)
			.handle("listEvents", ({ params, query, request }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					const after = query.page === undefined ? undefined : Number(query.page)
					const bracketedTypes = HttpServerRequest.toURL(request).pipe(
						Option.map((url) => url.searchParams.getAll("types[]")),
						Option.getOrElse((): Array<string> => []),
					)
					const additionalTypes = yield* Schema.decodeUnknownEffect(SessionEventTypes)(
						bracketedTypes,
					).pipe(Effect.catch(() => reject(400, "Invalid session event type.")))
					const types = [...(query.types ?? []), ...additionalTypes]
					const gt = query["created_at[gt]"]
					const gte = query["created_at[gte]"]
					const lt = query["created_at[lt]"]
					const lte = query["created_at[lte]"]
					const hasBounds =
						gt !== undefined || gte !== undefined || lt !== undefined || lte !== undefined
					const afterExclusive = epochMillisOr(gt, -Infinity)
					const afterInclusive = epochMillisOr(gte, -Infinity)
					const beforeExclusive = epochMillisOr(lt, Infinity)
					const beforeInclusive = epochMillisOr(lte, Infinity)
					const page = yield* sessionViews.list(Session.ref(params.session_id), {
						...(after === undefined ? {} : { after }),
						take: query.limit ?? 50,
						order: query.order ?? "asc",
						...(types.length === 0
							? {}
							: { where: { OR: types.map((type) => eventTypeFilters[type]) } }),
					})
					const publishedEvent = yield* publishedEvents(page.entries.length, false)
					const readEvent = hasBounds
						? (entry: SessionEventEntry) =>
								publishedEvent(entry).pipe(
									Effect.map((event) => {
										if (event.processed_at === null) {
											return null
										}
										const processed = DateTime.toEpochMillis(event.processed_at)
										return processed > afterExclusive &&
											processed >= afterInclusive &&
											processed < beforeExclusive &&
											processed <= beforeInclusive
											? event
											: null
									}),
								)
						: publishedEvent
					const { data, lastHandled, firstOmitted } = yield* hydratePage(
						page.entries,
						readEvent,
						historyDataBytes,
					)
					// The sequence bound is exclusive in both orders.
					return listPage(
						data,
						firstOmitted === undefined ? page.cursor : (lastHandled?.envelope.seq ?? page.cursor),
					)
				}).pipe(handled),
			)
			.handle("createToken", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					yield* existing(params.session_id)
					const nowMs = yield* Clock.currentTimeMillis
					const iat = Math.floor(nowMs / 1000)
					const ttl = payload.ttl_seconds ?? 3600
					const exp = iat + ttl
					const scopes: ReadonlyArray<SessionTokenScope> =
						payload.scopes !== undefined && payload.scopes.length > 0
							? payload.scopes
							: ["events:read", "events:write", "actions:respond"]
					const token = yield* Effect.promise(() =>
						mintSessionToken(
							{
								tenantId: workspaceId,
								sessionId: params.session_id,
								scopes,
								iat,
								exp,
							},
							sessionTokenSecret,
						),
					)
					return {
						type: "session_token" as const,
						token,
						session_id: params.session_id,
						scopes: [...scopes],
						expires_at: DateTime.makeUnsafe(exp * 1000),
					}
				}).pipe(handled),
			)
			.handle("createRun", ({ params, payload, headers }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					const idempotencyKey = headers["idempotency-key"]
					const beforePage = yield* sessionViews.list(Session.ref(params.session_id), {
						take: 1,
						order: "desc",
					})
					const baselineSeq = beforePage.entries[0]?.envelope.seq ?? 0
					const sendContent = yield* messageContent(
						[{ type: "text", text: payload.prompt }],
						false,
					).pipe(
						Effect.catch(() =>
							reject(400, `prompt must be between 1 and ${MAX_MESSAGE_TEXT_LENGTH} characters.`),
						),
					)
					const commandId =
						idempotencyKey === undefined
							? yield* randomId(random, "run")
							: yield* idempotentCommandId(digest, "run", [params.session_id, idempotencyKey])
					yield* sessions.send(
						new SendUserMessage({
							session_id: params.session_id,
							content: sendContent,
						}),
						{ commandId },
					)
					const eventId = submittedSessionEventId(params.session_id, commandId)
					if (payload.wait !== true) {
						return {
							type: "session_run" as const,
							session_id: params.session_id,
							status: "running" as const,
							text: null,
							stop_reason: null,
							event_id: eventId,
						}
					}
					const deadlineMs = (yield* Clock.currentTimeMillis) + (payload.timeout_ms ?? 30_000)
					let assistantText: string | null = null
					let stopReason: string | null = null
					let settledStatus: "running" | "idle" | "paused" | "terminated" = "running"
					while ((yield* Clock.currentTimeMillis) < deadlineMs) {
						const page = yield* sessionViews.list(Session.ref(params.session_id), {
							after: baselineSeq,
							take: 200,
							order: "asc",
						})
						for (const entry of page.entries) {
							if (entry.event._tag === "agent.message") {
								assistantText = entry.event.content.map((block) => block.text).join("")
							} else if (entry.event._tag === "session.status_idle") {
								stopReason = entry.event.stop_reason.type
								settledStatus = stopReason === "requires_action" ? "paused" : "idle"
							} else if (entry.event._tag === "session.status_terminated") {
								settledStatus = "terminated"
							}
						}
						if (settledStatus !== "running") {
							break
						}
						yield* Effect.sleep("50 millis")
					}
					return {
						type: "session_run" as const,
						session_id: params.session_id,
						status: settledStatus,
						text: assistantText,
						stop_reason: stopReason,
						event_id: eventId,
					}
				}).pipe(handled),
			)
			.handle("fork", ({ params, payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const source = yield* existing(params.session_id)
					const idempotencyKey = headers["idempotency-key"]
					const agentId = AgentId.make(source.agent_id)
					const environmentId = EnvironmentId.make(source.environment_id)
					const title = payload.title === undefined ? source.title : payload.title
					const baseMetadata = resourceMetadataFields(source.metadata).metadata
					const forkedMetadata = encodeResourceMetadata({
						...baseMetadata,
						forked_from_session_id: source.id,
						...(payload.at_seq === undefined ? {} : { forked_at_seq: String(payload.at_seq) }),
					})
					const identity = yield* createIdentity(digest, random, {
						resource: "session",
						key: idempotencyKey,
						scope: workspaceCreationScope(workspaceId),
						body: {
							fork_source: source.id,
							at_seq: payload.at_seq ?? null,
							title,
						},
					})
					const newId = SessionId.make(identity.id)
					const forkAdmission = {
						session_id: newId,
						workspace_id: workspaceId,
						agent_id: agentId,
						agent_version: source.agent_version,
						environment_id: environmentId,
						title,
						vault_ids: source.vault_ids,
						mcp_server_credentials: JSON.stringify(source.mcp_server_credentials),
						...(source.machine_credentials.length === 0
							? {}
							: { machine_credentials: JSON.stringify(source.machine_credentials) }),
						resources: source.resources,
						...repositoryTokensOf(source.resources),
						metadata: forkedMetadata,
						...(typeof source.model_spend_limit_micro_usd === "number"
							? { model_spend_limit_micro_usd: source.model_spend_limit_micro_usd }
							: {}),
					}
					const needsMounted =
						source.overrides !== undefined ||
						source.resources.some((resource) => resource.type !== "github_repository")
					const receipt = yield* needsMounted
						? admitMounted.send(
								new AdmitMountedSession({
									...forkAdmission,
									...(source.overrides === undefined ? {} : { overrides: source.overrides }),
									initial: { type: "idle" },
								}),
								identity.options,
							)
						: admitSession.send(new AdmitSession(forkAdmission), identity.options)
					const commit = commitForStream(receipt.commits, `Session/${newId}`)
					const agent = yield* resolvePinnedAgent(agentId, source.agent_version)
					const projected = yield* sessionViews.get(
						Session.ref(newId),
						commit === undefined ? {} : { atLeast: commit },
					)
					if (Option.isSome(projected) && projected.value !== null) {
						return serializeSession(projected.value, agent)
					}
					return serializeSession(yield* existing(newId), agent)
				}).pipe(handled),
			)
			.handleRaw("streamEvents", ({ params, query, request }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.session_id
					const ref = Session.ref(id)
					const projected = yield* sessionViews.snapshot(ref)
					if (projected.state !== null && projected.state.workspace_id !== workspaceId) {
						return yield* reject(404, `Session ${id} not found.`)
					}
					const head =
						projected.state !== null
							? projected
							: yield* Effect.andThen(existing(id), sessionViews.snapshot(ref))
					const header = request.headers["last-event-id"]
					const rawCursor = header !== undefined && header.length > 0 ? header : query.after
					const after =
						rawCursor === undefined
							? undefined
							: yield* decodeCursor(rawCursor).pipe(
									Effect.catch(() => reject(400, "Cursor must be a non-negative integer.")),
								)
					const from = after ?? 0
					if (head.state !== null && head.state.archived_at !== null && head.cursor <= from) {
						return HttpServerResponse.empty({ status: 204 })
					}
					let cursor = Math.min(from, head.cursor)
					const pagesAfterCursor = (until: "empty" | "last page") =>
						Stream.suspend(() =>
							Stream.paginate(cursor, (seq: number) =>
								Effect.map(
									sessionViews.list(ref, {
										after: seq,
										take: SSE_CATCHUP_PAGE_SIZE,
										order: "asc",
									}),
									(page) =>
										[
											page.entries,
											until === "empty"
												? Option.map(
														Option.fromUndefinedOr(page.entries.at(-1)),
														(last) => last.envelope.seq,
													)
												: Option.fromNullOr(page.cursor),
										] as const,
								),
							),
						).pipe(Stream.tap((entry) => Effect.sync(() => (cursor = entry.envelope.seq))))
					const deltaTypes = query["event_deltas[]"] ?? []
					let caughtUp = false
					const previewOrder = sessionPreviewOrder(id, deltaTypes)
					const previewSeed =
						deltaTypes.length > 0 && cursor > 0 && cursor === from
							? Stream.fromEffect(
									sessionViews.list(ref, {
										after: from + 1,
										take: 1,
										order: "desc",
									}),
								).pipe(
									Stream.catchCause(() => Stream.empty),
									Stream.flatMap(({ entries: [entry] }) =>
										entry === undefined
											? Stream.empty
											: Stream.succeed({ type: "seed", entry } as const),
									),
								)
							: Stream.empty
					const pinned = head.state
					const pinnedPreviews =
						pinned === null
							? Stream.empty
							: Stream.unwrap(
									resolvePinnedAgent(pinned.agent_id, pinned.agent_version).pipe(
										Effect.map(({ harness }) =>
											isAgentHarness(harness)
												? keepSessionPreviews(() => watchPreviews(id, harness))
												: Stream.empty,
										),
									),
								)
					const preview = yield* SubscriptionRef.make(pinned?.runtime)
					const previews = SubscriptionRef.changes(preview).pipe(
						Stream.changesWith((from, to) => from?.generation === to?.generation),
						Stream.switchMap((runtime) => {
							const source =
								runtime === undefined
									? pinnedPreviews
									: keepSessionPreviews(() =>
											watchPreviews(conversationName(id, runtime.generation), runtime.harness),
										)
							return source.pipe(Stream.catchCause(() => Stream.empty))
						}),
						Stream.filter(() => caughtUp),
						Stream.map((packet) => ({ type: "preview", packet }) as const),
					)
					const catchUp = cursor < head.cursor ? pagesAfterCursor("empty") : Stream.empty
					const live =
						connectSessionView === undefined
							? Stream.suspend(() => sessionViews.events(ref, { after: cursor }))
							: Stream.suspend(() => {
									cursor = Math.max(cursor, from)
									return objectSocketChanges(connectSessionView, id).pipe(
										Stream.buffer({ capacity: 1, strategy: "sliding" }),
										Stream.takeWhile((latest) => !(latest.archived && latest.seq <= cursor)),
										Stream.flatMap((latest) =>
											latest.seq > cursor ? pagesAfterCursor("last page") : Stream.empty,
										),
									)
								})
					const publishedEvent = yield* publishedEvents(SSE_CATCHUP_PAGE_SIZE, true)
					const frames = Stream.concat(
						catchUp.pipe(
							Stream.onEnd(
								Effect.sync(() => {
									caughtUp = true
								}),
							),
						),
						live,
					).pipe(
						Stream.takeUntil((entry) => entry.event._tag === "session.archived"),
						Stream.filter((entry) => entry.envelope.seq > from),
						Stream.tap(({ event, envelope }) =>
							deltaTypes.length > 0 &&
							envelope.seq > head.cursor &&
							event._tag === "session.status_running"
								? SubscriptionRef.set(preview, event.runtime)
								: Effect.void,
						),
						Stream.mapEffect((entry) =>
							Effect.map(
								publishedEvent(entry),
								(payload) => ({ type: "committed", entry, payload }) as const,
							),
						),
						Stream.interruptWhen(Effect.sleep(sseMaxConnectionDuration)),
					)
					const ordered = (
						deltaTypes.length === 0
							? frames
							: Stream.merge(frames, Stream.merge(previews, previewSeed), { haltStrategy: "left" })
					).pipe(
						Stream.map((frame) => {
							const ready =
								frame.type === "preview"
									? previewOrder.preview(frame.packet)
									: deltaTypes.length > 0
										? previewOrder.advance(frame.entry.envelope.seq, frame.entry.state)
										: []
							const deltas = ready.map((event) =>
								Sse.encoder.write({
									_tag: "Event",
									id: undefined,
									event: event.type,
									data: JSON.stringify(event),
								}),
							)
							if (frame.type !== "committed") {
								return deltas
							}
							const { payload } = frame
							return [
								Sse.encoder.write({
									_tag: "Event",
									id: String(payload.seq),
									event: payload.type,
									data: encodeSessionEventJson(payload),
								}),
								...deltas,
							]
						}),
						Stream.flattenIterable,
					)
					const keepalive = Stream.tick(sseKeepaliveInterval).pipe(
						Stream.drop(1),
						Stream.as(SSE_KEEPALIVE_FRAME),
					)
					return HttpServerResponse.stream(
						Stream.merge(ordered, keepalive, { haltStrategy: "left" }).pipe(Stream.encodeText),
						{
							status: 200,
							headers: {
								"content-type": "text/event-stream; charset=utf-8",
								"cache-control": "no-cache, no-store",
							},
						},
					)
				}).pipe(handled),
			)
	}),
)
