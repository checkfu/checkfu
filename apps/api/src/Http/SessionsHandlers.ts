import { outliveInterrupt } from "../CloudflareWaitUntil.ts"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { requestSchemaMessage } from "@checkfu/sdk/RequestFields"
import {
	isInheritedSessionEnd,
	sessionModelSpendLimitOf,
	SessionId,
	sessionEventId,
	modelEventId,
	submittedSessionEventId,
	sessionRunId,
	turnOfSessionRunId,
	toolUseEventId,
	toolUseIdFromEvent,
	Harness,
	MAX_CUSTOM_TOOL_RESULT_LENGTH,
	MAX_MESSAGE_TEXT_LENGTH,
	ResourceId,
	decodeToolUseIds,
	decodeSessionOverrides,
	encodeSessionOverrides,
	SessionResources,
	UserMessageBlocks,
	UserMessageContent,
	initialMessagesBytes,
	ToolResultContent,
	decodeMachineCredentials,
	toolConfirmationId,
} from "@checkfu/domain/Session"
import type {
	MessageImage,
	MessageImages,
	RepositoryToken,
	SessionResourceId,
	SessionViewSnapshot,
} from "@checkfu/domain/Session"
import { encodeResourceMetadata, resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import { applyMetadataPatch } from "./ResourceMetadata.ts"
import { DEFAULT_AGENT_HARNESS, isAgentHarness, normalizeAgentModel } from "@checkfu/sdk/AgentInput"
import { configuredApiCustomProviders } from "../Pi/PiCatalog.ts"
import {
	outputGrade,
	ASK_USER_TOOL,
	AskUserInput,
	MAX_ACTION_INPUT_JSON_LENGTH,
	MachineTime,
	askUserAnswerFault,
	conversationName,
} from "@checkfu/pi/session-protocol"
import type { ContextChange } from "@checkfu/pi/session-protocol"
import { isJsonObject } from "@checkfu/pi/openapi"
import { relativeFileMountPath } from "@checkfu/sdk/PathSegment"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import {
	AgentEffort,
	BudgetStop,
	OutputGrade,
	DEFAULT_WORKSPACE_ID,
	MachineUseReason,
	MAX_AGENT_SYSTEM_LENGTH,
	MAX_SESSION_ARTIFACTS,
	MAX_SESSION_FILES,
	MAX_SESSION_MEMORY_STORES,
	MAX_SESSION_REPOSITORIES,
	MAX_SESSION_SKILLS,
	ModelUsage,
	SessionRemovedResources,
	TextBlock as TextBlockSchema,
	ToolRejection,
	WorkspaceId,
	TurnContext,
	TurnCost,
} from "@checkfu/sdk/Schemas"
import { messageRepeatProblem, upcomingOccurrences } from "@checkfu/domain/Automation"
import type {
	SessionAgentOverrides,
	ContentBlock,
	MessageRepeat,
	SessionEventType,
	TextBlock,
	StopReason,
} from "@checkfu/sdk/Schemas"
import { AgentId } from "@checkfu/domain/Agent"
import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { agentInSession } from "../Workspaces/WorkspaceModels.ts"
import type { AgentVersionSnapshot } from "@checkfu/domain/Agent"
import { EnvironmentId } from "@checkfu/domain/Environment"
import { environmentMetadata, materializeEnvironmentConfig } from "@checkfu/sdk/EnvironmentDefaults"
import { mintSessionToken } from "../Session/SessionToken.ts"
import { TokenSigning } from "../Session/TokenSigning.ts"
import type { MessageRefusal, CustomToolResultSource } from "../Session/SessionDoDef.ts"
import type { SessionTokenScope } from "../Session/SessionToken.ts"
import {
	MAX_EVAL_SET_BYTES,
	MAX_OUTPUT_HISTORY_PAGE_SIZE,
	MAX_SESSION_INITIAL_MESSAGES_BYTES,
	DEFAULT_MODEL_USAGE_PAGE_SIZE,
	MAX_MESSAGE_SCHEDULE_AHEAD_MS,
	MAX_SCHEDULED_USER_MESSAGES,
} from "@checkfu/sdk/Limits"
import { FileStore } from "../Files/FileStore.ts"
import { makeStoreFile } from "../Files/StoreFile.ts"
import {
	fitImages,
	ResizeMessageImage,
	requireImageInput as requireHarnessImageInput,
	splitImages,
	storeImages,
} from "./MessageImages.ts"
import { queuedImagesTooLarge } from "../Session/ImageInputs.ts"
import type { ImageInputSource } from "../Session/ImageInputs.ts"
import { SessionWorkspaces } from "../Workspace/SessionWorkspaces.ts"
import * as Arr from "effect/Array"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Result from "effect/Result"
import * as Cache from "effect/Cache"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Base64Url from "effect/encoding/Base64Url"
import * as Sse from "effect/encoding/Sse"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Equal from "effect/Equal"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import * as Struct from "effect/Struct"
import * as SubscriptionRef from "effect/SubscriptionRef"
import type { FileId } from "@checkfu/domain/File"
import { decodeSavedOutputs, decodeSkippedOutputs } from "@checkfu/domain/Outputs"
import { modelUsageResource, sessionUsageResource } from "./ModelUsageResources.ts"
import { readTurnTrace } from "../Session/TurnTrace.ts"
import { LISTED, LIST_PAGE_MAX, listingSearchKey } from "@checkfu/domain/Listing"
import { parseSessionPage, readSessionPage } from "./SessionPagination.ts"
import { NO_MCP_SERVER_CREDENTIALS, decodeMcpServerCredentials } from "@checkfu/domain/Mcp"
import { MAX_WORKSPACE_WRITE_BYTES, UpdateEvalSetBody } from "@checkfu/sdk/Api"
import type {
	CreateEvalRunBody,
	CreateSessionBody,
	EvalCaseResult,
	EvalRunResource,
	EvalSetResource,
	EvalSetSummary,
} from "@checkfu/sdk/Api"
import {
	caseResult,
	caseSpend,
	compareResults,
	gradeRun,
	settled as settledRun,
	summarize,
} from "../Evals/EvalGrading.ts"
import { EvalSettlement } from "../Evals/EvalSettlement.ts"
import type { SettledCase } from "../Evals/EvalSettlement.ts"
import { makeEvalJudges, requireEvalJudges } from "../Evals/EvalJudges.ts"
import { makeGradingClaim, withGrading } from "../Evals/GradingClaim.ts"
import { recordedTurn } from "../Session/TurnReplay.ts"
import {
	MAX_SUGGESTION_ISSUES,
	MAX_TEST_RUNS_READ,
	rankSuggestions,
	suggestInstructionChanges,
} from "../Evals/InstructionSuggestions.ts"
import {
	SUGGESTED_RUBRIC,
	SUGGESTION_RUNS_READ,
	SUGGESTION_WINDOW_MS,
	suggestEvalCases,
	turnExchange,
} from "../Evals/EvalSuggestions.ts"
import { makeBudgetedJudgment } from "../Judgment/BudgetedJudgment.ts"
import { SystemOneJudgmentLive } from "../Judgment/SystemOne.ts"
import {
	decodeEvalCaseLaunches,
	decodeEvalCaseResults,
	decodeEvalSetBody,
	encodeEvalCaseLaunches,
	encodeEvalCaseResults,
	encodeEvalSetBody,
} from "../Evals/EvalStorage.ts"
import type { EvalCaseLaunch, EvalSetBody } from "../Evals/EvalStorage.ts"
import { sha256Hex } from "../Sha256Hex.ts"
import type { WorkspaceEdit } from "../Workspace/WorkspaceEdit.ts"
import { UNCOMMITTED } from "../Workspace/WorkspaceShapes.ts"
import type { MachineStatus, ProcessCall } from "../Workspace/WorkspaceShapes.ts"
import { UsageStore, workspaceBudgetAdmission } from "../Usage/UsageStore.ts"
import { LineageBlobs, RepoClient } from "../Repo/RepoClient.ts"
import {
	listWorkspaceCommits,
	listWorkspaceFiles,
	downloadWorkspaceFile,
	readWorkspaceFile,
	requireSavedFile,
	searchWorkspace,
} from "./SessionWorkspaceFiles.ts"
import { diffOfCommits } from "../Repo/CommitDiff.ts"
import { checkOutputSchema } from "./AgentToolInputs.ts"
import { fileResource } from "./FileResources.ts"
import { isObjectUpdating } from "../Placement.ts"
import { makeSessionInputs, repositoryName, withAgentMounts } from "../Session/SessionInputs.ts"
import {
	CheckfuApi,
	CursorFromString,
	DEFAULT_PROCESS_SECONDS,
	SendSessionEventReceipt,
	SessionEvent,
	SessionEventTypes,
	SessionResource as SessionResourceSchema,
	SessionRunResource,
	apiError,
	statusOf,
} from "./Api.ts"
import type {
	Admission,
	ClientEventId,
	CreateSessionResource,
	SendSessionEventsBody,
	SessionResourceItem,
	WhileRunning,
} from "./Api.ts"
import {
	reusedKey,
	currentRequestId,
	errorResponse,
	handled,
	idempotentCommandId,
	idempotentId,
	present,
	randomId,
	reject,
	RetryHint,
	rejectArchived,
	rejectConcurrencyLimited,
	rejectEnded,
	rejectQueueFull,
	rejectWorkspacePaused,
	settled,
	canonicalJsonDigest,
	sha256Json,
	toApiError,
	rejectWorkspaceErasing,
} from "./HttpHelpers.ts"
import { publicOrigin } from "./PublicOrigin.ts"
import {
	createIdentity,
	keyedWorkspaceCreationId,
	workspaceCreationScope,
} from "./ResourceCreation.ts"
import { LIST_PAGE_BYTES, hydratePage, listPage, makeLister } from "./Listing.ts"
import { SessionBrowserSource } from "./SessionBrowserSource.ts"
import {
	movesPreview,
	sessionPreviewOrder,
	SessionPreviewSource,
	keepSessionPreviews,
} from "./SessionPreviewSource.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"
import {
	asTokenActor,
	authorizeSessionTokenEvents,
	authorizeSessionTokenRun,
	SessionTokenGrant,
	sessionTokenSteering,
} from "./SessionTokenAuth.ts"
import {
	ActingMember,
	CallerSignIn,
	CallerKeyCheck,
	callerMay,
	requireMountScopes,
	requireScope,
} from "./ApiKeyAuth.ts"
import { OutputsSaveTimeout } from "../Files/OutputsSaverLive.ts"
import { SessionClient } from "../Session/SessionClient.ts"
import { makeMountSessionFile } from "../Session/SessionFileMount.ts"
import { SessionEventBus } from "../Session/SessionEventBus.ts"
import { SessionRunner } from "../Session/SessionRunner.ts"
import type { SummaryRefusal } from "../Session/SessionRunner.ts"
import { SUBAGENT_PARENT_KEY } from "../Session/SubagentIds.ts"
import { archiveWithSubagents, deleteWithSubagents } from "../Session/SubagentArchive.ts"
import { keyedSession } from "../Session/SessionKey.ts"
import { CustomToolFaults, JsonReplyGrader } from "./ToolSchemas.ts"
import { makeSessionConfiguration, withConfiguration } from "./SessionConfiguration.ts"
import type { SessionSettings } from "./SessionConfiguration.ts"
import { sessionCreateKey } from "../Session/SessionRuntimeStore.ts"
import {
	buildSessionViewSnapshot,
	decodeSessionExtendedContext,
	decodeSessionRuntimeJson,
} from "../Session/SessionSnapshotCodec.ts"
import { runHandedOff } from "../Session/SessionStore.ts"
import type { SessionEnds } from "../Session/SessionState.ts"
import type {
	RuntimeSelection,
	SessionEventRow,
	SessionRunRecord,
} from "../Session/SessionStore.ts"
import { sessionRunStatus } from "../Session/SessionRunStatus.ts"
import { openCounted } from "../Session/UnpinnedVersion.ts"
import { makeIssueHandlers, makeListRunIndex } from "./RunsHandlers.ts"
import { profileVersion } from "./AgentProfiles.ts"
import { TenantClient, readFiles } from "../Tenant/TenantClient.ts"
import type { TenantEvalStore } from "../Tenant/TenantEvalStore.ts"
import type { KeyedRun } from "../Tenant/TenantRunIndex.ts"
import type {
	EvalRunRow,
	EvalSetRow,
	EvalSetSummaryRow,
	TenantListingUpsertRow,
} from "../Tenant/TenantStore.ts"
import { IDEMPOTENCY_KEY_RETENTION_MS, MAX_USAGE_SESSIONS } from "../Tenant/TenantStore.ts"
import { announceSaved } from "../ResourceEvents.ts"
import {
	decodeHandoffTools,
	parseTenantEnvironmentConfig,
} from "../Tenant/TenantResourceHelpers.ts"

/**
 * The first program a command runs, or null when a quoted or computed word comes before it: a guess
 * there could name a part of an argument or of an environment value, which can be secret.
 */
const programOf = (command: string) =>
	/^\s*(?:[A-Za-z_]\w*=[^\s'"`\\$;|&()<>]*\s+)*([\w./+@-]{1,256})(?=[\s;|&]|$)/u.exec(
		command,
	)?.[1] ?? null

export const SSE_CATCHUP_PAGE_SIZE = 100
const DEFAULT_SSE_KEEPALIVE_INTERVAL: Duration.Input = "15 seconds"
const DEFAULT_SSE_MAX_CONNECTION_DURATION: Duration.Input = "4 minutes"

/** The request a model request event belongs to. */
const startIdOf = (row: SessionEventRow) => {
	const id = parseJsonObj(row.payloadJson).model_request_start_id
	return typeof id === "string" && id !== "" ? id : undefined
}

export const SseKeepaliveInterval = Context.Reference<Duration.Input>(
	"@checkfu/api/SseKeepaliveInterval",
	{ defaultValue: () => DEFAULT_SSE_KEEPALIVE_INTERVAL },
)

export const SseMaxConnectionDuration = Context.Reference<Duration.Input>(
	"@checkfu/api/SseMaxConnectionDuration",
	{ defaultValue: () => DEFAULT_SSE_MAX_CONNECTION_DURATION },
)

// Reserve enough room for the list envelope and its largest sequence cursor.

/** The most tool results a replay carries into its turn, as JSON. */
const MAX_REPLAY_CALLS_BYTES = 1024 * 1024
const historyDataBytes =
	LIST_PAGE_BYTES - (JSON.stringify(listPage([], Number.MAX_SAFE_INTEGER)).length - 2)

const decodeCursor = Schema.decodeEffect(CursorFromString)

const SSE_KEEPALIVE_FRAME = ": keepalive\n\n"
const reusedEventId = reject(409, "Event id was already used for a different event.")
const noProcess = (id: string) =>
	reject(404, `The session's machine has no background process ${id}.`, { resource_id: id })

const rejectNotWaiting = (sessionId: string, toolUseId: string, answered?: "approved" | "denied") =>
	reject(
		409,
		`Call ${toolUseEventId(sessionId, toolUseId)} ${answered === undefined ? "does not wait for an answer: it was answered, or its turn went on without one" : `was already ${answered}`}. A session's stop_reason.event_ids lists the calls that wait.`,
	)

/** What finds the same session when a request that opened it is sent again. */
type RepeatKey = "key" | "Idempotency-Key"

/** Answers a request that opened a session whose first turn its workspace does not start now. */
const rejectFirstTurn = (
	workspaceId: string,
	sessionId: string,
	refusal:
		| { readonly status: "workspace_paused" }
		| { readonly status: "concurrency_limited"; readonly limit: number },
	repeatWith: RepeatKey | undefined,
) => {
	const paused = refusal.status === "workspace_paused"
	const [reason, later] = paused
		? ["is paused and is not starting new work", "the workspace is resumed"]
		: [`already runs its limit of ${refusal.limit} sessions at once`, "a running session goes idle"]
	const next =
		repeatWith === undefined
			? "Do not repeat this request: that makes a second session."
			: `Or repeat this request with the same ${repeatWith}; without it, that makes a second session.`
	return Effect.flatMap(RetryHint, (hint) => {
		if (repeatWith === undefined) {
			hint.retry = false
		}
		return reject(
			paused ? 409 : 429,
			`Session ${sessionId} was created, but its first turn did not start: workspace ${workspaceId} ${reason}. When ${later}, send the message to POST /v1/sessions/${sessionId}/events. ${next}`,
			{ code: paused ? ERROR_CODES.workspacePaused : ERROR_CODES.workspaceConcurrencyLimited },
		)
	})
}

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
	| { readonly type: "user.interrupt"; readonly actor?: string }
	| {
			readonly type: "user.message"
			readonly content: UserMessageContent
			readonly images?: MessageImages
			readonly actor?: string
			readonly traceparent?: string
			readonly while_running?: WhileRunning
			readonly admission?: Admission
			/** Epoch milliseconds the message is held until. */
			readonly scheduled_for?: number
			readonly repeat?: MessageRepeat
	  }
	| { readonly type: "system.message"; readonly content: ReadonlyArray<TextBlock> }
	| {
			readonly type: "user.tool_confirmation"
			readonly actor?: string
			readonly tool_use_id: string
			readonly result: "allow" | "deny"
			readonly deny_message: string
			readonly edited_input?: Schema.JsonObject
	  }
	| {
			readonly type: "user.custom_tool_result"
			/** Not in `eventFields`: an event sent again after an upgrade keeps the fingerprint it had. */
			readonly actor?: string
			readonly custom_tool_use_id: string
			readonly content: ToolResultContent
			readonly is_error: boolean
			readonly source: CustomToolResultSource
	  }

const decodeAskUserInput = Schema.decodeUnknownOption(Schema.fromJsonString(AskUserInput))

const workspaceEditPath = (field: string, path: string) => {
	const segments = path.split("/").slice(1)
	return path.startsWith("/workspace/") &&
		segments.length >= 2 &&
		segments.every((segment) => segment !== "" && segment !== "." && segment !== "..")
		? Effect.succeed(path)
		: reject(400, `${field} must be an absolute path under /workspace, without . or .. segments.`)
}

const readToolUseId = (sessionId: string, eventId: string) =>
	Schema.decodeEffect(ResourceId)(toolUseIdFromEvent(sessionId, eventId)).pipe(
		Effect.catch(() => reject(400, "Invalid tool use ID.")),
	)

// An answer that names a person is taken only for a turn started for that person, or for no one. One sent
// with a session token always speaks for the token's person, so with none it cannot answer for a person.
const checkAnswerActors = Effect.fnUntraced(function* (
	sessions: SessionClient["Service"],
	sessionId: SessionId,
	events: SendSessionEventsBody["events"],
) {
	const grant = yield* SessionTokenGrant
	for (const [index, event] of events.entries()) {
		const asked =
			event.type === "user.tool_confirmation"
				? event.tool_use_id
				: event.type === "user.custom_tool_result"
					? event.custom_tool_use_id
					: event.type === "user.answer"
						? event.question_id
						: undefined
		const actor = grant === null ? ("actor" in event ? event.actor : undefined) : grant.actor
		const toolUseId =
			asked === undefined || (actor === undefined && grant === null)
				? Option.none()
				: Schema.decodeOption(ResourceId)(toolUseIdFromEvent(sessionId, asked))
		if (Option.isNone(toolUseId)) {
			continue
		}
		const stub = sessions.forSession(sessionId)
		const pending = yield* stub.getToolConfirmation(toolConfirmationId(sessionId, toolUseId.value))
		const owner = pending === null ? null : yield* stub.getTurnActor(pending.turn)
		if (owner !== null && owner !== actor) {
			return yield* reject(
				403,
				`events[${index}] answers for ${actor ?? "no one"}, but the turn waiting for it was started for another person.${grant === null ? "" : " Mint a token with actor set to that person."}`,
			)
		}
	}
})

const decodeStoredObject = Schema.decodeSync(Schema.fromJsonString(Schema.JsonObject))

/** The input a person changed a waiting call to, or `undefined` when it is the one the agent sent. */
const checkEditedInput = Effect.fnUntraced(function* (
	stub: ReturnType<SessionClient["Service"]["forSession"]>,
	grade: (typeof JsonReplyGrader)["Service"],
	sessionId: SessionId,
	toolUseId: string,
	edited: Schema.JsonObject,
	index: number,
) {
	const asked = yield* stub.getToolConfirmation(toolConfirmationId(sessionId, toolUseId))
	if (asked === null || asked.kind !== "confirmation") {
		return yield* rejectNotWaiting(sessionId, toolUseId)
	}
	if (asked.input_schema_json === undefined) {
		return yield* reject(
			400,
			`events[${index}] has an edited_input, but the input of ${asked.tool_name} cannot be changed. Only a tool of an MCP server or OpenAPI toolset with a usable input schema takes one. Allow the call as it is, or deny it with a deny_message.`,
		)
	}
	if (JSON.stringify(edited).length > MAX_ACTION_INPUT_JSON_LENGTH) {
		return yield* reject(
			400,
			`events[${index}].edited_input is more than ${MAX_ACTION_INPUT_JSON_LENGTH} characters of JSON.`,
		)
	}
	// The grader takes JSON out of a fenced block when a reply has one. An input is JSON whole, so its backticks are escaped.
	const checked = yield* grade(
		JSON.stringify(edited).replaceAll("`", String.raw`\u0060`),
		decodeStoredObject(asked.input_schema_json),
	).pipe(
		Effect.catchTag("JsonReplyUngradable", () =>
			reject(503, `events[${index}].edited_input could not be checked. Try again.`),
		),
	)
	if (checked.status === "invalid") {
		return yield* reject(
			400,
			`events[${index}].edited_input does not fit the input schema of ${asked.tool_name}: ${checked.errors.join("; ")}`,
		)
	}
	return Equal.equals(edited, decodeStoredObject(asked.input_json)) ? undefined : edited
})

const eventFields = (item: PreparedEvent) => {
	switch (item.type) {
		case "user.interrupt":
			return item.actor === undefined ? {} : { actor: item.actor }
		case "user.message":
			return {
				content: item.content,
				...(item.images === undefined ? {} : { images: item.images }),
				...(item.actor === undefined ? {} : { actor: item.actor }),
				...(item.traceparent === undefined ? {} : { traceparent: item.traceparent }),
				...(item.while_running === undefined ? {} : { while_running: item.while_running }),
				...(item.scheduled_for === undefined ? {} : { scheduled_for: item.scheduled_for }),
				...(item.repeat === undefined ? {} : { repeat: item.repeat }),
			}
		case "system.message":
			return { content: item.content }
		case "user.tool_confirmation":
			return {
				...(item.actor === undefined ? {} : { actor: item.actor }),
				tool_use_id: item.tool_use_id,
				result: item.result,
				deny_message: item.deny_message,
				...(item.edited_input === undefined ? {} : { edited_input: item.edited_input }),
			}
		case "user.custom_tool_result":
			return {
				custom_tool_use_id: item.custom_tool_use_id,
				content: item.content,
				is_error: item.is_error,
			}
	}
}

const invalidSchedule = (index: number) =>
	reject(
		400,
		`Expected a time in the future, at most 30 days ahead\n  at events[${index}].scheduled_for`,
	)

const scheduledTime = Effect.fnUntraced(function* (at: string, index: number, now: number) {
	// Check the wall clock before applying the offset. Parsing can roll February 29 or 24:00 into tomorrow.
	const local = DateTime.make(at.replace(/[+-]\d{2}:\d{2}$/u, "Z"))
	if (Option.isNone(local) || DateTime.formatIsoDateUtc(local.value) !== at.slice(0, 10)) {
		return yield* invalidSchedule(index)
	}
	const parsed = DateTime.make(at)
	const ms = Option.isSome(parsed) ? DateTime.toEpochMillis(parsed.value) : null
	if (ms === null || ms > now + MAX_MESSAGE_SCHEDULE_AHEAD_MS) {
		return yield* invalidSchedule(index)
	}
	return ms
})

const checkRepeat = (
	{ repeat, scheduled_for }: { readonly repeat: MessageRepeat; readonly scheduled_for?: string },
	index: number,
) => {
	if (scheduled_for !== undefined) {
		return reject(400, `events[${index}] sets both scheduled_for and repeat; send one of them.`)
	}
	const problem = messageRepeatProblem(repeat.expression, repeat.timezone)
	return problem === null
		? Effect.succeed(repeat)
		: reject(400, `events[${index}].repeat: ${problem}`)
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
	goneFiles: ReadonlySet<string>,
): ReadonlyArray<SessionResourceItem> =>
	resources.map((resource) => {
		const added = resources_added_at?.[resource.id] ?? created_at
		const times = { created_at: added, updated_at: added }
		switch (resource.type) {
			case "github_repository":
				return { ...Struct.omit(resource, ["requires_token", "token_not_copied"]), ...times }
			case "artifact":
				return { ...Struct.omit(resource, ["older_copies", "saved_in_turn"]), ...times }
			case "file":
				return {
					...resource,
					file_status: goneFiles.has(resource.file_id)
						? ("deleted" as const)
						: ("available" as const),
					...times,
				}
			default:
				return { ...resource, ...times }
		}
	})

const earlierThanBefore = (index: number) =>
	`messages[${index}].at is earlier than the message before it.`

const isAgentEffort = Schema.is(AgentEffort)

const pinnedAgent = ({
	agent_id,
	type,
	version,
	name,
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
	model: {
		id: model.id,
		...(model.provider_credential_id === ""
			? {}
			: { provider_credential_id: model.provider_credential_id }),
		...(isAgentEffort(model.effort) ? { effort: model.effort } : {}),
	},
	system,
	description,
	mcp_servers,
	tools,
})

const sessionOverridesOf = (overrides: SessionAgentOverrides | undefined) =>
	overrides === undefined ? {} : { overrides }

const decodeJsonObject = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))
const parseJsonObj = (raw: string): Schema.JsonObject =>
	Option.getOrElse(decodeJsonObject(raw), (): Schema.JsonObject => ({}))

const decodeTextBlocks = Schema.decodeUnknownOption(Schema.Array(TextBlockSchema))
const isToolRejection = Schema.is(ToolRejection)
const decodeModelUsage = Schema.decodeUnknownOption(ModelUsage)
const isMessageImage = (value: unknown): value is MessageImage =>
	typeof value === "object" &&
	value !== null &&
	"file_id" in value &&
	typeof value.file_id === "string" &&
	"media_type" in value &&
	(value.media_type === "image/png" ||
		value.media_type === "image/jpeg" ||
		value.media_type === "image/gif" ||
		value.media_type === "image/webp")

const extractTextBlocks = (value: unknown): ReadonlyArray<TextBlock> =>
	Option.getOrElse(decodeTextBlocks(value), (): ReadonlyArray<TextBlock> => [])

const extractMessageImages = (value: unknown): MessageImages | undefined => {
	if (!Array.isArray(value)) {
		return undefined
	}
	const filtered = value.filter(isMessageImage)
	return filtered.length === 0 ? undefined : filtered
}

/** Why a turn that ended did so. A person's interrupt is end_turn on the wire, and says so beside it. */
const idleStop = (event: {
	readonly stop_reason?: unknown
	readonly interrupted_by_user?: unknown
}): { readonly stop_reason: StopReason; readonly interrupted?: true } =>
	event.interrupted_by_user === true
		? { stop_reason: { type: "end_turn" }, interrupted: true }
		: { stop_reason: { type: normalizeIdleStopType(extractStopReasonType(event.stop_reason)) } }

const decodeBudgetStop = Schema.decodeUnknownOption(BudgetStop)

const budgetStopField = (value: unknown): { readonly budget_stop?: BudgetStop } =>
	Option.match(decodeBudgetStop(value), {
		onNone: () => ({}),
		onSome: (budget_stop) => ({ budget_stop }),
	})

const decodeOutputGrade = Schema.decodeUnknownOption(OutputGrade)

const outputGradeField = (value: unknown): { readonly output_grade?: OutputGrade } =>
	Option.match(decodeOutputGrade(value), {
		onNone: () => ({}),
		onSome: (output_grade) => ({ output_grade }),
	})

const extractModelUsage = (value: unknown): ModelUsage =>
	Option.getOrElse(decodeModelUsage(value), (): ModelUsage => ({
		input_tokens: 0,
		output_tokens: 0,
	}))

const extractStopReasonType = (value: unknown): string =>
	typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
		? value.type
		: "end_turn"

const sendReceiptCodec = Schema.toCodecJson(SendSessionEventReceipt)
/** The receipts as `data` holds them on the wire, for an error, whose schema does not know them. */
const encodeAcceptedReceipts = Schema.encodeSync(Schema.Array(sendReceiptCodec))
const sendReceiptJson = Schema.fromJsonString(sendReceiptCodec)
const encodeSendReceipt = Schema.encodeSync(sendReceiptJson)
const decodeSendReceiptOption = Schema.decodeUnknownOption(sendReceiptJson)

const decodeSendReceipt = (raw: string): SendSessionEventReceipt | null => {
	if (raw === "{}" || raw === "") {
		return null
	}
	return Option.getOrNull(decodeSendReceiptOption(raw))
}

const sessionCreateReceiptJson = Schema.fromJsonString(Schema.toCodecJson(SessionResourceSchema))
const encodeSessionCreateReceipt = Schema.encodeSync(sessionCreateReceiptJson)
const decodeSessionCreateReceiptOption = Schema.decodeUnknownOption(sessionCreateReceiptJson)

const decodeSessionCreateReceipt = (raw: string) => {
	if (raw === "{}" || raw === "") {
		return null
	}
	return Option.getOrNull(decodeSessionCreateReceiptOption(raw))
}

const encodeRunAnswer = Schema.encodeSync(
	Schema.fromJsonString(Schema.toCodecJson(SessionRunResource)),
)

/** The answer an Idempotency-Key kept, as it was first sent. */
const keptRunAnswer = (answer: NonNullable<KeyedRun["answer"]>) =>
	answer === "too_large"
		? reject(
				409,
				"The first run with this Idempotency-Key finished, and its answer was too large to keep. The run was not started again.",
			)
		: Effect.succeed(HttpServerResponse.text(answer.json, { contentType: "application/json" }))

// A run without a session is stopped by its request. The session does it itself this long after, if the request died.
const RUN_END_MARGIN_MS = 60_000
const RUN_STOP_WAIT = "10 seconds"

/** Says why a run was stopped when it was its timeout_ms: the interrupt that stopped it reads as end_turn. */
const withTimeoutError = (run: SessionRunResource, timeoutMs: number): SessionRunResource =>
	run.status === "stopped" &&
	(run.stop_reason === null || run.stop_reason.type === "end_turn") &&
	run.started_at !== null &&
	run.completed_at !== null &&
	DateTime.toEpochMillis(run.completed_at) - DateTime.toEpochMillis(run.started_at) >= timeoutMs
		? {
				...run,
				error: {
					type: "timeout",
					message: `The run was still going after ${timeoutMs} ms, its timeout_ms, and was stopped.`,
				},
			}
		: run

const normalizeIdleStopType = (
	value: unknown,
):
	| "end_turn"
	| "interrupted"
	| "retries_exhausted"
	| "budget_reached"
	| "budget_unavailable"
	| "refusal"
	| "tool_limit" => {
	switch (value) {
		case "interrupted":
		case "retries_exhausted":
		case "budget_reached":
		case "budget_unavailable":
		case "refusal":
		case "tool_limit":
			return value
		default:
			return "end_turn"
	}
}

const makeListingRow = (
	kind: string,
	id: string,
	workspace_id: string,
	created_at: number,
	status: number,
	extra?: Partial<TenantListingUpsertRow>,
): TenantListingUpsertRow => ({
	kind,
	id,
	workspace_id,
	created_at,
	agent_id: extra?.agent_id ?? null,
	status,
	resource_created_at: extra?.resource_created_at ?? null,
	resource_name_search: extra?.resource_name_search ?? null,
	resource_name_version: extra?.resource_name_version ?? null,
	session_agent_version: extra?.session_agent_version ?? null,
	session_title_search: extra?.session_title_search ?? null,
	file_name_search: extra?.file_name_search ?? null,
	file_session_id: extra?.file_session_id ?? null,
	deployment_id: extra?.deployment_id ?? null,
	run_trigger: extra?.run_trigger ?? null,
	run_has_error: extra?.run_has_error ?? null,
	run_status: extra?.run_status ?? null,
	session_status: extra?.session_status ?? null,
	session_status_seq: extra?.session_status_seq ?? null,
	session_requires_action: extra?.session_requires_action ?? null,
})

const serializeSession = (
	{
		workspace_id: _workspaceId,
		agent_id: _agentId,
		agent_version: _agentVersion,
		preview: _preview,
		resources_added_at,
		metadata,
		overrides,
		workspace_model,
		refused_agent_update: _refusedAgentUpdate,
		...snapshot
	}: SessionViewSnapshot,
	agent: AgentVersionSnapshot,
	goneFiles: ReadonlySet<string>,
) => ({
	...snapshot,
	...sessionOverridesOf(decodeSessionOverrides(overrides)),
	...resourceMetadataFields(metadata),
	agent: pinnedAgent(agentInSession(agent, workspace_model)),
	resources: serializeResources(snapshot.resources, { ...snapshot, resources_added_at }, goneFiles),
})

const rejectSummarySpend = (sessionId: SessionId, by: SummaryRefusal) => {
	if (by.limit === "unknown") {
		return reject(503, "The session's budgets could not be read. Try again.")
	}
	const spent = by.reason === "limit_reached"
	const [name, advice] =
		by.limit === "workspace"
			? [
					`Budget "${by.budget.name}" (${by.budget.id})`,
					"A workspace admin can raise its hard_limit or pause it; or wait for its window to end.",
				]
			: by.limit === "session"
				? [
						`The model_spend_limit_micro_usd of session ${sessionId}`,
						`${spent ? "Raise" : "Remove"} the limit first.`,
					]
				: [
						`The budget of the automation run that session ${sessionId} belongs to`,
						"It holds until that run ends.",
					]
	return reject(
		429,
		`${name} ${spent ? "is spent" : "covers a model request of unknown price"}, so the summary was not written. ${advice}`,
	)
}

const noWaitingMessage = (sessionId: string, inputId: string) =>
	`No message ${inputId} waits in session ${sessionId}. It joined a turn, was cancelled or was dropped after an hour in the queue, or was never sent to this session.`

const NO_MACHINE: MachineStatus = { services: [], machine: null, working: false }
const UNREAD_MACHINE: MachineStatus = {
	services: [],
	machine: { state: "unreadable" },
	working: true,
}

const queueFields = <const Reason extends string>(
	queue: { readonly reason: Reason; readonly position?: number } | null,
) => ({ queue_reason: queue?.reason ?? null, queue_position: queue?.position ?? null })

const RUNTIME_REFUSALS: Record<Exclude<RuntimeSelection, "selected" | "terminated">, string> = {
	running: "cannot change runtime while running.",
	requires_action: "cannot change runtime while a tool action is unanswered.",
}

const decodeResources = Schema.decodeUnknownEffect(SessionResources)

const MOUNT_LIMITS = [
	["github_repository", MAX_SESSION_REPOSITORIES, "repositories"],
	["memory_store", MAX_SESSION_MEMORY_STORES, "memory stores"],
	["artifact", MAX_SESSION_ARTIFACTS, "artifacts"],
	["skill", MAX_SESSION_SKILLS, "skills"],
	["file", MAX_SESSION_FILES, "files"],
] as const

// Counted from the request, so a Session over a limit is refused before any mount is looked up.
const mountLimitExceeded = (
	resources: ReadonlyArray<{ readonly type: string }>,
): string | undefined => {
	for (const [type, limit, noun] of MOUNT_LIMITS) {
		if (resources.filter((resource) => resource.type === type).length > limit) {
			return `A Session mounts at most ${limit} ${noun}.`
		}
	}
	return undefined
}

export type DomainSessionEvent = {
	readonly _tag: SessionEventType
	readonly content?: unknown
	readonly images?: unknown
	readonly processed_at?: unknown
	readonly preview_origin?: unknown
	readonly truncated?: unknown
	readonly event_ids?: unknown
	readonly usage?: unknown
	readonly stop_reason?: unknown
	readonly turn?: unknown
	readonly interrupted_by_user?: unknown
	readonly budget_stop?: unknown
	readonly output_grade?: unknown
	readonly model_request_start_id?: unknown
	readonly model_usage?: unknown
	readonly is_error?: unknown
	readonly tool_use_id?: unknown
	readonly custom_tool_use_id?: unknown
	readonly subagent_id?: unknown
	readonly rejected?: unknown
	readonly unconfirmed?: unknown
	readonly machine?: unknown
	readonly reason?: unknown
	readonly position?: unknown
	readonly subagent_session_id?: unknown
	readonly subagent_turn?: unknown
	readonly subagent_stop_reason?: unknown
	readonly subagent_usage?: unknown
	readonly from?: unknown
	readonly to?: unknown
	readonly error_type?: unknown
	readonly from_version?: unknown
	readonly to_version?: unknown
	readonly removed_resources?: unknown
	readonly mcp_server_name?: unknown
	readonly cancelled_event_id?: unknown
	readonly steered_event_id?: unknown
	readonly requeued_event_id?: unknown
	readonly name?: unknown
	readonly tool_kind?: unknown
	readonly input?: unknown
	readonly evaluated_permission?: unknown
	readonly approval_summary?: unknown
	readonly expires_at?: unknown
	readonly display?: unknown
	readonly result?: unknown
	readonly deny_message?: unknown
	readonly edited_input?: unknown
	readonly original_input?: unknown
	readonly error?: unknown
}

const decodeMachineTime = Schema.decodeUnknownOption(MachineTime)
const decodeRemovedResources = Schema.decodeUnknownOption(SessionRemovedResources)
const isMachineUseReason = Schema.is(MachineUseReason)
const machineTime = (stored: unknown) =>
	Option.match(decodeMachineTime(stored), {
		onNone: () => ({}),
		onSome: ({ started_at, ...times }) => ({
			machine: { started_at: DateTime.makeUnsafe(started_at), ...times },
		}),
	})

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

/**
 * What a stored event this server can no longer read is served as, in its place: a non-fatal error
 * that keeps its id and seq, so one row of an older shape does not make the session unreadable.
 */
const UNREADABLE_EVENT = "unreadable_event"

const unreadableEvent = (
	base: Pick<SessionEvent, "id" | "seq" | "created_at" | "processed_at">,
	type: string,
): SessionEvent => ({
	...base,
	type: "session.error",
	error: {
		type: UNREADABLE_EVENT,
		message: `This ${type} event was recorded in a shape this server no longer reads, so it is left out.`,
		retry_status: { type: "retrying" },
	},
})

/** Logs an event served in place of a stored row this server can no longer read. */
const noteUnreadable = (sessionId: string, event: SessionEvent) =>
	event.type === "session.error" && event.error.type === UNREADABLE_EVENT
		? Effect.logWarning("A stored session event could not be read").pipe(
				Effect.annotateLogs({
					session_id: sessionId,
					seq: event.seq,
					message: event.error.message,
				}),
			)
		: Effect.void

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
	const previewRaw =
		(type === "agent.message" || type === "agent.thinking") &&
		typeof event.preview_origin === "object" &&
		event.preview_origin !== null &&
		"turn" in event.preview_origin &&
		typeof event.preview_origin.turn === "number" &&
		"started_at" in event.preview_origin &&
		typeof event.preview_origin.started_at === "number"
			? { turn: event.preview_origin.turn, started_at: event.preview_origin.started_at }
			: undefined
	const eventId =
		previewRaw !== undefined && (type === "agent.message" || type === "agent.thinking")
			? modelEventId(id, previewRaw.turn, previewRaw.started_at, type)
			: input && (commandId.startsWith("evt:") || commandId.startsWith("evt_"))
				? submittedSessionEventId(id, commandId)
				: sessionEventId(id, seq)
	const processedAt =
		type === "user.message" || type === "user.interrupt" ? (completedAt ?? null) : at
	const base = { id: eventId, seq, created_at: at, processed_at: processedAt }

	switch (type) {
		case "system.message":
			return {
				...base,
				type,
				content: extractTextBlocks(event.content),
				processed_at:
					DateTime.isDateTime(event.processed_at) && DateTime.isUtc(event.processed_at)
						? event.processed_at
						: at,
			}
		case "user.message":
			return {
				...base,
				type,
				content: messageBlocks(
					extractTextBlocks(event.content),
					extractMessageImages(event.images),
				),
			}
		case "user.interrupt":
		case "agent.thinking":
			return { ...base, type }
		case "user.message_cancelled":
			return {
				...base,
				type,
				cancelled_event_id:
					typeof event.cancelled_event_id === "string" ? event.cancelled_event_id : "",
			}
		case "user.message_steered":
			return {
				...base,
				type,
				steered_event_id: typeof event.steered_event_id === "string" ? event.steered_event_id : "",
				turn: typeof event.turn === "number" ? event.turn : 1,
			}
		case "user.message_requeued":
			return {
				...base,
				type,
				requeued_event_id:
					typeof event.requeued_event_id === "string" ? event.requeued_event_id : "",
				turn: typeof event.turn === "number" ? event.turn : 1,
			}
		case "agent.message":
			return {
				...base,
				type,
				content: extractTextBlocks(event.content),
				...(event.truncated === true ? { truncated: true as const } : {}),
			}
		case "session.status_idle": {
			const rawEventIds = typeof event.event_ids === "string" ? event.event_ids : ""
			const unanswered = decodeToolUseIds(rawEventIds).map((call) => toolUseEventId(id, call))
			const usage = extractModelUsage(event.usage)
			const stopReasonType = extractStopReasonType(event.stop_reason)
			const turn = typeof event.turn === "number" ? event.turn : 1
			return stopReasonType === "requires_action"
				? {
						...base,
						type,
						stop_reason: { type: "requires_action", event_ids: unanswered },
						turn,
						stop_details: null,
						usage,
					}
				: {
						...base,
						type,
						...idleStop(event),
						turn,
						stop_details: null,
						...budgetStopField(event.budget_stop),
						...outputGradeField(event.output_grade),
						...(unanswered.length === 0 ? {} : { cancelled_event_ids: unanswered }),
						usage,
					}
		}
		case "session.status_terminated": {
			const rawEventIds = typeof event.event_ids === "string" ? event.event_ids : ""
			const unanswered = decodeToolUseIds(rawEventIds).map((call) => toolUseEventId(id, call))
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
				model_request_start_id:
					typeof event.model_request_start_id === "string" ? event.model_request_start_id : "",
				model_usage: extractModelUsage(event.model_usage),
				is_error: event.is_error === true,
				...(startEventId === undefined ? {} : { start_event_id: startEventId }),
			}
		case "agent.mcp_tool_result": {
			const useId = toolUseEventId(
				id,
				typeof event.tool_use_id === "string" ? event.tool_use_id : "",
			)
			const textContent = extractTextBlocks(event.content)
			return {
				...base,
				type,
				tool_use_id: useId,
				mcp_tool_use_id: useId,
				content: textContent,
				is_error: event.is_error === true,
				...(event.truncated === true ? { truncated: true as const } : {}),
				...(isToolRejection(event.rejected) ? { rejected: event.rejected } : {}),
				...(event.unconfirmed === true ? { unconfirmed: true as const } : {}),
				...(typeof event.subagent_id === "string"
					? { subagent_id: toolUseEventId(id, event.subagent_id) }
					: {}),
			}
		}
		default: {
			const toolUseId =
				typeof fields.tool_use_id === "string" ? toolUseEventId(id, fields.tool_use_id) : undefined
			const normalizedId =
				toolUseId !== undefined &&
				(type === "agent.tool_use" ||
					type === "agent.mcp_tool_use" ||
					type === "agent.custom_tool_use")
					? toolUseId
					: base.id
			const subagentId =
				typeof fields.subagent_id === "string" ? toolUseEventId(id, fields.subagent_id) : undefined
			const customToolUseId =
				typeof fields.custom_tool_use_id === "string"
					? toolUseEventId(id, fields.custom_tool_use_id)
					: undefined
			// Older builds stored a custom tool call with an empty MCP server name, which names none.
			const { mcp_server_name, ...rest } = fields
			const payload = {
				...base,
				id: normalizedId,
				type,
				...rest,
				...(mcp_server_name === undefined || mcp_server_name === "" ? {} : { mcp_server_name }),
				...(toolUseId === undefined ? {} : { tool_use_id: toolUseId }),
				...(subagentId === undefined ? {} : { subagent_id: subagentId }),
				...(customToolUseId === undefined ? {} : { custom_tool_use_id: customToolUseId }),
			}
			return isSessionEvent(payload) ? payload : unreadableEvent(base, type)
		}
	}
}

const decodeTurnCost = Schema.decodeUnknownOption(TurnCost)
const decodeTurnContext = Schema.decodeUnknownOption(TurnContext)

const isSessionEventType = Schema.is(SessionEventTypes.value)

/** A stored event as the API answers it. */
export const serializeStoredEventRow = (
	sessionId: SessionId,
	row: SessionEventRow,
	completedAt?: DateTime.Utc | null,
	startEventId?: string,
): SessionEvent => {
	const unreadable = () => {
		const at = DateTime.makeUnsafe(row.createdAt)
		return unreadableEvent(
			{ id: row.eventId, seq: row.seq, created_at: at, processed_at: at },
			row.type,
		)
	}
	try {
		const event = storedEventOf(sessionId, row, completedAt, startEventId)
		return isSessionEvent(event) ? event : unreadable()
	} catch {
		return unreadable()
	}
}

/** The event with its thinking text, for a reader that asked for it. */
const withThinking = (event: SessionEvent, row: SessionEventRow): SessionEvent => {
	if (event.type !== "agent.thinking") {
		return event
	}
	const { thinking } = parseJsonObj(row.payloadJson)
	return typeof thinking === "string" && thinking !== ""
		? { ...event, content: [{ type: "text", text: thinking }] }
		: event
}

const storedEventOf = (
	sessionId: SessionId,
	row: SessionEventRow,
	completedAt?: DateTime.Utc | null,
	startEventId?: string,
): SessionEvent => {
	const parsed = parseJsonObj(row.payloadJson)
	const at = DateTime.makeUnsafe(row.createdAt)
	const base = {
		id: row.eventId,
		seq: row.seq,
		created_at: at,
		processed_at: at,
	}
	const type: SessionEventType = isSessionEventType(row.type) ? row.type : "session.error"
	if (
		parsed.spilled === true &&
		(type === "agent.tool_result" || type === "agent.mcp_tool_result")
	) {
		const rawUseId = typeof parsed.tool_use_id === "string" ? parsed.tool_use_id : ""
		const useId = rawUseId.startsWith("sevt_") ? rawUseId : toolUseEventId(sessionId, rawUseId)
		const previewText = typeof parsed.preview === "string" ? parsed.preview : ""
		const common = {
			...base,
			tool_use_id: useId,
			content: [{ type: "text" as const, text: previewText }],
			is_error: parsed.is_error === true,
			truncated: true as const,
			...(isToolRejection(parsed.rejected) ? { rejected: parsed.rejected } : {}),
			...(parsed.unconfirmed === true ? { unconfirmed: true as const } : {}),
			...machineTime(parsed.machine),
			...(typeof parsed.subagent_id === "string"
				? { subagent_id: toolUseEventId(sessionId, parsed.subagent_id) }
				: {}),
		}
		return type === "agent.mcp_tool_result"
			? { ...common, type, mcp_tool_use_id: useId }
			: { ...common, type }
	}
	switch (type) {
		case "system.message":
			return {
				...base,
				type,
				content: extractTextBlocks(parsed.content),
			}
		case "user.message":
			return {
				...base,
				type,
				content: messageBlocks(
					extractTextBlocks(parsed.content),
					extractMessageImages(parsed.images),
				),
				...(typeof parsed.actor === "string" ? { actor: parsed.actor } : {}),
				...(typeof parsed.traceparent === "string" ? { traceparent: parsed.traceparent } : {}),
				...(parsed.imported === true
					? { processed_at: at, imported: true as const }
					: { processed_at: completedAt ?? null }),
			}
		case "user.interrupt":
			return {
				...base,
				type,
				...(typeof parsed.actor === "string" ? { actor: parsed.actor } : {}),
				processed_at: completedAt ?? null,
			}
		case "user.message_cancelled":
			return {
				...base,
				type,
				cancelled_event_id:
					typeof parsed.cancelled_event_id === "string" ? parsed.cancelled_event_id : "",
			}
		case "user.message_steered":
			return {
				...base,
				type,
				steered_event_id:
					typeof parsed.steered_event_id === "string" ? parsed.steered_event_id : "",
				turn: typeof parsed.turn === "number" ? parsed.turn : Math.max(1, row.turn),
			}
		case "user.message_requeued":
			return {
				...base,
				type,
				requeued_event_id:
					typeof parsed.requeued_event_id === "string" ? parsed.requeued_event_id : "",
				turn: typeof parsed.turn === "number" ? parsed.turn : row.turn + 1,
			}
		case "user.tool_confirmation": {
			const rawToolUseId = typeof parsed.tool_use_id === "string" ? parsed.tool_use_id : ""
			const normalizedToolUseId = rawToolUseId.startsWith("sevt_")
				? rawToolUseId
				: toolUseEventId(sessionId, rawToolUseId)
			return {
				...base,
				type,
				tool_use_id: normalizedToolUseId,
				...(typeof parsed.actor === "string" ? { actor: parsed.actor } : {}),
				result: parsed.result === "deny" ? ("deny" as const) : ("allow" as const),
				...(typeof parsed.deny_message === "string" && parsed.deny_message !== ""
					? { deny_message: parsed.deny_message }
					: {}),
				...(isJsonObject(parsed.edited_input) ? { edited_input: parsed.edited_input } : {}),
				...(isJsonObject(parsed.original_input) ? { original_input: parsed.original_input } : {}),
			}
		}
		case "user.custom_tool_result": {
			const rawToolUseId =
				typeof parsed.custom_tool_use_id === "string" ? parsed.custom_tool_use_id : ""
			const normalizedToolUseId = rawToolUseId.startsWith("sevt_")
				? rawToolUseId
				: toolUseEventId(sessionId, rawToolUseId)
			const content = Option.getOrElse(
				Schema.decodeUnknownOption(ToolResultContent)(parsed.content),
				(): ToolResultContent => [],
			)
			return {
				...base,
				type,
				custom_tool_use_id: normalizedToolUseId,
				...(typeof parsed.actor === "string" ? { actor: parsed.actor } : {}),
				content,
				...(parsed.is_error === true ? { is_error: true as const } : {}),
			}
		}
		case "agent.thinking":
			return { ...base, type }
		case "agent.message":
			return {
				...base,
				type,
				content: extractTextBlocks(parsed.content),
				...(parsed.truncated === true ? { truncated: true as const } : {}),
				...(parsed.imported === true ? { imported: true as const } : {}),
			}
		case "session.status_running":
			return {
				...base,
				type,
				turn: typeof parsed.turn === "number" ? parsed.turn : Math.max(1, row.turn),
			}
		case "span.model_request_start":
			return {
				...base,
				type,
				model_request_start_id:
					typeof parsed.model_request_start_id === "string"
						? parsed.model_request_start_id
						: row.eventId,
			}
		case "span.model_request_end":
			return {
				...base,
				type,
				model_request_start_id:
					typeof parsed.model_request_start_id === "string" ? parsed.model_request_start_id : "",
				model_usage: extractModelUsage(parsed.model_usage),
				is_error: parsed.is_error === true,
				...(startEventId === undefined ? {} : { start_event_id: startEventId }),
			}
		case "session.status_idle": {
			const stopType = extractStopReasonType(parsed.stop_reason)
			const usage = extractModelUsage(parsed.usage)
			const cost = Option.getOrUndefined(decodeTurnCost(parsed.cost))
			const context = Option.getOrUndefined(decodeTurnContext(parsed.context))
			const rawIds = Array.isArray(parsed.event_ids)
				? parsed.event_ids.filter((item): item is string => typeof item === "string")
				: typeof parsed.event_ids === "string"
					? decodeToolUseIds(parsed.event_ids)
					: []
			const eventIds = rawIds.map((call) =>
				call.startsWith("sevt_") ? call : toolUseEventId(sessionId, call),
			)
			const turn = typeof parsed.turn === "number" ? parsed.turn : Math.max(1, row.turn)
			if (stopType === "requires_action") {
				return {
					...base,
					type,
					stop_reason: { type: "requires_action", event_ids: eventIds },
					turn,
					stop_details: null,
					usage,
					...(cost === undefined ? {} : { cost }),
					...(context === undefined ? {} : { context }),
				}
			}
			return {
				...base,
				type,
				...idleStop(parsed),
				turn,
				stop_details: null,
				...budgetStopField(parsed.budget_stop),
				...outputGradeField(parsed.output_grade),
				...(eventIds.length === 0 ? {} : { cancelled_event_ids: eventIds }),
				usage,
				...(cost === undefined ? {} : { cost }),
				...(context === undefined ? {} : { context }),
			}
		}
		case "session.status_terminated": {
			const rawIds = Array.isArray(parsed.event_ids)
				? parsed.event_ids.filter((item): item is string => typeof item === "string")
				: typeof parsed.event_ids === "string"
					? decodeToolUseIds(parsed.event_ids)
					: []
			const eventIds = rawIds.map((call) =>
				call.startsWith("sevt_") ? call : toolUseEventId(sessionId, call),
			)
			return {
				...base,
				type,
				...(eventIds.length === 0 ? {} : { cancelled_event_ids: eventIds }),
			}
		}
		case "session.archived":
			return { ...base, type }
		case "session.agent_updated":
			return {
				...base,
				type,
				from_version: typeof parsed.from_version === "number" ? parsed.from_version : 1,
				to_version: typeof parsed.to_version === "number" ? parsed.to_version : 1,
				removed_resources: Option.getOrElse(
					decodeRemovedResources(parsed.removed_resources),
					() => [],
				),
			}
		case "session.status_queued":
			return {
				...base,
				type,
				turn: typeof parsed.turn === "number" ? parsed.turn : Math.max(1, row.turn),
				reason: "running_session_limit",
				position: typeof parsed.position === "number" ? parsed.position : 1,
			}
		case "session.model_fallback":
			return {
				...base,
				type,
				from: typeof parsed.from === "string" ? parsed.from : "",
				to: typeof parsed.to === "string" ? parsed.to : "",
				error_type: typeof parsed.error_type === "string" ? parsed.error_type : "unknown_error",
			}
		case "session.subagent_idle":
			return {
				...base,
				type,
				subagent_session_id:
					typeof parsed.subagent_session_id === "string" ? parsed.subagent_session_id : "",
				subagent_turn: typeof parsed.subagent_turn === "number" ? parsed.subagent_turn : 1,
				subagent_stop_reason:
					parsed.subagent_stop_reason === null
						? null
						: { type: normalizeIdleStopType(extractStopReasonType(parsed.subagent_stop_reason)) },
				subagent_usage: extractModelUsage(parsed.subagent_usage),
			}
		case "session.machine_used":
			return {
				...base,
				type,
				reason: isMachineUseReason(parsed.reason) ? parsed.reason : "request",
				machine: { started_at: base.processed_at, duration_ms: 0 },
				...machineTime(parsed.machine),
			}
		case "session.error": {
			const errVal = parsed.error
			const errorType =
				typeof errVal === "object" &&
				errVal !== null &&
				"type" in errVal &&
				typeof errVal.type === "string"
					? errVal.type
					: "unknown_error"
			const errorMessage =
				typeof errVal === "object" &&
				errVal !== null &&
				"message" in errVal &&
				typeof errVal.message === "string"
					? errVal.message
					: "Session error"
			const rawRetryStatus =
				typeof errVal === "object" &&
				errVal !== null &&
				"retry_status" in errVal &&
				typeof errVal.retry_status === "object" &&
				errVal.retry_status !== null &&
				"type" in errVal.retry_status &&
				typeof errVal.retry_status.type === "string"
					? errVal.retry_status.type
					: undefined
			const retryStatus =
				rawRetryStatus === "retrying"
					? ({ type: "retrying" } as const)
					: rawRetryStatus === "exhausted"
						? ({ type: "exhausted" } as const)
						: ({ type: "terminal" } as const)
			const mcpServerName =
				typeof errVal === "object" &&
				errVal !== null &&
				"mcp_server_name" in errVal &&
				typeof errVal.mcp_server_name === "string"
					? errVal.mcp_server_name
					: undefined
			const resourceId =
				typeof errVal === "object" &&
				errVal !== null &&
				"resource_id" in errVal &&
				typeof errVal.resource_id === "string"
					? errVal.resource_id
					: undefined
			return {
				...base,
				type,
				error: {
					type: errorType,
					message: errorMessage,
					retry_status: retryStatus,
					...(mcpServerName === undefined ? {} : { mcp_server_name: mcpServerName }),
					...(resourceId === undefined ? {} : { resource_id: resourceId }),
				},
			}
		}
		default: {
			const event: DomainSessionEvent = {
				_tag: type,
				...(parsed.content === undefined ? {} : { content: parsed.content }),
				...(parsed.images === undefined ? {} : { images: parsed.images }),
				...(parsed.processed_at === undefined ? {} : { processed_at: parsed.processed_at }),
				...(parsed.preview_origin === undefined ? {} : { preview_origin: parsed.preview_origin }),
				...(parsed.truncated === undefined ? {} : { truncated: parsed.truncated }),
				...(parsed.event_ids === undefined ? {} : { event_ids: parsed.event_ids }),
				...(parsed.usage === undefined ? {} : { usage: parsed.usage }),
				...(parsed.stop_reason === undefined ? {} : { stop_reason: parsed.stop_reason }),
				...(parsed.turn === undefined ? {} : { turn: parsed.turn }),
				...(parsed.interrupted_by_user === undefined
					? {}
					: { interrupted_by_user: parsed.interrupted_by_user }),
				...(parsed.budget_stop === undefined ? {} : { budget_stop: parsed.budget_stop }),
				...(parsed.output_grade === undefined ? {} : { output_grade: parsed.output_grade }),
				...(parsed.model_request_start_id === undefined
					? {}
					: { model_request_start_id: parsed.model_request_start_id }),
				...(parsed.model_usage === undefined ? {} : { model_usage: parsed.model_usage }),
				...(parsed.is_error === undefined ? {} : { is_error: parsed.is_error }),
				...(parsed.tool_use_id === undefined ? {} : { tool_use_id: parsed.tool_use_id }),
				...(parsed.custom_tool_use_id === undefined
					? {}
					: { custom_tool_use_id: parsed.custom_tool_use_id }),
				...(parsed.subagent_id === undefined ? {} : { subagent_id: parsed.subagent_id }),
				...(parsed.rejected === undefined ? {} : { rejected: parsed.rejected }),
				...(parsed.unconfirmed === undefined ? {} : { unconfirmed: parsed.unconfirmed }),
				...machineTime(parsed.machine),
				...(parsed.subagent_session_id === undefined
					? {}
					: { subagent_session_id: parsed.subagent_session_id }),
				...(parsed.mcp_server_name === undefined
					? {}
					: { mcp_server_name: parsed.mcp_server_name }),
				...(parsed.name === undefined ? {} : { name: parsed.name }),
				...(parsed.tool_kind === undefined ? {} : { tool_kind: parsed.tool_kind }),
				...(parsed.input === undefined ? {} : { input: parsed.input }),
				...(parsed.evaluated_permission === undefined
					? {}
					: { evaluated_permission: parsed.evaluated_permission }),
				...(parsed.approval_summary === undefined
					? {}
					: { approval_summary: parsed.approval_summary }),
				...(typeof parsed.expires_at === "number"
					? { expires_at: DateTime.makeUnsafe(parsed.expires_at) }
					: {}),
				...(parsed.permission_rule === undefined
					? {}
					: { permission_rule: parsed.permission_rule }),
				...(parsed.permission_source === undefined
					? {}
					: { permission_source: parsed.permission_source }),
				...(parsed.tool_title === undefined ? {} : { tool_title: parsed.tool_title }),
				...(parsed.tool_annotations === undefined
					? {}
					: { tool_annotations: parsed.tool_annotations }),
				...(parsed.display === undefined ? {} : { display: parsed.display }),
				...(parsed.result === undefined ? {} : { result: parsed.result }),
				...(parsed.deny_message === undefined ? {} : { deny_message: parsed.deny_message }),
				...(parsed.error === undefined ? {} : { error: parsed.error }),
			}
			const entry: SessionEventEntry = {
				envelope: {
					id: sessionId,
					commandId: row.eventId,
					seq: row.seq,
					at,
				},
				event,
			}
			return serializeSessionEvent(entry, undefined, startEventId)
		}
	}
}

const RUN_TOOL_CALL_TYPES = [
	"agent.tool_use",
	"agent.mcp_tool_use",
	"agent.custom_tool_use",
] as const

const serializeSessionRun = (
	sessionId: SessionId,
	run: SessionRunRecord,
	handoffTools: ReadonlyArray<string>,
): SessionRunResource => {
	const settledBy =
		run.settledBy === null ? null : serializeStoredEventRow(sessionId, run.settledBy)
	const idle = settledBy?.type === "session.status_idle" ? settledBy : null
	const message = run.message === null ? null : serializeStoredEventRow(sessionId, run.message)
	const failure = run.error === null ? null : serializeStoredEventRow(sessionId, run.error)
	const status = sessionRunStatus(run, idle?.stop_reason.type)
	return {
		type: "session_run",
		id: sessionRunId(sessionId, run.turn),
		session_id: sessionId,
		turn: run.turn,
		status,
		actor: run.actor ?? null,
		stop_reason: idle?.stop_reason ?? null,
		...(idle?.budget_stop === undefined ? {} : { budget_stop: idle.budget_stop }),
		held_by: run.heldBy === undefined ? null : { type: run.heldBy },
		text:
			message?.type === "agent.message"
				? message.content.map((block) => block.text).join("")
				: null,
		usage: idle?.usage ?? null,
		cost: idle?.cost ?? null,
		context: idle?.context ?? null,
		tool_calls: run.toolCalls.map((call) => ({
			id: call.toolUseId.startsWith("sevt_")
				? call.toolUseId
				: toolUseEventId(sessionId, call.toolUseId),
			type: RUN_TOOL_CALL_TYPES.find((type) => type === call.type) ?? "agent.tool_use",
			name: call.name,
			...(call.serverName === null ? {} : { mcp_server_name: call.serverName }),
			is_error: call.isError,
		})),
		tool_call_count: run.toolCallCount,
		handed_off: runHandedOff(run, handoffTools),
		error:
			status === "failed" && failure?.type === "session.error"
				? { type: failure.error.type, message: failure.error.message }
				: null,
		warning:
			status !== "failed" && failure?.type === "session.error"
				? {
						type: failure.error.type,
						message: failure.error.message,
						...(failure.error.mcp_server_name === undefined
							? {}
							: { mcp_server_name: failure.error.mcp_server_name }),
					}
				: null,
		first_event_seq: run.firstSeq,
		last_event_seq: run.lastSeq,
		started_at: run.startedAt === null ? null : DateTime.makeUnsafe(run.startedAt),
		completed_at: settledBy?.created_at ?? null,
		output: run.output?.value ?? null,
		output_grade: run.output === undefined ? null : outputGrade(run.output),
		verification: run.verification ?? null,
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
				...(resource.depth === undefined ? {} : { depth: resource.depth }),
				...(resource.sparse_paths === undefined ? {} : { sparse_paths: resource.sparse_paths }),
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
				...(resource.access === "read_write" ? { access: resource.access } : {}),
			}
		case "skill":
			return {
				type: resource.type,
				artifact_id: resource.artifact_id,
				version: resource.version ?? null,
			}
	}
}

/** The tools that hand a run to a person, as the session's agent version names them; none when unread. */
const sessionHandoffTools = (
	sessions: SessionClient["Service"],
	tenants: TenantClient["Service"],
	sessionId: SessionId,
	workspaceId: WorkspaceId,
) =>
	Effect.gen(function* () {
		const meta = yield* sessions.forSession(sessionId).getMeta()
		const tenant = tenants.forTenant(workspaceId)
		const version = yield* tenant.getAgentVersionV2(meta.agentId, meta.agentVersion)
		if (version !== null) {
			return decodeHandoffTools(version.handoff_tools)
		}
		const head = yield* tenant.getAgentV2(meta.agentId)
		return head !== null && head.version === meta.agentVersion
			? decodeHandoffTools(head.handoff_tools)
			: []
	}).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

const isGoing = (run: SessionRunRecord) => run.status === "queued" || run.status === "running"

/** Answers a message that its session did not take. */
const rejectRefusedMessage = Effect.fnUntraced(function* (
	runner: SessionRunner["Service"],
	sessionId: SessionId,
	workspaceId: WorkspaceId,
	refusal: MessageRefusal,
) {
	switch (refusal.status) {
		case "not_found":
			return yield* reject(404, `Session ${sessionId} not found.`, { resource_id: sessionId })
		case "terminated":
			return yield* rejectEnded(sessionId, yield* runner.getSession(sessionId, workspaceId))
		case "workspace_paused":
			return yield* rejectWorkspacePaused(workspaceId)
		case "queue_full":
			return refusal.awaiting_action === true
				? yield* reject(409, `Session ${sessionId} is awaiting an action.`, {
						code: ERROR_CODES.sessionAwaitingAction,
					})
				: yield* rejectQueueFull(sessionId, refusal.queue_length)
	}
})

const DROPPED_MESSAGE =
	"The message waited too long for a running slot and was dropped. Send it again as a new message."

const CANCELLED_MESSAGE =
	"The message was taken back before its run started, so there is no run. Send it again as a new message."

/**
 * Waits as `waitForTurnSettlement` does, and also ends once a message left the session's queue without a turn.
 * One subscription serves both, because a session has a limited number of them.
 */
const waitForQueuedRun = Effect.fnUntraced(function* (
	runner: SessionRunner["Service"],
	eventBus: SessionEventBus["Service"],
	stub: ReturnType<SessionClient["Service"]["forSession"]>,
	message: { readonly sessionId: string; readonly eventId: string },
	turn: number,
	left: Duration.Duration,
) {
	const { sessionId, eventId } = message
	const settlement = Effect.as(
		runner.waitForTurnSettlement(sessionId, turn, left),
		"settled" as const,
	)
	const dropped = submittedSessionEventId(sessionId, "admission-timeout:")
	return yield* Effect.acquireUseRelease(
		eventBus.open(sessionId),
		({ stream }) =>
			Effect.gen(function* () {
				// Either can have happened just before this began to listen.
				const state = (yield* stub.getSnapshot())?.state
				if (
					state === undefined ||
					state.status === "terminated" ||
					(state.status === "idle" && state.turn >= turn)
				) {
					return "settled" as const
				}
				if ((yield* stub.getRunForEvent(eventId)) === null) {
					return "left" as const
				}
				const seen = yield* stream.pipe(
					Stream.map((event) =>
						event.eventId === `${eventId}_cancelled` || event.eventId.startsWith(dropped)
							? ("left" as const)
							: event.type === "session.status_terminated" ||
								  (event.type === "session.status_idle" && event.turn >= turn)
								? ("settled" as const)
								: null,
					),
					Stream.filter((end) => end !== null),
					Stream.runHead,
				)
				// A stream that closed says nothing about the message.
				return Option.isSome(seen) ? seen.value : yield* settlement
			}),
		({ close }) => close,
	).pipe(
		Effect.catch(() => settlement),
		Effect.timeoutOption(left),
		Effect.map(Option.getOrElse(() => "settled" as const)),
	)
})

/** Sends a prompt to a session and reads its run, held until the run settles when a wait is given. */
export const runSessionPrompt = Effect.fnUntraced(function* (
	runner: SessionRunner["Service"],
	eventBus: SessionEventBus["Service"],
	sessions: SessionClient["Service"],
	tenants: TenantClient["Service"],
	input: {
		readonly sessionId: SessionId
		readonly workspaceId: WorkspaceId
		readonly prompt: string
		readonly blocks?: Parameters<SessionRunner["Service"]["sendUserMessage"]>[0]["blocks"]
		readonly actor?: string
		readonly traceparent?: string
		readonly eventId: string
		readonly whileRunning?: WhileRunning
		readonly admission?: Admission
		readonly output?: Parameters<SessionRunner["Service"]["sendUserMessage"]>[0]["output"]
		readonly verify?: Parameters<SessionRunner["Service"]["sendUserMessage"]>[0]["verify"]
		readonly runSpendLimitMicroUsd?: number
		readonly waitMs?: number
		/** Stops a run still going when the wait is over. */
		readonly stopAfterWait?: boolean
		/** Set when the same request opened the session, so that a refusal of its first turn names it. */
		readonly opened?: { readonly repeatWith: RepeatKey | undefined }
	},
) {
	const { sessionId, workspaceId, eventId } = input
	const sent = yield* runner.sendUserMessage({
		...(yield* sessionTokenSteering),
		session_id: sessionId,
		workspace_id: workspaceId,
		text: input.prompt,
		...(input.blocks === undefined ? {} : { blocks: input.blocks }),
		...(input.actor === undefined ? {} : { actor: input.actor }),
		...(input.traceparent === undefined ? {} : { traceparent: input.traceparent }),
		event_id: eventId,
		...(input.whileRunning === undefined ? {} : { while_running: input.whileRunning }),
		admission: input.admission ?? "workspace_default",
		...(input.output === undefined ? {} : { output: input.output }),
		...(input.verify === undefined ? {} : { verify: input.verify }),
		...(input.runSpendLimitMicroUsd === undefined
			? {}
			: { run_spend_limit_micro_usd: input.runSpendLimitMicroUsd }),
	})
	if (
		input.opened !== undefined &&
		(sent.status === "concurrency_limited" || sent.status === "workspace_paused")
	) {
		return yield* rejectFirstTurn(workspaceId, sessionId, sent, input.opened.repeatWith)
	}
	if (sent.status === "concurrency_limited") {
		return yield* rejectConcurrencyLimited(workspaceId, sent.limit)
	}
	if (sent.status !== "ok") {
		return yield* rejectRefusedMessage(runner, sessionId, workspaceId, sent)
	}
	// The run is read through the message, which moves to a later turn when the one it joined ends unread.
	const stub = sessions.forSession(sessionId)
	const readRun = stub.getRunForEvent(eventId)
	let run = input.waitMs === undefined ? yield* readRun : null
	if (input.waitMs !== undefined) {
		const deadline = (yield* Clock.currentTimeMillis) + input.waitMs
		let waited = ""
		while (true) {
			// Read before the run, so a turn that ended and holds the run is seen on the run.
			const state = (yield* stub.getSnapshot())?.state
			run = yield* readRun
			const left = deadline - (yield* Clock.currentTimeMillis)
			if (
				state === undefined ||
				run === null ||
				run.heldBy !== undefined ||
				!isGoing(run) ||
				left <= 0
			) {
				break
			}
			const found = `${run.turn} ${run.status}`
			if (found === waited) {
				break
			}
			// Each turn before the run's own decides whether the next one starts by itself.
			const turn = Math.min(run.turn, state.status === "running" ? state.turn : state.turn + 1)
			const end =
				run.status === "queued"
					? yield* waitForQueuedRun(
							runner,
							eventBus,
							stub,
							{ sessionId, eventId },
							turn,
							Duration.millis(left),
						)
					: yield* Effect.as(
							runner.waitForTurnSettlement(sessionId, turn, Duration.millis(left)),
							"settled" as const,
						)
			waited = end === "settled" && turn === run.turn ? found : ""
		}
		if (input.stopAfterWait === true && run !== null && isGoing(run)) {
			const stopping = yield* runner.sendUserInterrupt({
				session_id: sessionId,
				workspace_id: workspaceId,
			})
			if (stopping.status === "ok") {
				yield* runner.waitForTurnSettlement(sessionId, run.turn, RUN_STOP_WAIT)
			}
			run = yield* readRun
			if (run !== null && isGoing(run)) {
				yield* runner.archiveSession(sessionId, workspaceId)
				run = yield* readRun
			}
		}
	}
	if (run === null) {
		// A dropped message is still in the log, at turn 0. One taken back has left its mark there.
		const [logged] = (yield* stub.listEvents({ afterSeq: sent.event.seq - 1, limit: 1 })).data
		if (logged?.eventId !== eventId || logged.turn !== 0) {
			const marks = yield* stub.listEvents({
				types: ["user.message_cancelled"],
				order: "desc",
				limit: 100,
			})
			if (marks.data.some((mark) => mark.eventId === `${eventId}_cancelled`)) {
				return yield* reject(409, CANCELLED_MESSAGE, { code: ERROR_CODES.messageCancelled })
			}
			return yield* reject(404, `Session ${sessionId} not found.`, { resource_id: sessionId })
		}
		return yield* reject(409, DROPPED_MESSAGE, { code: ERROR_CODES.admissionTimeout })
	}
	return serializeSessionRun(
		sessionId,
		run,
		yield* sessionHandoffTools(sessions, tenants, sessionId, workspaceId),
	)
})

const evalSetSummary = (row: EvalSetSummaryRow): EvalSetSummary => ({
	type: "eval_set_summary",
	id: row.id,
	name: row.name,
	version: row.version,
	case_count: row.case_count,
	created_at: DateTime.makeUnsafe(row.created_at),
	updated_at: DateTime.makeUnsafe(row.updated_at),
})

type EvalSetUpdate = ReturnType<TenantEvalStore["updateEvalSet"]>

const evalSetBody = (row: EvalSetRow) =>
	decodeEvalSetBody(row.body_json).pipe(
		Effect.catch(() => reject(503, `Eval set ${row.id} could not be read. Try again.`)),
	)

const evalSetResource = (row: EvalSetRow) =>
	Effect.map(evalSetBody(row), (body): EvalSetResource => ({
		...evalSetSummary(row),
		type: "eval_set",
		cases: body.cases,
		graders: body.graders,
	}))

// A json_schema grader's schema must compile before the set is stored; the session host Worker compiles it.
const checkGraders = (body: EvalSetBody) =>
	Effect.gen(function* () {
		const untold = body.cases.find(({ expected }) => (expected ?? "").trim() === "")
		const position = body.graders.findIndex(
			({ type }) => type === "exact_match" || type === "contains",
		)
		if (untold !== undefined && position !== -1) {
			return yield* reject(
				400,
				`graders[${position}] is ${body.graders[position]?.type}, which needs the expected text of every case. Case ${untold.id} has none.`,
			)
		}
		const schemas = body.graders.flatMap((grader, index) =>
			grader.type === "json_schema" ? [{ index, schema: grader.schema }] : [],
		)
		if (schemas.length === 0) {
			return
		}
		const faults = yield* (yield* CustomToolFaults)(
			schemas.map(({ index, schema }) => ({ name: `grader_${index}`, input_schema: schema })),
			[],
		).pipe(
			Effect.catchTag("CustomToolsUncheckable", () =>
				reject(503, "The graders' schemas could not be checked. Try again."),
			),
		)
		for (const [position, { index }] of schemas.entries()) {
			const fault = faults[position]
			if (fault !== null && fault !== undefined) {
				return yield* reject(
					400,
					`graders[${index}].schema is not a usable JSON Schema: ${fault.slice(fault.indexOf(": ") + 2)}`,
				)
			}
		}
	})

const evalSetNotFound = (id: string, version?: number) =>
	reject(404, `Eval set ${id}${version === undefined ? "" : ` version ${version}`} not found.`, {
		resource_id: id,
	})

const validEvalSet = Schema.is(UpdateEvalSetBody)

const storedEvalSet = (body: EvalSetBody) =>
	Effect.as(checkGraders(body), {
		case_count: body.cases.length,
		body_json: encodeEvalSetBody(body),
	})

export const SessionsLive = HttpApiBuilder.group(CheckfuApi, "sessions", (handlers) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const sessions = yield* SessionClient
		const goneFiles = (workspaceId: string, resources: SessionResources) =>
			Effect.gen(function* () {
				const mounted = resources.flatMap((resource) =>
					resource.type === "file" ? [resource.file_id] : [],
				)
				const files = yield* readFiles(tenants.forTenant(workspaceId), mounted)
				return new Set(mounted.filter((id) => files.get(id)?.status !== "ready"))
			})
		/** The files a session saved that are still there, by id. */
		const savedFiles = (
			workspaceId: WorkspaceId,
			sessionId: SessionId,
			ids: ReadonlyArray<FileId>,
		) =>
			Effect.map(
				readFiles(tenants.forTenant(workspaceId), ids),
				(files) =>
					new Map(
						ids.flatMap((id) => {
							const file = files.get(id)
							return file?.status === "ready" && file.origin_session_id === sessionId
								? [[id, fileResource(id, file)] as const]
								: []
						}),
					),
			)
		const sessionView = (snapshot: SessionViewSnapshot, agent: AgentVersionSnapshot) =>
			Effect.map(goneFiles(snapshot.workspace_id, snapshot.resources), (gone) =>
				serializeSession(snapshot, agent, gone),
			)
		const resourcesView = (
			resources: SessionResources,
			session: Parameters<typeof serializeResources>[1] & { readonly workspace_id: string },
		) =>
			Effect.map(goneFiles(session.workspace_id, resources), (gone) =>
				serializeResources(resources, session, gone),
			)
		const listRunIndex = yield* makeListRunIndex
		const issues = yield* makeIssueHandlers
		const mountFile = yield* makeMountSessionFile
		const repos = yield* RepoClient
		const lineageBlobs = yield* LineageBlobs
		const runner = yield* SessionRunner

		const eventBus = yield* SessionEventBus
		const tokenSigning = yield* Effect.serviceOption(TokenSigning)
		const customProviders = yield* configuredApiCustomProviders
		const harness = yield* Harness
		const gradeJson = yield* JsonReplyGrader
		const workspaces = yield* Effect.serviceOption(SessionWorkspaces)
		const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))
		// The id names the event, so a retried request announces it once.
		const publishSessionEvent = (
			workspaceId: WorkspaceId,
			event: {
				readonly event_id: string
				readonly event_type: "session.forked" | "workspace.restored"
				readonly session_id: string
				readonly data: Readonly<Record<string, string | number>>
			},
			repeatable = false,
		) =>
			webhookEvents === undefined
				? Effect.void
				: Effect.flatMap(Clock.currentTimeMillis, (occurredAt) =>
						(repeatable ? webhookEvents.publish : announceSaved(webhookEvents.publish))({
							event_id: event.event_id,
							event_type: event.event_type,
							resource_type: "session",
							resource_id: event.session_id,
							workspace_id: workspaceId,
							occurred_at: occurredAt,
							data: event.data,
						}),
					)
		const digest = yield* Digest.Digest
		const random = yield* SecureRandom.SecureRandom
		const budgeted = makeBudgetedJudgment({ tenants, random, webhookEvents })
		const usageStore = yield* UsageStore
		const intake = {
			digest,
			tenants,
			files: yield* FileStore,
			resize: yield* ResizeMessageImage,
			storeFile: yield* makeStoreFile,
		}
		const sseKeepaliveInterval = yield* SseKeepaliveInterval
		const sseMaxConnectionDuration = yield* SseMaxConnectionDuration
		const list = yield* makeLister
		const watchPreviews = yield* SessionPreviewSource
		const browserLiveView = yield* SessionBrowserSource
		const { credentialsFor, requestedResource } = yield* makeSessionInputs
		const {
			agentOfSession,
			checkOverrideModel,
			checkRuntime,
			declareSessionTools,
			listVersion,
			mergeOverrides,
			moveToVersion,
			onAgentVersion,
			resolvePinnedAgent,
			workspaceModelOf,
		} = yield* makeSessionConfiguration

		const handoffToolsOf = (id: SessionId) =>
			Effect.flatMap(CurrentWorkspace, (workspaceId) =>
				sessionHandoffTools(sessions, tenants, id, workspaceId),
			)

		const existing = (id: SessionId) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const snapshot = yield* runner.getSession(id, workspaceId)
				if (snapshot === null || snapshot.workspace_id !== workspaceId) {
					return yield* reject(404, `Session ${id} not found.`, { resource_id: id })
				}
				if (snapshot.status === "running") {
					yield* runner.ensureTurnActive(id, workspaceId)
				}
				return snapshot
			})

		// The turn a waiting message left when it was handed to the running one never runs: its id reads as the run
		// that holds the message.
		const runOfId = (sessionId: SessionId, runId: string) =>
			Effect.gen(function* () {
				const turn = turnOfSessionRunId(sessionId, runId)
				if (turn === null) {
					return null
				}
				const session = sessions.forSession(sessionId)
				const run = yield* session.getRun(turn)
				if (run !== null) {
					return run
				}
				const left = (yield* session.readTurnEvents(turn, ["user.message_steered"])).findLast(
					({ type }) => type === "user.message_steered",
				)
				const moved =
					left === undefined ? undefined : parseJsonObj(left.payloadJson).steered_event_id
				return typeof moved === "string" ? yield* session.getRunForEvent(moved) : null
			})

		const savedWorkspace = (id: SessionId) =>
			Effect.gen(function* () {
				yield* existing(id)
				const meta = yield* sessions.forSession(id).getMeta()
				return {
					repo: repos.forLineage(meta.lineageId),
					tenantId: meta.tenantId,
					lineageId: meta.lineageId,
					refName: meta.refName,
				}
			})

		/** Changes one file once no run is going, and names the commit that saved the change. */
		const editWorkspaceFile = (
			id: SessionId,
			expectedCommit: string | undefined,
			edit: WorkspaceEdit,
		) =>
			Effect.gen(function* () {
				let session = yield* existing(id)
				if (session.status === "running") {
					const waited = yield* runner.waitForTurnSettlement(id, session.turn, "30 seconds")
					if (!waited.settled) {
						return yield* reject(
							409,
							`Session ${id} has a run going. Change its workspace once the run stops.`,
						)
					}
					session = yield* existing(id)
				}
				if (Option.isNone(workspaces)) {
					return yield* reject(503, "The session's workspace cannot be reached here.")
				}
				const saved = yield* savedWorkspace(id)
				const head = () =>
					Effect.map(saved.repo.listCommitHistory(saved.refName, 1), (commits) => commits[0])
				if (expectedCommit !== undefined) {
					const current = yield* head()
					if (current?.commitId !== expectedCommit) {
						return yield* reject(
							409,
							`The workspace of session ${id} has moved on from commit ${expectedCommit}${current === undefined ? "" : `; it is at ${current.commitId}`}.`,
						)
					}
				}
				if (edit.type !== "write") {
					yield* requireSavedFile(saved, edit.path)
				}
				const refused = yield* workspaces.value
					.editWorkspaceFile(id, { turn: session.turn }, edit)
					.pipe(
						Effect.catchTag("HarnessCallFailed", () =>
							reject(503, "The session's workspace could not be reached. Try again."),
						),
					)
				if (refused !== undefined) {
					return yield* reject(409, refused)
				}
				const commit = yield* head()
				return {
					commit:
						commit === undefined
							? null
							: {
									type: "session_workspace_commit" as const,
									id: commit.commitId,
									message: commit.message,
									created_at: DateTime.makeUnsafe(commit.createdAt),
								},
				}
			})

		const processOf = (id: SessionId, call: ProcessCall) =>
			Effect.gen(function* () {
				const session = yield* existing(id)
				if (session.status === "terminated") {
					return yield* rejectEnded(id, session)
				}
				if (Option.isNone(workspaces)) {
					return yield* reject(503, "The session's workspace cannot be reached here.")
				}
				const answer = yield* workspaces.value
					.workspaceProcess(id, { turn: session.turn }, call)
					.pipe(
						Effect.catchTag("HarnessCallFailed", () =>
							reject(
								503,
								call.type === "start"
									? `The answer to this start was lost, so the process may be running. List the session's processes with GET /v1/sessions/${id}/processes before you start it again.`
									: "The session's machine could not be reached. Try again.",
							),
						),
					)
				if (answer.type === "paused") {
					return yield* rejectWorkspacePaused(session.workspace_id)
				}
				if (answer.type === "unavailable") {
					return yield* reject(
						503,
						`${call.type === "start" ? "The process did not start: the session's machine could not be started." : "The session's machine could not be reached."} ${answer.reason}`,
					)
				}
				if (answer.type === "refused") {
					return yield* reject(409, answer.message)
				}
				return answer
			})
		// Machine time started here is refused by a spent budget, as a turn that would use it is.
		const requireMachineBudget = (id: SessionId) =>
			Effect.gen(function* () {
				const session = yield* existing(id)
				const admission = yield* workspaceBudgetAdmission({
					workspaceId: session.workspace_id,
					agentId: session.agent_id,
					sessionId: id,
					nowMs: yield* Clock.currentTimeMillis,
				})
				if (admission === "blocked") {
					return yield* reject(429, "A budget that applies to the session is spent.")
				}
				if (admission === "unavailable" || admission === "unpriced") {
					return yield* reject(503, "The session's budgets could not be read. Try again.")
				}
				return session
			})

		const existingWithDetails = (id: SessionId) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const raw = yield* sessions.forSession(id).getSnapshot()
				if (raw === null || raw.details.deleted || raw.meta.tenantId !== workspaceId) {
					return yield* reject(404, `Session ${id} not found.`, { resource_id: id })
				}
				const snapshot = buildSessionViewSnapshot(raw.meta, raw.state, raw.details)
				if (snapshot.status === "running") {
					yield* runner.ensureTurnActive(id, workspaceId)
				}
				const turnCompletedAt =
					decodeSessionExtendedContext(raw.details.system_context_json).turn_completed_at ?? {}
				return { snapshot, turnCompletedAt }
			})

		const requireImageInput = (
			selectedHarness: string,
			modelId: string,
			source: ImageInputSource,
			workspaceId: WorkspaceId,
		) => requireHarnessImageInput(selectedHarness, modelId, source, customProviders, workspaceId)

		const requireSessionImageInput = (
			id: SessionId,
			source: ImageInputSource,
			existingSession?: SessionViewSnapshot,
		) =>
			Effect.gen(function* () {
				const session = existingSession ?? (yield* existing(id))
				const pinned = yield* agentOfSession(session)
				const modelId =
					session.runtime?.model.id ??
					decodeSessionOverrides(session.overrides)?.model?.id ??
					pinned.model.id
				return yield* requireImageInput(
					session.runtime?.harness ?? pinned.harness,
					modelId,
					source,
					session.workspace_id,
				)
			})

		const checkQueuedImages = Effect.fn("Sessions.checkQueuedImages")(function* (
			id: SessionId,
			messages: ReadonlyArray<{
				readonly content: ReadonlyArray<TextBlock>
				readonly images?: MessageImages
				readonly commandId: string
			}>,
			workspaceId: WorkspaceId,
			existingSession?: SessionViewSnapshot,
		) {
			const session = existingSession ?? (yield* existing(id))
			const running = session.status === "running"
			const pendingQueue = running ? yield* runner.getQueuedMessages(id) : []
			const queuedEventIds = new Set(pendingQueue.map((m) => m.event_id))
			const joining = running
				? messages.filter(
						({ commandId }) => !queuedEventIds.has(submittedSessionEventId(id, commandId)),
					)
				: messages.slice(1)
			const images = [
				...pendingQueue.flatMap((m) => m.images),
				...joining.flatMap((message) => message.images ?? []),
			]
			if (joining.length === 0 || images.length === 0) {
				return
			}
			const files = yield* readFiles(
				tenants.forTenant(workspaceId),
				images.map(({ file_id }) => file_id),
			)
			const sizes = images.map(({ file_id }) => {
				const file = files.get(file_id)
				return file?.status === "ready" ? file.size : 0
			})
			const text = [
				...pendingQueue.map((m) => m.text),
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
			const fitted = yield* fitImages(
				intake,
				where,
				text.map((block) => block.text).join("\n"),
				pending,
			)
			return yield* storeImages(intake, fitted, scope, workspaceId)
		})

		const refuseArchivedSubagents = (agent: AgentVersionSnapshot, workspaceId: WorkspaceId) =>
			Effect.forEach(
				agent.subagents?.agents ?? [],
				(entry) =>
					Effect.gen(function* () {
						const head = yield* tenants.forTenant(workspaceId).getAgentV2(entry.agent_id)
						if (head?.status === "archived") {
							return yield* rejectArchived(
								`Subagent ${entry.agent_id} is archived. Edit agent ${agent.agent_id} to drop it from its subagents.`,
								entry.agent_id,
							)
						}
					}),
				{ concurrency: 8, discard: true },
			)

		const reconfigure = (
			session: SessionViewSnapshot,
			asked: Parameters<typeof mergeOverrides>[1],
		) =>
			Effect.gen(function* () {
				if (
					asked.mcp_servers === undefined &&
					asked.tools === undefined &&
					asked.mcp_server_credentials === undefined &&
					asked.effort === undefined
				) {
					return undefined
				}
				if (session.status === "terminated") {
					return yield* rejectEnded(session.id, session)
				}
				if (session.status === "running") {
					return yield* reject(
						409,
						`Session ${session.id} cannot change its configuration while running.`,
					)
				}
				return yield* mergeOverrides(session, asked)
			})

		/** Answers a move that found the session taken with the refusal a caller reads. */
		const requireMoved = (
			session: SessionViewSnapshot,
			outcome: Effect.Success<ReturnType<typeof moveToVersion>>,
		) =>
			Effect.gen(function* () {
				switch (outcome.type) {
					case "moved":
						return outcome
					case "ended":
						return yield* rejectEnded(
							session.id,
							yield* runner.getSession(session.id, session.workspace_id),
						)
					case "busy":
						return yield* reject(
							409,
							`Session ${session.id} cannot change its Agent version while a turn runs or waits for an answer.`,
						)
					case "superseded":
						return yield* reject(
							409,
							`Another request changed session ${session.id}'s Agent version or resources. Read the session and try again.`,
						)
				}
			})

		const forkedConfiguration = (
			configuration: Effect.Success<ReturnType<typeof mergeOverrides>> | undefined,
		) =>
			configuration === undefined
				? {}
				: {
						configuration: {
							overrides_json: configuration.overrides ?? "{}",
							...(configuration.mcp_server_credentials === undefined
								? {}
								: {
										mcp_server_credentials: decodeMcpServerCredentials(
											configuration.mcp_server_credentials,
										),
									}),
							...(configuration.model === undefined ? {} : { model: configuration.model }),
						},
					}

		/** What a fork cut at an event runs, when the session has moved to another agent version since. */
		const onVersionAt = (
			source: SessionViewSnapshot,
			at_seq: number | undefined,
			overrides: Parameters<typeof mergeOverrides>[1] = {},
		) =>
			Effect.gen(function* () {
				if (at_seq === undefined) {
					return undefined
				}
				// An object still on the release before has never moved.
				const version = yield* sessions
					.forSession(source.id)
					.agentVersionAt(at_seq)
					.pipe(
						Effect.catchDefect((defect) =>
							isObjectUpdating(defect) ? Effect.succeed(source.agent_version) : Effect.die(defect),
						),
					)
				return version === source.agent_version
					? undefined
					: yield* onAgentVersion(source, version, overrides)
			})

		const slotOf = (id: SessionId) => sessions.forSession(id).slot()

		const retrieve = (id: SessionId, resolve = resolvePinnedAgent) =>
			Effect.gen(function* () {
				const snapshot = yield* existing(id)
				const agent = yield* resolve(
					snapshot.agent_id,
					snapshot.agent_version,
					snapshot.workspace_id,
				)
				return yield* sessionView(snapshot, agent)
			})

		// Read after the machine: a process that ended has by then started the turn it wakes the session with.
		const settledSession = (session: {
			readonly id: SessionId
			readonly status: string
			readonly turn: number
			readonly requires_action?: boolean
			readonly stopping?: true
		}) =>
			Effect.gen(function* () {
				if (session.status !== "idle") {
					return session.status === "terminated" && session.stopping !== true
				}
				const stub = sessions.forSession(session.id)
				const [scheduled, children] = yield* Effect.all(
					[stub.listScheduledInputs(), stub.listSubagentSessions()],
					{ concurrency: "unbounded" },
				)
				// A message only moves from scheduled to waiting to a turn, so reads in this order cannot miss it.
				const waiting = yield* stub.listPendingInputs()
				const state = (yield* stub.getSnapshot())?.state
				if (state?.turn !== session.turn || state.status === "running") {
					return false
				}
				const next =
					waiting.length === 0
						? null
						: yield* stub.getRun(Math.min(...waiting.map(({ payload }) => payload.turn)))
				const now = yield* Clock.currentTimeMillis
				if (
					(session.requires_action !== true && next !== null && next.heldBy === undefined) ||
					scheduled.some(({ scheduledFor }) => scheduledFor <= now)
				) {
					return false
				}
				const views = yield* Effect.forEach(
					children,
					(child) => runner.getSession(child.sessionId),
					{ concurrency: 8 },
				)
				return !views.some((child) => child?.status === "running")
			})

		const queueOf = (sessionId: SessionId) =>
			Effect.gen(function* () {
				const tenant = tenants.forTenant(yield* CurrentWorkspace)
				const place = yield* tenant.admissionPlace(sessionId)
				if (place !== null) {
					return { reason: "running_session_limit" as const, position: place.position }
				}
				const { status } = yield* sessions.forSession(sessionId).getState()
				return { reason: status === "idle" ? ("held" as const) : ("running_turn" as const) }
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
				const tenant = tenants.forTenant(workspaceId)
				const current = yield* tenant.getEnvironmentV2(defaultId)
				if (current === null || current.status === "deleted") {
					const config = materializeEnvironmentConfig(undefined)
					const created = yield* tenant.createEnvironmentV2({
						id: defaultId,
						workspace_id: workspaceId,
						name: "default",
						description: "Auto-provisioned default environment",
						config_json: JSON.stringify(config),
						metadata_json: encodeResourceMetadata(environmentMetadata(undefined)),
					})
					if (created.status === "erasing") {
						return yield* rejectWorkspaceErasing(workspaceId)
					}
					if (created.status === "created") {
						yield* tenants.directory.registerEnvironmentDirectory(defaultId, workspaceId)
						yield* tenant.recordListingRows(
							[
								makeListingRow(
									"environment",
									defaultId,
									workspaceId,
									created.environment.created_at,
									LISTED,
								),
							],
							[],
						)
					}
				}
				return defaultId
			})

		/** The event that started each model request a page ends, by request ID, read in one call. */
		const pageStartEventIds = (sessionId: SessionId, rows: ReadonlyArray<SessionEventRow>) =>
			Effect.gen(function* () {
				const ids = new Map<string, string>()
				const add = (row: SessionEventRow) => {
					const id = startIdOf(row)
					if (row.type === "span.model_request_start" && id !== undefined) {
						ids.set(id, row.eventId)
					}
				}
				rows.forEach(add)
				const unmatched = rows.filter((row) => {
					const id = row.type === "span.model_request_end" ? startIdOf(row) : undefined
					return id !== undefined && !ids.has(id)
				})
				if (unmatched.length > 0) {
					const page = yield* sessions.forSession(sessionId).listEvents({
						afterSeq: Math.max(...unmatched.map(({ seq }) => seq)),
						order: "desc",
						limit: unmatched.length + 20,
						types: ["span.model_request_start"],
					})
					page.data.forEach(add)
				}
				return ids
			})

		const hydrateStartEventId = (
			sessionId: SessionId,
			row: SessionEventRow,
			startEventIds?: ReadonlyMap<string, string>,
		) =>
			Effect.gen(function* () {
				if (row.type !== "span.model_request_end") {
					return undefined
				}
				const startId = startIdOf(row)
				if (startId === undefined) {
					return undefined
				}
				const cached = startEventIds?.get(startId)
				if (cached !== undefined) {
					return cached
				}
				const startPage = yield* sessions.forSession(sessionId).listEvents({
					afterSeq: row.seq,
					order: "desc",
					limit: 20,
					types: ["span.model_request_start"],
				})
				return startPage.data.find((candidate) => startIdOf(candidate) === startId)?.eventId
			})

		const changeContext = (
			sessionId: SessionId,
			change: ContextChange,
			idempotency?: { readonly key_hash: string; readonly fingerprint: string },
		) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				if (change._tag === "Compact" && (yield* tenants.workspacePaused(workspaceId))) {
					return yield* rejectWorkspacePaused(workspaceId)
				}
				const result = yield* runner.changeContext({
					session_id: sessionId,
					workspace_id: workspaceId,
					change,
					...(idempotency === undefined ? {} : { idempotency }),
				})
				switch (result.status) {
					case "changed":
					case "unchanged":
						return {
							type: "session_context_changed" as const,
							session_id: sessionId,
							change: change._tag === "Compact" ? ("compact" as const) : ("reset" as const),
							changed: result.status === "changed",
						}
					case "not_found":
						return yield* reject(404, `Session ${sessionId} not found.`)
					case "terminated":
						return yield* rejectEnded(sessionId, yield* runner.getSession(sessionId, workspaceId))
					case "running":
						return yield* reject(
							409,
							`Session ${sessionId} is running a turn. Try again when it is idle.`,
						)
					case "no_context":
						return yield* reject(
							409,
							`Session ${sessionId} has not run a turn of its own yet. Send it a message first.`,
						)
					case "unavailable":
						return yield* result.summary === undefined
							? reject(503, "The session's context could not be reached. Try again.")
							: reject(result.summary.repeatable ? 503 : 409, result.summary.message)
					case "conflict":
						return yield* reusedKey
					case "spend_refused":
						return yield* rejectSummarySpend(sessionId, result.by)
				}
			})

		const rejectParentKey = reject(
			400,
			`Metadata key ${SUBAGENT_PARENT_KEY} is set by Checkfu on a subagent session and cannot be written.`,
		)
		const taskBaseline = Effect.fn(function* (
			sourceTask: SessionId,
			id: SessionId,
			agentId: AgentId,
			environmentId: EnvironmentId,
			resources: SessionResources,
		) {
			const workspaceId = yield* CurrentWorkspace
			const source = yield* existing(sourceTask)
			const previous = source.resources[0]
			const next = resources[0]
			if (
				previous?.type !== "github_repository" ||
				previous.coding_task?.branch !== "checkfu/" + sourceTask ||
				next?.type !== "github_repository" ||
				previous.url !== next.url ||
				JSON.stringify(previous.checkout) !== JSON.stringify(next.checkout) ||
				source.environment_id !== environmentId ||
				source.agent_id !== agentId
			) {
				return yield* reject(
					400,
					"Use a coding task with the same agent, environment, repository and checkout.",
				)
			}
			if (previous.requires_token && !next.requires_token) {
				return yield* reject(400, "Supply a new credential for this repository.")
			}
			const environment = yield* tenants.forTenant(workspaceId).getEnvironmentV2(environmentId)
			if (parseTenantEnvironmentConfig(environment)?.type !== "cloud") {
				return yield* reject(400, "Only cloud workspaces save a reusable checkout.")
			}
			const sourceSession = sessions.forSession(sourceTask)
			const { lineageId, cloneCommitId } = yield* sourceSession.getRunCommits(
				yield* sourceSession.getFirstTurn(),
			)
			if (!cloneCommitId) {
				return yield* reject(409, "The source task has no saved checkout yet.")
			}
			const ref = "refs/heads/task/" + id
			yield* repos
				.forLineage(lineageId)
				.forkRef({ sourceCommitId: cloneCommitId, newRefName: ref, ifMissing: true })
			return { lineage_id: lineageId, ref_name: ref, head_commit_id: cloneCommitId }
		})
		const connectOf = Effect.fnUntraced(function* (
			{ vault_id: vault, return_url: url }: NonNullable<CreateSessionBody["connect"]>,
			vaultIds: ReadonlyArray<string>,
		) {
			if (!vaultIds.includes(vault)) {
				return yield* reject(400, "connect.vault_id must be one of vault_ids.")
			}
			const returnUrl = url === undefined ? null : parsePublicHttpsWebhookUrl(url)
			if (url !== undefined && returnUrl === null) {
				return yield* reject(400, "connect.return_url must be an HTTPS URL on a public host.")
			}
			const origin = yield* publicOrigin
			if (origin === undefined) {
				return yield* reject(400, "Invalid request URL.")
			}
			return { connect_vault: vault, connect_link: { origin, return_url: returnUrl } }
		})
		const createSession = (
			payload: CreateSessionBody,
			idempotencyHeader: string | undefined,
			codingMode?: "patch" | "pr",
			sourceTask?: SessionId,
			ends?: SessionEnds,
		) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				if (payload.metadata !== undefined && SUBAGENT_PARENT_KEY in payload.metadata) {
					return yield* rejectParentKey
				}
				const agent = payload.agent
				const rawAgentId = typeof agent === "string" ? agent : agent.id
				const decodedAgentId = Schema.decodeOption(AgentId)(rawAgentId)
				if (Option.isNone(decodedAgentId)) {
					return yield* reject(404, `Agent ${rawAgentId} not found.`, { resource_id: rawAgentId })
				}
				const agentId = decodedAgentId.value
				const environmentId =
					payload.environment_id === undefined
						? yield* ensureDefaultEnvironment(workspaceId)
						: yield* Option.match(Schema.decodeOption(EnvironmentId)(payload.environment_id), {
								onNone: () =>
									reject(404, `Environment ${payload.environment_id} not found.`, {
										resource_id: payload.environment_id ?? "",
									}),
								onSome: Effect.succeed,
							})
				const profile = typeof agent === "string" ? undefined : agent.profile
				const agentVersion = typeof agent === "string" ? null : (agent.version ?? null)
				const askedOverrides = typeof agent === "string" ? undefined : agent.overrides
				const overrideModel =
					askedOverrides?.model === undefined
						? undefined
						: normalizeAgentModel(askedOverrides.model)
				const chosen = {
					...(overrideModel === undefined ? {} : { model: overrideModel }),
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
				if (
					messages.length > 1 &&
					initialMessagesBytes(
						JSON.stringify(messages.map((blocks) => blocks.map((block) => block.text))),
					) > MAX_SESSION_INITIAL_MESSAGES_BYTES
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
				const storeInitialImages = Effect.fnUntraced(function* (
					sessionId: SessionId,
					request: string | undefined,
				) {
					const fitted = yield* fitImages(
						intake,
						"initial_events",
						messages.flatMap((blocks) => blocks.map((block) => block.text)).join("\n"),
						splits.flatMap(({ pending }) => pending),
					)
					let offset = 0
					return yield* Effect.forEach(splits, ({ pending }, index) => {
						const group = fitted.slice(offset, offset + pending.length)
						offset += pending.length
						return storeImages(
							intake,
							group,
							[sessionId, "initial", ...(request === undefined ? [] : [request]), index],
							workspaceId,
						)
					})
				})
				const bodyForFingerprint = {
					...(codingMode ? { codingMode, ...(sourceTask ? { sourceTask } : {}) } : {}),
					agent_id: agentId,
					agent_version: agentVersion,
					...(profile === undefined ? {} : { agent_profile: profile }),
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
					...((payload.vault_ids?.length ?? 0) === 0 ? {} : { vault_ids: payload.vault_ids }),
					...(payload.connect === undefined ? {} : { connect: payload.connect }),
					...((payload.mcp_server_credentials?.length ?? 0) === 0
						? {}
						: { mcp_server_credentials: payload.mcp_server_credentials }),
					...(payload.machine_credentials === undefined
						? {}
						: { machine_credentials: payload.machine_credentials }),
					...(asked.length === 0 ? {} : { resources: asked }),
					...(payload.metadata === undefined ? {} : { metadata: payload.metadata }),
				}
				const key = payload.key
				// The key decides: a client adds an Idempotency-Key to every write, so with a key the header is not read.
				const idempotencyKey = key === undefined ? idempotencyHeader : undefined
				const repeatWith =
					key !== undefined ? "key" : idempotencyKey === undefined ? undefined : "Idempotency-Key"
				if (key === undefined && payload.if_exists !== undefined) {
					return yield* reject(400, "if_exists applies to a create with a key.")
				}
				const id =
					key === undefined
						? SessionId.make(
								(yield* createIdentity(digest, random, {
									resource: "session",
									key: idempotencyKey,
									scope: workspaceCreationScope(workspaceId),
									body: bodyForFingerprint,
								})).id,
							)
						: (yield* keyedSession(key, workspaceId, slotOf).pipe(
								Effect.catchTag("KeyGenerationsExhausted", () =>
									reject(409, `The key ${key} has had too many sessions; use another key.`),
								),
							)).id
				if (idempotencyKey !== undefined && (yield* slotOf(id)) === "deleted") {
					return yield* reusedKey
				}
				const bodyFingerprint = yield* sha256Json(digest, bodyForFingerprint)
				const retryKey = key === undefined ? idempotencyKey : `key\n${key}`
				// Several requests may share a key, and each has a first message of its own.
				const request =
					key === undefined
						? undefined
						: yield* sha256Json(digest, [
								bodyFingerprint,
								(payload.initial_events ?? []).map(({ actor }) => actor ?? null),
							])
				const initialEventIds = (index: number) =>
					request === undefined
						? {}
						: {
								event_id: submittedSessionEventId(id, `evt_initial_${request}_${index}`),
								former_event_id: submittedSessionEventId(id, `evt_initial_${index}`),
							}
				/** Stores the tokens the request gives for the session's repositories that have none yet. */
				const storeTokens = Effect.fnUntraced(function* (stored: SessionResources) {
					const unstored: Array<string> = []
					for (const [index, resource] of (payload.resources ?? []).entries()) {
						const repository = stored[index]
						if (
							resource.type !== "github_repository" ||
							resource.authorization_token === undefined ||
							repository?.type !== "github_repository" ||
							repository.url !== resource.url ||
							repository.requires_token !== true
						) {
							continue
						}
						yield* harness
							.storeRepositoryToken({
								session_id: id,
								resource_id: repository.id,
								authorization_token: Redacted.make(resource.authorization_token),
								replace: false,
							})
							.pipe(
								Effect.catchTag("HarnessUnavailable", () =>
									Effect.sync(() => unstored.push(repository.id)),
								),
							)
					}
					if (unstored.length > 0) {
						return yield* reject(
							503,
							`The tokens for resources ${unstored.join(", ")} of session ${id} could not be stored. Send each again with POST /v1/sessions/${id}/resources/{resource_id}.`,
						)
					}
				})

				/** Sends the request's messages to the session. A refusal of the first turn names the session. */
				const sendInitial = Effect.fnUntraced(function* (
					images: ReadonlyArray<ReadonlyArray<MessageImage>>,
				) {
					const sent = yield* runner.sendInitialMessages({
						session_id: id,
						workspace_id: workspaceId,
						messages: messages.map((blocks, idx) => {
							const imgs = images[idx] ?? []
							const actor = payload.initial_events?.[idx]?.actor
							return {
								text: blocks.map((b) => b.text).join("\n"),
								blocks,
								...(imgs.length > 0 ? { images: imgs } : {}),
								...(actor === undefined ? {} : { actor }),
								...initialEventIds(idx),
							}
						}),
					})
					if (sent.concurrency_limited !== undefined) {
						return yield* rejectFirstTurn(
							workspaceId,
							id,
							{ status: "concurrency_limited", limit: sent.concurrency_limited.limit },
							repeatWith,
						)
					}
					if (sent.refused !== undefined) {
						return yield* sent.refused.status === "workspace_paused"
							? rejectFirstTurn(workspaceId, id, sent.refused, repeatWith)
							: rejectRefusedMessage(runner, id, workspaceId, sent.refused)
					}
				})

				/** Answers for the session that is there. Before its first turn it still takes the request's messages and tokens. */
				const answerExisting = Effect.fnUntraced(function* (existingSnap: SessionViewSnapshot) {
					if (payload.if_exists === "fail") {
						return yield* reject(409, `A session already holds the key ${key}: ${id}.`)
					}
					const resendInitial = Effect.fnUntraced(function* () {
						if (messages.length === 0) {
							return
						}
						const retryImages = imageCount === 0 ? [] : yield* storeInitialImages(id, request)
						yield* sendInitial(retryImages)
					})
					if (idempotencyKey === undefined) {
						if (existingSnap.turn === 0 && existingSnap.status === "idle") {
							yield* storeTokens(existingSnap.resources)
							yield* resendInitial()
						}
						return yield* retrieve(id)
					}
					const claim = yield* sessions.forSession(id).claimIdempotency({
						key_hash: sessionCreateKey(idempotencyKey),
						fingerprint: bodyFingerprint,
						result_json: "{}",
					})
					if (claim.status === "conflict") {
						return yield* reusedKey
					}
					yield* storeTokens(existingSnap.resources)
					if (claim.status === "reused" && claim.result_json !== "{}") {
						const cached = decodeSessionCreateReceipt(claim.result_json)
						if (cached !== null) {
							return cached
						}
					}
					// Another create with this key applies nothing to a session that has run.
					if (claim.status === "reused" || existingSnap.turn === 0) {
						yield* resendInitial()
					}
					const pinned = yield* resolvePinnedAgent(
						existingSnap.agent_id,
						existingSnap.agent_version,
						workspaceId,
					)
					const creationReceipt = {
						...(yield* sessionView(existingSnap, pinned)),
						status: messages.length === 0 ? ("idle" as const) : ("running" as const),
						requires_action: false,
						turn: messages.length === 0 ? 0 : 1,
						usage: { input_tokens: 0, output_tokens: 0 },
						updated_at: existingSnap.created_at,
						archived_at: null,
					}
					yield* sessions.forSession(id).claimIdempotency({
						key_hash: sessionCreateKey(idempotencyKey),
						fingerprint: bodyFingerprint,
						result_json: encodeSessionCreateReceipt(creationReceipt),
					})
					return creationReceipt
				})

				if (retryKey !== undefined) {
					const existingSnap = yield* runner.getSession(id, workspaceId)
					if (existingSnap !== null) {
						return yield* answerExisting(existingSnap)
					}
				}
				if (messages.length > 0 && (yield* tenants.workspacePaused(workspaceId))) {
					return yield* rejectWorkspacePaused(workspaceId)
				}

				const vaultIds = [...new Set(payload.vault_ids)]
				const connect =
					payload.connect === undefined ? {} : yield* connectOf(payload.connect, vaultIds)
				const given = yield* credentialsFor(
					agentId,
					profile === undefined
						? agentVersion
						: yield* profileVersion(tenants, workspaceId, agentId, profile, agentVersion),
					environmentId,
					{
						...payload,
						vault_ids: vaultIds,
						traffic: { id, actor: payload.initial_events?.[0]?.actor },
					},
					workspaceId,
					askedTools === undefined
						? undefined
						: (version, resolvedAgent) =>
								Effect.gen(function* () {
									const declared =
										resolvedAgent ?? (yield* resolvePinnedAgent(agentId, version, workspaceId))
									const pinned = agentInSession(
										declared,
										yield* workspaceModelOf(declared, workspaceId),
									)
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
				)
				const overrides =
					askedTools === undefined
						? chosenText
						: encodeSessionOverrides({ ...chosen, ...given.overrides })
				if (askedTools !== undefined && overrides === undefined) {
					return yield* reject(400, "The session's overrides could not be stored.")
				}
				const mounting = withAgentMounts(payload.resources ?? [], given)
				const exceeded = mountLimitExceeded(mounting)
				if (exceeded !== undefined) {
					return yield* reject(400, exceeded)
				}
				const declaredAgent =
					given.agent ?? (yield* resolvePinnedAgent(agentId, given.agent_version, workspaceId))
				const workspaceModel = yield* workspaceModelOf(declaredAgent, workspaceId)
				const pinnedReady = agentInSession(declaredAgent, workspaceModel)
				yield* refuseArchivedSubagents(pinnedReady, workspaceId)
				if (overrideModel !== undefined) {
					if (!isAgentHarness(pinnedReady.harness)) {
						return yield* reject(400, `Agent ${agentId} has no available harness.`)
					}
					yield* checkOverrideModel(pinnedReady.harness, overrideModel, pinnedReady, workspaceId)
				}
				let initialImages: ReadonlyArray<ReadonlyArray<MessageImage>> = []
				if (imageCount > 0) {
					yield* requireImageInput(
						pinnedReady.harness,
						overrideModel?.id ?? pinnedReady.model.id,
						"user_message",
						workspaceId,
					)
					initialImages = yield* storeInitialImages(id, request)
				}
				const resources = yield* decodeResources(
					yield* Effect.forEach(
						yield* Effect.forEach(mounting, (resource) => requestedResource(resource, workspaceId)),
						(resource, index) =>
							Effect.map(
								retryKey === undefined
									? randomId(random, "sesrsc")
									: idempotentId(digest, "sesrsc", [
											"create",
											"session",
											"resource",
											...(workspaceId === DEFAULT_WORKSPACE_ID ? [] : [workspaceId]),
											retryKey,
											index,
										]),
								(resourceId) => ({
									id: resourceId,
									...resource,
									...(codingMode && index === 0 && resource.type === "github_repository"
										? {
												coding_task: {
													branch: "checkfu/" + id,
													mode: codingMode,
													...(sourceTask ? { source_task: sourceTask } : {}),
												},
											}
										: {}),
								}),
							),
					),
				).pipe(Effect.catchTag("SchemaError", (error) => reject(400, requestSchemaMessage(error))))

				const spendLimit = sessionModelSpendLimitOf(payload)
				const firstMessage = messages[0]

				const baseline =
					sourceTask === undefined
						? undefined
						: yield* taskBaseline(sourceTask, id, agentId, environmentId, resources)
				const opened = yield* runner
					.openSession({
						...baseline,
						created_by_member: yield* ActingMember,
						session_id: id,
						workspace_id: workspaceId,
						agent_id: agentId,
						agent_version: given.agent_version,
						environment_id: environmentId,
						harness: pinnedReady.harness,
						model: overrideModel?.id ?? pinnedReady.model.id,
						...(workspaceModel === undefined ? {} : { workspace_model: workspaceModel }),
						agent_default_model_spend_limit_micro_usd:
							pinnedReady.default_model_spend_limit_micro_usd ?? null,
						title,
						metadata_json:
							payload.metadata === undefined ? "{}" : encodeResourceMetadata(payload.metadata),
						...(overrides === undefined ? {} : { overrides_json: overrides }),
						resources,
						mcp_server_credentials: decodeMcpServerCredentials(
							given.text || NO_MCP_SERVER_CREDENTIALS,
						),
						machine_credentials:
							given.machine === undefined ? [] : decodeMachineCredentials(given.machine),
						vault_ids: vaultIds,
						...connect,
						...(key === undefined ? {} : { key }),
						...(ends === undefined ? {} : { ends }),
						...(spendLimit.model_spend_limit_micro_usd === undefined
							? {}
							: { model_spend_limit_micro_usd: spendLimit.model_spend_limit_micro_usd }),
						...(idempotencyKey === undefined
							? {}
							: {
									idempotency: {
										key_hash: sessionCreateKey(idempotencyKey),
										fingerprint: bodyFingerprint,
									},
								}),
					})
					.pipe(
						Effect.catchTag("WorkspaceModelUnset", ({ message }) => reject(400, message)),
						Effect.catchDefect((defect) =>
							Predicate.isTagged(defect, "WorkspaceErasing")
								? rejectWorkspaceErasing(workspaceId)
								: Effect.die(defect),
						),
						(open) =>
							openCounted(
								tenants.forTenant(workspaceId),
								given.experimentId,
								{ session_id: id, agent_version: given.agent_version },
								open,
							),
					)
				if (opened.existed) {
					return yield* answerExisting(opened)
				}

				yield* storeTokens(resources)

				if (firstMessage !== undefined) {
					yield* sendInitial(initialImages)
				}

				const creationReceipt = {
					...(yield* sessionView(opened, pinnedReady)),
					status: firstMessage === undefined ? ("idle" as const) : ("running" as const),
					requires_action: false,
					turn: firstMessage === undefined ? 0 : 1,
					usage: { input_tokens: 0, output_tokens: 0 },
					updated_at: opened.created_at,
					archived_at: null,
				}
				if (idempotencyKey !== undefined) {
					yield* sessions.forSession(id).claimIdempotency({
						key_hash: sessionCreateKey(idempotencyKey),
						fingerprint: bodyFingerprint,
						result_json: encodeSessionCreateReceipt(creationReceipt),
					})
				}
				return creationReceipt
			})

		const openEvalSession = (
			evalCase: EvalSetBody["cases"][number],
			target: {
				readonly runId: string
				readonly agentId: string
				readonly agentVersion: number
				readonly environmentId: string | undefined
				readonly system: string | undefined
			},
		) =>
			createSession(
				{
					agent: {
						type: "agent",
						id: target.agentId,
						version: target.agentVersion,
						...(target.system === undefined ? {} : { overrides: { system: target.system } }),
					},
					...(target.environmentId === undefined ? {} : { environment_id: target.environmentId }),
					metadata: { eval_run_id: target.runId, eval_case_id: evalCase.id },
				},
				undefined,
			)

		// The run is stored with this before any case's message is sent, so a cut in between loses none.
		const planEvalCase = (
			evalCase: EvalSetBody["cases"][number],
			opened: ReturnType<typeof openEvalSession>,
		): Effect.Effect<EvalCaseLaunch, never, HttpServerRequest.HttpServerRequest> =>
			Effect.gen(function* () {
				const refused = (reason: string): EvalCaseLaunch => ({
					_tag: "Refused",
					case_id: evalCase.id,
					session_id: null,
					reason,
				})
				const made = yield* Effect.result(opened)
				if (Result.isFailure(made)) {
					return refused(
						"error" in made.failure ? made.failure.error.message : made.failure.message,
					)
				}
				if (HttpServerResponse.isHttpServerResponse(made.success)) {
					return refused("The case's session could not be made.")
				}
				const { id } = made.success
				return {
					_tag: "Started",
					case_id: evalCase.id,
					session_id: id,
					event_id: submittedSessionEventId(id, yield* randomId(random, "msg")),
				}
			})

		const startEvalRun = (
			workspaceId: WorkspaceId,
			payload: CreateEvalRunBody,
			idempotencyKey?: string,
		) =>
			Effect.gen(function* () {
				const key =
					idempotencyKey === undefined
						? undefined
						: {
								key_hash: yield* sha256Json(digest, [
									"eval-run-create-key",
									workspaceId,
									idempotencyKey,
								]),
								fingerprint: yield* canonicalJsonDigest(digest, payload),
							}
				if (key !== undefined) {
					const claim = yield* tenants.forTenant(workspaceId).claimedEvalRun(key)
					if (!claim.ok) {
						return yield* reusedKey
					}
					if (claim.id !== null) {
						return yield* readEvalRun(workspaceId, claim.id)
					}
				}
				if (yield* tenants.workspacePaused(workspaceId)) {
					return yield* rejectWorkspacePaused(workspaceId)
				}
				const tenant = tenants.forTenant(workspaceId)
				const set = yield* tenant.getEvalSet(
					workspaceId,
					payload.eval_set_id,
					payload.eval_set_version,
				)
				if (set === null) {
					return yield* evalSetNotFound(payload.eval_set_id, payload.eval_set_version)
				}
				const body = yield* evalSetBody(set)
				yield* requireEvalJudges(body.graders, workspaceId)
				const agent = yield* tenant.getAgentV2(payload.agent_id)
				if (agent === null || agent.workspace_id !== workspaceId) {
					return yield* reject(404, `Agent ${payload.agent_id} not found.`, {
						resource_id: payload.agent_id,
					})
				}
				const agentVersion = payload.agent_version ?? agent.version
				yield* resolvePinnedAgent(payload.agent_id, agentVersion, workspaceId)
				const runId = yield* randomId(random, "evrun")
				const createdAt = yield* Clock.currentTimeMillis
				// A caller who hangs up from here on would leave sessions with no run, or cases that nothing sends.
				return yield* outliveInterrupt(
					Effect.gen(function* () {
						const open = (evalCase: EvalSetBody["cases"][number]) =>
							openEvalSession(evalCase, {
								runId,
								agentId: payload.agent_id,
								agentVersion,
								environmentId: payload.environment_id,
								system: payload.system,
							})
						// Every case asks for the same session, so what refuses the first one refuses the run.
						const first = yield* Effect.forEach(body.cases.slice(0, 1), open)
						const launches = yield* Effect.forEach(
							body.cases,
							(evalCase, index) => {
								const opened = first[index]
								return planEvalCase(
									evalCase,
									opened === undefined ? open(evalCase) : Effect.succeed(opened),
								)
							},
							{ concurrency: 4 },
						)
						const stored = yield* tenant.createEvalRun(
							{
								workspace_id: workspaceId,
								id: runId,
								created_at: createdAt,
								eval_set_id: set.id,
								eval_set_version: set.version,
								agent_id: payload.agent_id,
								agent_version: agentVersion,
								system_override: payload.system ?? null,
								cases_json: encodeEvalCaseLaunches(launches),
							},
							key,
						)
						// A tenant object still on v0.0.9 answers the stored row, which has an id and no ok.
						if ("error" in stored) {
							return yield* reusedKey
						}
						return yield* readEvalRun(workspaceId, stored.id ?? runId)
					}),
				)
			})

		const suggestionSet = (workspaceId: WorkspaceId, id: string) =>
			Effect.gen(function* () {
				const set = yield* tenants.forTenant(workspaceId).getEvalSet(workspaceId, id)
				if (set === null) {
					return yield* evalSetNotFound(id)
				}
				return set
			})

		// The open issues' changes, each beside its newest run of the set; reading a run grades what has settled.
		const instructionSuggestions = (
			workspaceId: WorkspaceId,
			agentId: string,
			set: { readonly id: string; readonly version: number } | null,
		) =>
			Effect.gen(function* () {
				const tenant = tenants.forTenant(workspaceId)
				const agent = yield* tenant.getAgentV2(agentId)
				if (agent === null || agent.workspace_id !== workspaceId) {
					return yield* reject(404, `Agent ${agentId} not found.`, { resource_id: agentId })
				}
				const issues = yield* tenant.listFailureIssues(
					{
						workspace_id: workspaceId,
						agent_id: agentId,
						agent_version: agent.version,
						status: "open",
					},
					null,
					MAX_SUGGESTION_ISSUES,
				)
				const suggestions = suggestInstructionChanges(
					issues.data,
					agent.has_system ? agent.system : "",
				)
				const listed =
					set === null
						? []
						: yield* tenant.listEvalRuns(workspaceId, set.id, {
								limit: MAX_TEST_RUNS_READ,
								suggestion: {
									agent_id: agentId,
									agent_version: agent.version,
									eval_set_version: set.version,
									systems: suggestions.map(({ system }) => system),
								},
							})
				// A tenant object of v0.0.9 lists the set's newest runs, whichever agent they test.
				const rows = listed.filter(
					(run) =>
						run.agent_id === agentId &&
						run.agent_version === agent.version &&
						run.eval_set_version === set?.version,
				)
				const read = yield* Effect.forEach(rows, ({ id }) => readEvalRun(workspaceId, id), {
					concurrency: 4,
				})
				const ranked = rankSuggestions(
					suggestions,
					read.map((run) => ({
						id: run.id,
						system: run.system,
						summary: run.status === "completed" ? run.summary : null,
					})),
				)
				const testRun = (id: string) => {
					const run = read.find((candidate) => candidate.id === id)
					return run === undefined
						? null
						: { eval_run_id: run.id, status: run.status, summary: run.summary }
				}
				return {
					type: "instruction_suggestions" as const,
					agent_id: AgentId.make(agentId),
					agent_version: agent.version,
					eval_set_id: set?.id ?? null,
					baseline: ranked.baseline === undefined ? null : testRun(ranked.baseline.id),
					data: ranked.suggestions.map(({ test, ...suggestion }) => {
						const run = test === null ? null : testRun(test.run.id)
						return {
							...suggestion,
							test: run === null || test === null ? null : { ...run, better: test.better },
						}
					}),
				}
			})

		// Reads the usage of the cases' own sessions, each request for as many sessions as one may name.
		const caseSpends = (
			workspaceId: WorkspaceId,
			from: number,
			results: ReadonlyArray<EvalCaseResult>,
		) =>
			Effect.gen(function* () {
				const ids = [...new Set(results.flatMap(({ session_id }) => session_id ?? []))]
				const groups = yield* Effect.forEach(
					Arr.chunksOf(ids, MAX_USAGE_SESSIONS),
					(session_ids) =>
						Effect.map(
							usageStore.list(
								{ workspace_id: workspaceId, from_ms: from, session_ids },
								{ group_by: "session", limit: 1 },
							),
							(usage) => usage.groups ?? [],
						),
					{ concurrency: 4 },
				)
				const recorded = new Map(groups.flat().map((group) => [group.key, group]))
				return (result: EvalCaseResult): EvalCaseResult => ({
					...result,
					...caseSpend(recorded.get(result.session_id ?? ""), result),
				})
			})

		// Why the workspace starts no work now; null when it does. One being erased counts as paused.
		const workspaceRest = (workspaceId: string) =>
			Effect.map(tenants.directory.getWorkspace(workspaceId), (workspace) => {
				if (workspace === null) {
					return null
				}
				if (workspace.status === "archived") {
					return "archived" as const
				}
				return workspace.paused || workspace.status !== "active" ? ("paused" as const) : null
			})

		// Grades each case whose run has stopped; once every one has, the results are kept and not read again.
		const gradeEvalRun = (workspaceId: WorkspaceId, row: EvalRunRow, local?: SettledCase) =>
			Effect.gen(function* () {
				const { id } = row
				const tenant = tenants.forTenant(workspaceId)
				const set = yield* tenant.getEvalSet(workspaceId, row.eval_set_id, row.eval_set_version)
				// Deleting a set takes its runs with it.
				if (set === null) {
					return yield* reject(404, `Eval run ${id} not found.`, { resource_id: id })
				}
				const unreadable = () => reject(503, `Eval run ${id} could not be read. Try again.`)
				const body = yield* evalSetBody(set)
				// Such a workspace starts no work, and such a caller may order none, so the run stays as it is stored.
				const resting =
					row.results_json !== null
						? null
						: ((yield* workspaceRest(workspaceId)) ??
							(local === undefined && !(yield* callerMay("sessions:write"))
								? ("read_only" as const)
								: null))
				if (local !== undefined && resting !== null) {
					return yield* Effect.die(new Error(`The workspace is ${resting}.`))
				}
				const restReason =
					resting === "paused" || resting === "archived"
						? `The workspace is ${resting}.`
						: undefined
				const judgesFor = yield* makeEvalJudges(budgeted)
				const launches =
					row.results_json === null
						? yield* decodeEvalCaseLaunches(row.cases_json).pipe(Effect.catch(unreadable))
						: []
				// A list, a detail read and the last session can race. Only one may ask a paid judge.
				const needsClaim =
					body.graders.some((g) => g.type === "code" || g.type === "rubric") &&
					launches.some((l) => l._tag === "Started" && l.grades === undefined)
				const claim = makeGradingClaim({
					launches,
					stored: row.cases_json,
					write: (before, after) =>
						tenant.keepEvalCaseGrades({ workspace_id: workspaceId, id, before, after }),
				})
				const mayGrade = resting === null && (!needsClaim || (yield* claim.take))
				if (local !== undefined && !mayGrade) {
					// A reader may have claimed before this case settled. Redeliver after it saves.
					return yield* Effect.die(new Error("Eval grading is in progress."))
				}
				const read: ReadonlyArray<{
					readonly launch: EvalCaseLaunch
					readonly settledAt: number | null
					readonly unanswered: boolean
					readonly result: EvalCaseResult
				}> = yield* Effect.forEach(
					launches,
					(launch) =>
						Effect.gen(function* () {
							const evalCase = body.cases.find((one) => one.id === launch.case_id)
							if (evalCase === undefined) {
								return yield* unreadable()
							}
							const sessionId =
								launch.session_id === null ? null : SessionId.make(launch.session_id)
							const refused = (refusal: Extract<EvalCaseLaunch, { _tag: "Refused" }>) => ({
								launch: refusal,
								settledAt: refusal.refused_at ?? null,
								unanswered: false,
								result: caseResult({
									evalCase,
									sessionId,
									start: { _tag: "Refused", reason: refusal.reason },
									costMicroUsd: null,
								}),
							})
							if (launch._tag === "Refused") {
								return refused(launch)
							}
							const caseSession = SessionId.make(launch.session_id)
							const stored =
								local?.sessionId === launch.session_id
									? local.getRunForEvent(launch.event_id)
									: yield* sessions.forSession(caseSession).getRunForEvent(launch.event_id)
							const unsent = {
								launch,
								settledAt: null,
								unanswered: true,
								result: caseResult({
									evalCase,
									sessionId,
									start: { _tag: "Unsent" },
									costMicroUsd: null,
									waitingReason:
										resting === "read_only"
											? "The case has not been sent yet. It is sent when the run is read with sessions:write."
											: (restReason ?? "The workspace is paused."),
								}),
							}
							if (stored === null && resting !== null) {
								return unsent
							}
							// No run: the case's message is still to be sent. Its fixed id keeps two reads from sending it twice.
							const sent = yield* Effect.result(
								stored === null
									? runSessionPrompt(runner, eventBus, sessions, tenants, {
											sessionId: caseSession,
											workspaceId,
											prompt: evalCase.input,
											eventId: launch.event_id,
											admission: "queue",
										})
									: Effect.succeed(serializeSessionRun(caseSession, stored, [])),
							)
							if (Result.isFailure(sent)) {
								// Paused since this pass began.
								if (sent.failure.error.code === ERROR_CODES.workspacePaused) {
									return unsent
								}
								return refused({
									_tag: "Refused",
									case_id: launch.case_id,
									session_id: launch.session_id,
									reason: sent.failure.error.message,
								})
							}
							const run = sent.success
							const answered = launch.answered ?? []
							const judged =
								!mayGrade || launch.grades !== undefined || !settledRun(run)
									? undefined
									: yield* gradeRun(
											body.graders,
											evalCase,
											run,
											claim.judges(judgesFor(workspaceId, `${id}/${evalCase.id}`)),
											answered,
											(grades) => claim.keep(launch.case_id, { answered: grades }),
										)
							const waiting =
								(judged?._tag === "Later" ? judged.reason : null) ?? launch.waiting_reason
							const grading =
								judged === undefined
									? undefined
									: judged._tag === "Graded"
										? { grades: judged.grades }
										: {
												answered: judged.grades,
												...(waiting === undefined ? {} : { waiting_reason: waiting }),
											}
							if (needsClaim && judged?._tag === "Graded") {
								yield* claim.keep(launch.case_id, { grades: judged.grades })
							}
							const grades = launch.grades ?? (judged?._tag === "Graded" ? judged.grades : null)
							return {
								settledAt: run.completed_at?.epochMilliseconds ?? null,
								unanswered: judged?._tag === "Later",
								launch: grading === undefined ? launch : withGrading(launch, grading),
								result: caseResult({
									evalCase,
									sessionId,
									start: { _tag: "Started", run, grades },
									costMicroUsd: null,
									waitingReason: settledRun(run)
										? (restReason ??
											waiting ??
											(resting === "read_only"
												? "The case has not been graded yet. It is graded when the last case ends, or when the run is read with sessions:write."
												: undefined))
										: undefined,
								}),
							}
						}),
					{ concurrency: 8 },
				)
				if (
					mayGrade &&
					(needsClaim || read.some(({ launch }, index) => launch !== launches[index]))
				) {
					yield* claim.release(read.map(({ launch }) => launch))
				}
				const graded: ReadonlyArray<EvalCaseResult> =
					row.results_json === null
						? read.map(({ result }) => result)
						: yield* decodeEvalCaseResults(row.results_json).pipe(Effect.catch(unreadable))
				const complete = resting === null && graded.every((result) => result.passed !== null)
				const completedAt =
					row.completed_at ??
					(complete
						? Math.max(row.created_at, ...read.map(({ settledAt }) => settledAt ?? row.created_at))
						: null)
				if (row.results_json === null && completedAt !== null) {
					// Announced first: once the results are kept, nothing comes back to announce them.
					if (webhookEvents !== undefined) {
						yield* webhookEvents.publish({
							event_id: `evt_eval_run_completed_${id}`,
							event_type: "eval_run.completed",
							resource_type: "eval_run",
							resource_id: id,
							agent_id: row.agent_id,
							workspace_id: workspaceId,
							occurred_at: completedAt,
						})
					}
					yield* tenant.completeEvalRun({
						workspace_id: workspaceId,
						id,
						results_json: encodeEvalCaseResults(graded),
						completed_at: completedAt,
					})
				}
				const results = graded.map(yield* caseSpends(workspaceId, row.created_at, graded))

				const run = {
					type: "eval_run",
					id: row.id,
					eval_set_id: row.eval_set_id,
					eval_set_version: row.eval_set_version,
					agent_id: AgentId.make(row.agent_id),
					agent_version: row.agent_version,
					system: row.system_override,
					status: complete ? "completed" : "running",
					summary: summarize(results),
					results,
					created_at: DateTime.makeUnsafe(row.created_at),
					completed_at: completedAt === null ? null : DateTime.makeUnsafe(completedAt),
				} satisfies EvalRunResource
				return { run, unanswered: read.some((one) => one.unanswered) }
			}).pipe(Effect.provide(SystemOneJudgmentLive))
		const readEvalRun = (workspaceId: WorkspaceId, id: string) =>
			Effect.gen(function* () {
				const row = yield* tenants.forTenant(workspaceId).getEvalRun(workspaceId, id)
				if (row === null) {
					return yield* reject(404, `Eval run ${id} not found.`, { resource_id: id })
				}
				return (yield* gradeEvalRun(workspaceId, row)).run
			})

		// A dropped message has no run to index, so its case is stored as one that never ran.
		const refuseDroppedCase = (
			workspaceId: WorkspaceId,
			local: SettledCase,
			dropped: ReadonlyArray<string>,
		) =>
			Effect.gen(function* () {
				const tenant = tenants.forTenant(workspaceId)
				const row = yield* tenant.getEvalRun(workspaceId, local.evalRunId)
				// Also completed, with nothing left of its cases, once its set is deleted.
				if (row === null || row.completed_at !== null) {
					return
				}
				const now = yield* Clock.currentTimeMillis
				const launches = yield* decodeEvalCaseLaunches(row.cases_json).pipe(Effect.orDie)
				const next = launches.map((launch): EvalCaseLaunch =>
					launch._tag === "Started" &&
					launch.session_id === local.sessionId &&
					dropped.includes(launch.event_id)
						? {
								_tag: "Refused",
								case_id: launch.case_id,
								session_id: launch.session_id,
								reason: DROPPED_MESSAGE,
								refused_at: now,
							}
						: launch,
				)
				if (next.every((launch, index) => launch === launches[index])) {
					return
				}
				// A write between a reader's questions would lose the answers it already paid for.
				const grading = launches.some(
					(launch) => launch._tag === "Started" && (launch.grading_until ?? 0) > now,
				)
				const kept =
					!grading &&
					(yield* tenant.keepEvalCaseGrades({
						workspace_id: workspaceId,
						id: row.id,
						before: row.cases_json,
						after: encodeEvalCaseLaunches(next),
					}))
				if (!kept) {
					return yield* Effect.die(new Error("Eval grading is in progress."))
				}
			})

		const settlement = yield* Effect.serviceOption(EvalSettlement)
		if (Option.isSome(settlement)) {
			const context = yield* Effect.context<Effect.Services<ReturnType<typeof gradeEvalRun>>>()
			settlement.value.bind((local) =>
				Effect.gen(function* () {
					const workspaceId = WorkspaceId.make(local.workspaceId)
					if (local.dropped !== undefined) {
						yield* refuseDroppedCase(workspaceId, local, local.dropped)
					}
					const row = yield* tenants
						.forTenant(workspaceId)
						.getEvalRun(workspaceId, local.evalRunId, local.sessionId)
					// Only the case that settles last finds the run; for the others there is nothing to do.
					if (row === null) {
						return
					}
					const { unanswered } = yield* gradeEvalRun(workspaceId, row, local)
					// The outbox delivers a settlement that dies again, waiting longer each time.
					return yield* unanswered
						? Effect.die(new Error("A grader could not answer yet."))
						: Effect.void
				}).pipe(
					Effect.catchDefect((defect) =>
						Effect.gen(function* () {
							// A pause can outlast the tries; the run still finishes by itself once it ends.
							if (!local.lastTry || (yield* workspaceRest(local.workspaceId)) === "paused") {
								return yield* Effect.die(defect)
							}
							yield* Effect.logWarning("Eval run left for a read to finish", defect)
						}),
					),
					Effect.provideContext(context),
					Effect.ignore,
				),
			)
		}

		const taskOf = (id: SessionId) =>
			Effect.gen(function* () {
				const session = yield* existing(id)
				const repository = session.resources.find(
					(resource) =>
						resource.type === "github_repository" &&
						resource.coding_task?.branch === "checkfu/" + id,
				)
				if (repository?.type !== "github_repository" || repository.coding_task === undefined) {
					return yield* reject(404, "Coding task not found.")
				}
				const stub = sessions.forSession(id)
				const turn = yield* stub.getFirstTurn()
				const record = (yield* stub.listSessionOutputs({ order: "asc", limit: 1 })).data[0]
				const files =
					record?.turn === turn
						? decodeSavedOutputs(record.saved_json).flatMap((file) => {
								const match = /^coding-([0-9a-f]{40})-([0-9a-f]{40})\.(diff|patch)$/u.exec(
									file.path,
								)
								return match && file.size > 0
									? [{ file, base: match[1], head: match[2], kind: match[3] }]
									: []
							})
						: []
				return {
					repository,
					task: repository.coding_task,
					turn,
					files,
					captured: record !== undefined,
				}
			})
		// A run that one of these limits stopped still saves its outputs.
		const stoppedAtLimit = Schema.is(
			Schema.Literals(["budget_reached", "budget_unavailable", "tool_limit"]),
		)
		const taskStatus = (id: SessionId) =>
			Effect.gen(function* () {
				const { repository, task, turn, files, captured } = yield* taskOf(id)
				const record = yield* sessions.forSession(id).getRun(turn)
				const run = record === null ? undefined : serializeSessionRun(id, record, [])
				const summary = run?.text ?? null
				const pr = summary
					?.split(/\s+/u)
					.find(
						(word) =>
							word.startsWith(repository.url + "/pull/") &&
							/^[1-9][0-9]*$/u.test(word.slice(repository.url.length + 6)),
					)
				const tests = summary?.match(/^Tests: (passed|failed)$/mu)?.[1]
				const ended = run?.status === "completed" || run?.status === "stopped"
				// A save that a restart cut off records nothing. The minute is for writing the record.
				const saveLost =
					ended &&
					run.completed_at !== null &&
					(yield* Clock.currentTimeMillis) - DateTime.toEpochMillis(run.completed_at) >
						Duration.toMillis(yield* OutputsSaveTimeout) + 60_000
				return {
					type: "coding_task" as const,
					id,
					...task,
					status: run?.status ?? ("queued" as const),
					artifacts:
						files.length > 0
							? ("available" as const)
							: captured ||
								  saveLost ||
								  run?.status === "failed" ||
								  (run?.status === "stopped" && !stoppedAtLimit(run.stop_reason?.type))
								? ("none" as const)
								: ("pending" as const),
					base: files[0]?.base ?? null,
					head: files[0]?.head ?? null,
					summary,
					tests_passed: tests === undefined ? null : tests === "passed",
					pr_url: task.mode === "pr" ? (pr ?? null) : null,
				}
			})
		return handlers
			.handle("delegateTask", ({ payload, headers }) =>
				Effect.gen(function* () {
					if (payload.mode === "pr" && !payload.credential) {
						return yield* reject(400, "Pull request mode requires a repository credential.")
					}
					const instruction =
						payload.mode === "pr"
							? "Push only the current task branch and open a pull request against the requested base with gh. Include its URL on a separate line."
							: "Keep all commits local. Do not push or open a pull request."
					const opened = yield* createSession(
						{
							agent: payload.agent,
							...(payload.environment_id ? { environment_id: payload.environment_id } : {}),
							model_spend_limit_micro_usd: payload.budget_micro_usd,
							resources: [
								{
									type: "github_repository",
									url: payload.repository,
									mount_path: "/workspace/repository",
									access: payload.mode === "pr" ? "read_write" : "read_only",
									...(payload.checkout ? { checkout: payload.checkout } : {}),
									...(payload.credential ? { authorization_token: payload.credential } : {}),
								},
							],
							initial_events: [
								{
									type: "user.message",
									content: [
										{
											type: "text",
											text: `In /workspace/repository, stay on the prepared task branch. If the clone failed, stop and explain. Commit your changes in a linear history and run relevant tests. ${instruction} Summarize the result. If you ran tests, report Tests: passed or Tests: failed on its own line.\n\n${payload.task}`,
										},
									],
								},
							],
						},
						headers["idempotency-key"],
						payload.mode,
						payload.source_task,
					)
					if (HttpServerResponse.isHttpServerResponse(opened)) {
						return opened
					}
					return yield* taskStatus(opened.id)
				}).pipe(handled),
			)
			.handle("taskStatus", ({ params }) => taskStatus(params.session_id).pipe(handled))
			.handle("taskArtifacts", ({ params, query }) =>
				Effect.gen(function* () {
					const { files } = yield* taskOf(params.session_id)
					const ids = files.flatMap(({ kind, file }) => (kind === query.kind ? [file.file_id] : []))
					const saved = yield* savedFiles(yield* CurrentWorkspace, params.session_id, ids)
					return { data: ids.flatMap((id) => saved.get(id) ?? []) }
				}).pipe(handled),
			)
			.handle("create", ({ payload, headers }) =>
				// The link connect makes saves a credential in a vault, so it needs that scope too.
				(payload.connect === undefined ? Effect.void : requireScope("vaults:write")).pipe(
					Effect.andThen(requireMountScopes(payload.resources ?? [])),
					Effect.andThen(createSession(payload, headers["idempotency-key"]).pipe(handled)),
				),
			)
			.handle("list", ({ query, request }) =>
				Effect.gen(function* () {
					if (Option.getOrUndefined(HttpServerRequest.toURL(request))?.searchParams.has("actor")) {
						return yield* reject(
							400,
							"A session can have several actors. Use /v1/runs?actor= to list one person's runs.",
						)
					}
					const workspaceId = yield* CurrentWorkspace
					if (query.agent_version !== undefined && query.agent_id === undefined) {
						return yield* reject(400, "Specify agent_id when filtering by agent_version.")
					}
					if (query.key !== undefined) {
						const { key, include_archived, limit: _limit, order: _order, ...others } = query
						if (Object.keys(others).length > 0) {
							return yield* reject(
								400,
								`key cannot be combined with ${Object.keys(others).join(", ")}.`,
							)
						}
						const keyed = yield* keyedSession(key, workspaceId, slotOf).pipe(
							Effect.catchTag("KeyGenerationsExhausted", () => Effect.succeed(null)),
						)
						const shown =
							keyed === null
								? null
								: keyed.slot === "live"
									? keyed.id
									: include_archived === true
										? keyed.archived
										: null
						return {
							data: shown === null ? [] : [yield* retrieve(shown)],
							next_page: null,
							prev_page: null,
						}
					}
					const pagination = parseSessionPage(query)
					if (Result.isFailure(pagination)) {
						return yield* reject(400, pagination.failure)
					}
					const title = listingSearchKey(query.title ?? "")
					const filters = {
						workspace_id: workspaceId,
						...pagination.success.dates,
						...(query.agent_id === undefined ? {} : { agent_id: query.agent_id }),
						...(query.agent_version === undefined ? {} : { agent_version: query.agent_version }),
						...(title === "" ? {} : { title_contains: title }),
						...(query.automation_id === undefined ? {} : { deployment_id: query.automation_id }),
						...(query.vault_id === undefined ? {} : { vault_id: query.vault_id }),
						...(query.memory_store_id === undefined
							? {}
							: { memory_store_id: query.memory_store_id }),
						...(query.statuses === undefined ? {} : { statuses: query.statuses }),
						...(query.requires_action === undefined
							? {}
							: { requires_action: query.requires_action }),
						...(query.include_archived === true ? { include_archived: true } : {}),
					}
					const wanted = (query.metadata ?? []).map((pair) => {
						const at = pair.indexOf("=")
						return [pair.slice(0, at), pair.slice(at + 1)] as const
					})
					const pinned = yield* Cache.make({
						capacity: LIST_PAGE_MAX,
						lookup: (key: string) =>
							resolvePinnedAgent(
								key.slice(key.indexOf(":") + 1),
								Number(key.slice(0, key.indexOf(":"))),
								workspaceId,
							),
					})
					return yield* readSessionPage(pagination.success, (window) =>
						list.scan(
							"session",
							{ ...filters, ...window },
							(id) =>
								retrieve(SessionId.make(id), (agentId, version) =>
									Cache.get(pinned, `${version}:${agentId}`),
								),
							(resource) =>
								(title === "" || listingSearchKey(resource.title ?? "").includes(title)) &&
								(query.agent_version === undefined ||
									resource.agent.version === query.agent_version) &&
								(query.statuses?.includes(resource.status) ?? true) &&
								(query.requires_action === undefined ||
									query.requires_action === resource.requires_action) &&
								wanted.every(([key, value]) => resource.metadata[key] === value),
						),
					)
				}).pipe(handled),
			)
			.handle("get", ({ params }) =>
				Effect.gen(function* () {
					const view = yield* retrieve(params.session_id)
					const read = Option.getOrUndefined(workspaces)?.machineStatus
					const { services, machine, working } =
						view.turn === 0 || read === undefined
							? NO_MACHINE
							: yield* read(params.session_id).pipe(Effect.orElseSucceed(() => UNREAD_MACHINE))
					return {
						...view,
						...(services.length === 0 ? {} : { services }),
						...(machine === null
							? {}
							: {
									machine:
										machine.state === "asleep" || machine.state === "unreadable"
											? machine
											: machine.state === "unknown"
												? {
														state: machine.state,
														runner_seen_at:
															machine.seenAt === null ? null : DateTime.makeUnsafe(machine.seenAt),
													}
												: {
														state: machine.state,
														reason: machine.reason,
														sleeps_at:
															machine.sleepsAt === null
																? null
																: DateTime.makeUnsafe(machine.sleepsAt),
													},
								}),
						settled: !working && (yield* settledSession(view)),
					}
				}).pipe(handled),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const sessionId = params.session_id
					const current = yield* existing(sessionId)
					if (current.status === "terminated") {
						return yield* rejectEnded(sessionId, current)
					}
					if (
						payload.metadata !== undefined &&
						payload.metadata !== null &&
						SUBAGENT_PARENT_KEY in payload.metadata
					) {
						return yield* rejectParentKey
					}
					const parentSessionId = resourceMetadataFields(current.metadata).metadata[
						SUBAGENT_PARENT_KEY
					]
					const metadata =
						payload.metadata === undefined
							? undefined
							: payload.metadata === null && parentSessionId !== undefined
								? yield* applyMetadataPatch(undefined, { [SUBAGENT_PARENT_KEY]: parentSessionId })
								: yield* applyMetadataPatch(current.metadata, payload.metadata)
					const movesTo =
						payload.agent_version === current.agent_version ? undefined : payload.agent_version
					const stub = sessions.forSession(sessionId)
					const settings: SessionSettings = {
						patch: {
							...(payload.title === undefined ? {} : { title: payload.title }),
							...(metadata === undefined || metadata === current.metadata
								? {}
								: { metadata_json: metadata }),
							...(payload.model_spend_limit_micro_usd === undefined
								? {}
								: {
										model_spend_limit_json:
											payload.model_spend_limit_micro_usd === null
												? null
												: JSON.stringify({ micro_usd: payload.model_spend_limit_micro_usd }),
									}),
						},
						context:
							payload.model_spend_limit_micro_usd === undefined
								? {}
								: { model_spend_limit_micro_usd: payload.model_spend_limit_micro_usd },
					}
					const outcome =
						movesTo === undefined
							? undefined
							: yield* moveToVersion(current, movesTo, payload, settings)
					const latest =
						outcome?.type === "superseded" || outcome?.type === "busy"
							? yield* existing(sessionId)
							: current
					// Another request can have made the same move first. Then only the settings are left to change.
					const moved =
						outcome === undefined || latest.agent_version === movesTo
							? undefined
							: yield* requireMoved(current, outcome)
					if (moved === undefined) {
						const configuration = yield* reconfigure(latest, payload)
						const { patch, context } =
							configuration === undefined ? settings : withConfiguration(settings, configuration)
						yield* Object.keys(context).length === 0
							? stub.patchDetails(patch)
							: stub.patchSettings(patch, context)
					}
					if (moved === undefined && payload.agent_version !== undefined) {
						yield* listVersion(sessionId)
					}
					if (payload.model_spend_limit_micro_usd !== undefined) {
						yield* stub.applyAction({
							type: "set_spend_limit",
							limitMicroUsd:
								payload.model_spend_limit_micro_usd === null
									? undefined
									: payload.model_spend_limit_micro_usd,
						})
					}
					if (payload.title !== undefined) {
						const nowMs = yield* Clock.currentTimeMillis
						yield* tenants
							.forTenant(current.workspace_id)
							.recordListingRows(
								[
									makeListingRow(
										"session",
										sessionId,
										current.workspace_id,
										DateTime.toEpochMillis(current.created_at),
										LISTED,
										{
											agent_id: current.agent_id,
											session_agent_version: moved?.version ?? latest.agent_version,
											session_title_search: listingSearchKey(payload.title ?? ""),
											session_status: latest.status,
											session_status_seq: nowMs,
											session_requires_action: latest.requires_action ? 1 : 0,
										},
									),
								],
								[],
							)
							.pipe(Effect.ignore)
					}
					const updated = yield* existing(sessionId)
					const agent = yield* resolvePinnedAgent(
						updated.agent_id,
						updated.agent_version,
						updated.workspace_id,
					)
					const view = yield* sessionView(updated, agent)
					return moved === undefined ? view : { ...view, removed_resources: moved.removed }
				}).pipe(handled),
			)
			.handle("selectRuntime", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const model = normalizeAgentModel(payload.model)
					const sessionId = params.session_id
					const current = yield* existing(sessionId)
					const agent = yield* agentOfSession(current)
					yield* checkRuntime(DEFAULT_AGENT_HARNESS, model.id, agent, workspaceId)
					const selection = yield* sessions.forSession(sessionId).selectRuntime({
						harness: DEFAULT_AGENT_HARNESS,
						model,
					})
					if (selection === "terminated") {
						return yield* rejectEnded(sessionId, yield* runner.getSession(sessionId, workspaceId))
					}
					if (selection !== "selected") {
						return yield* reject(409, `Session ${sessionId} ${RUNTIME_REFUSALS[selection]}`)
					}
					return yield* sessionView(yield* existing(sessionId), agent)
				}).pipe(handled),
			)
			.handle("listCommands", ({ params }) =>
				Effect.gen(function* () {
					const session = yield* existing(params.session_id)
					const path = `/v1/sessions/${session.id}`
					return {
						commands: [
							{
								kind: "builtin",
								name: "compact",
								description: "Summarize older messages and keep recent ones in context.",
								route: `${path}/compact`,
							},
							{
								kind: "builtin",
								name: "reset_context",
								description: "Start a new context while keeping the session history.",
								route: `${path}/reset-context`,
							},
							...session.resources
								.filter((resource) => resource.type === "skill")
								.map(({ name, description }) => ({ kind: "skill" as const, name, description })),
						],
					} as const
				}).pipe(handled),
			)
			.handle("compact", ({ params, payload, headers }) =>
				Effect.gen(function* () {
					const key = headers["idempotency-key"]
					return yield* changeContext(
						params.session_id,
						{
							_tag: "Compact",
							...(payload.instructions === undefined ? {} : { instructions: payload.instructions }),
						},
						key === undefined
							? undefined
							: {
									key_hash: yield* sha256Json(digest, ["compact-key", params.session_id, key]),
									fingerprint: yield* canonicalJsonDigest(digest, payload),
								},
					)
				}).pipe(handled),
			)
			.handle("resetContext", ({ params, payload }) =>
				changeContext(params.session_id, {
					_tag: "Reset",
					...(payload.summary === undefined ? {} : { summary: payload.summary }),
				}).pipe(handled),
			)
			.handle("archive", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const result = yield* archiveWithSubagents(
						sessions,
						runner.archiveSession,
						params.session_id,
						workspaceId,
					)
					if (result === null) {
						return yield* reject(404, `Session ${params.session_id} not found.`, {
							resource_id: params.session_id,
						})
					}
					const agent = yield* resolvePinnedAgent(
						result.agent_id,
						result.agent_version,
						workspaceId,
					)
					return yield* sessionView(result, agent)
				}).pipe(handled),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.session_id
					const { status } = yield* existing(id)
					const session = { id, running: status === "running" }
					if (!(yield* deleteWithSubagents(sessions, runner, session, workspaceId))) {
						return yield* reject(404, `Session ${id} not found.`, { resource_id: id })
					}
					return { id, type: "session_deleted" as const }
				}).pipe(handled),
			)
			.handle("getOutputs", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const sessionId = params.session_id
					yield* existing(sessionId)
					const latestPage = yield* sessions
						.forSession(sessionId)
						.listSessionOutputs({ order: "desc", limit: 20 })
					const record = latestPage.data[0]
					if (record === undefined) {
						return {
							type: "session_outputs" as const,
							session_id: sessionId,
							turn: 0,
							status: "none" as const,
							reason: null,
							files: [],
							skipped: [],
							recorded_at: null,
						}
					}
					const rawSkipped = decodeSkippedOutputs(record.skipped_json)
					const sentinel = rawSkipped.find((entry) => entry.path === "*")
					const isSkippedTurn = sentinel !== undefined
					const filesRecord = isSkippedTurn
						? latestPage.data
								.slice(1)
								.find((row) => !decodeSkippedOutputs(row.skipped_json).some((e) => e.path === "*"))
						: record
					const ids =
						filesRecord === undefined
							? []
							: decodeSavedOutputs(filesRecord.saved_json).map(({ file_id }) => file_id)
					const saved = yield* savedFiles(workspaceId, sessionId, ids)
					const skipped = rawSkipped.filter((entry) => entry.path !== "*")
					return {
						type: "session_outputs" as const,
						session_id: sessionId,
						turn: record.turn,
						status: isSkippedTurn ? ("skipped" as const) : ("saved" as const),
						reason: isSkippedTurn ? sentinel.reason : null,
						files: ids.flatMap((id) => saved.get(id) ?? []),
						skipped,
						recorded_at: record.turn === 0 ? null : DateTime.makeUnsafe(record.saved_at),
					}
				}).pipe(handled),
			)
			.handle("getUsage", ({ params }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					const summary = yield* sessions.forSession(params.session_id).getUsageSummary()
					return sessionUsageResource(params.session_id, summary)
				}).pipe(handled),
			)
			.handle("listUsageRequests", ({ params, query }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					const page = yield* sessions.forSession(params.session_id).listModelRequests({
						...(query.page === undefined ? {} : { after: Number(query.page) }),
						limit: query.limit ?? DEFAULT_MODEL_USAGE_PAGE_SIZE,
						order: query.order ?? "asc",
					})
					const data = page.data.map((item) => modelUsageResource(params.session_id, item))
					return listPage(data, page.next_cursor)
				}).pipe(handled),
			)
			.handle("getTurnTrace", ({ params }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					const session = sessions.forSession(params.session_id)
					const trace = yield* readTurnTrace(digest, session, params.session_id, params.turn)
					if (trace === null) {
						return yield* reject(404, `Session ${params.session_id} has no turn ${params.turn}.`)
					}
					return trace
				}).pipe(handled),
			)
			.handle("listOutputHistory", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const sessionId = params.session_id
					yield* existing(sessionId)
					const page = yield* sessions.forSession(sessionId).listSessionOutputs({
						...(query.page === undefined ? {} : { after_turn: Number(query.page) }),
						limit: query.limit ?? MAX_OUTPUT_HISTORY_PAGE_SIZE,
						order: query.order ?? "asc",
					})
					const captures = page.data.map((record) => ({
						...record,
						ids: decodeSavedOutputs(record.saved_json).map(({ file_id }) => file_id),
					}))
					const saved = yield* savedFiles(
						workspaceId,
						sessionId,
						captures.flatMap(({ ids }) => ids),
					)
					const { data, lastHandled, firstOmitted } = yield* hydratePage(captures, (record) =>
						Effect.sync(() => {
							const rawSkipped = decodeSkippedOutputs(record.skipped_json)
							const sentinel = rawSkipped.find((entry) => entry.path === "*")
							const isSkippedTurn = sentinel !== undefined
							return {
								type: "session_output_capture" as const,
								session_id: sessionId,
								turn: record.turn,
								status: isSkippedTurn ? ("skipped" as const) : ("saved" as const),
								reason: isSkippedTurn ? sentinel.reason : null,
								files: record.ids.flatMap((id) => saved.get(id) ?? []),
								skipped: rawSkipped.filter((entry) => entry.path !== "*"),
								recorded_at: DateTime.makeUnsafe(record.saved_at),
							}
						}),
					)
					return listPage(
						data,
						firstOmitted === undefined
							? page.next_cursor
							: lastHandled !== undefined
								? String(lastHandled.turn)
								: page.next_cursor,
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
					const data = yield* resourcesView(resources.slice(start, end), session)
					return listPage(data, end < resources.length ? (data.at(-1)?.id ?? null) : null)
				}).pipe(handled),
			)
			.handle("getResource", ({ params }) =>
				Effect.gen(function* () {
					const { session, resource } = yield* existingResource(
						params.session_id,
						params.resource_id,
					)
					const [item] = yield* resourcesView([resource], session)
					return yield* present(Option.fromNullishOr(item), 404, "Resource not found.")
				}).pipe(handled),
			)
			.handle("addResource", ({ params, payload }) =>
				Effect.gen(function* () {
					const sessionId = params.session_id
					const session = yield* existing(sessionId)
					if (session.status === "terminated") {
						return yield* rejectEnded(sessionId, session)
					}
					const resource = yield* mountFile(session, payload)
					const updated = yield* existing(sessionId)
					const [item] = yield* resourcesView(
						updated.resources.filter(({ id }) => id === resource.id),
						updated,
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
						return yield* reject(
							400,
							"Only files can be removed from a session that exists. For other repositories, another checkout or other resources, start a new session.",
						)
					}
					if (session.status === "terminated") {
						return yield* rejectEnded(session.id, session)
					}
					yield* sessions.forSession(session.id).changeMount({ type: "remove", id: resource.id })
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
						return yield* rejectEnded(session.id, session)
					}
					yield* storeToken(
						session.id,
						resource.id,
						Redacted.make(payload.authorization_token),
						true,
					)
					const after = yield* existing(session.id)
					if (after.status === "terminated") {
						return yield* rejectEnded(session.id, after)
					}
					const [item] = yield* resourcesView([resource], after)
					return yield* present(Option.fromNullishOr(item), 404, "Resource not found.")
				}).pipe(handled),
			)
			.handle("sendEvents", ({ params, headers, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.session_id
					const session = yield* existing(id)
					const idempotencyKey = headers["idempotency-key"]
					const seenEventIds = new Set<string>()
					const prepared: Array<
						PreparedEvent & {
							readonly eventId: ClientEventId | undefined
							readonly commandId: string
						}
					> = []
					const replayed = new Map<string, SendSessionEventReceipt>()
					const events = yield* Effect.forEach(payload.events, asTokenActor)
					for (const [index, event] of events.entries()) {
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
							prepared.push({
								type: "user.interrupt",
								...(event.actor === undefined ? {} : { actor: event.actor }),
								eventId: event.id,
								commandId,
							})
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
							if (event.result === "deny" && event.edited_input !== undefined) {
								return yield* reject(
									400,
									`events[${index}] has an edited_input but denies the call.`,
								)
							}
							const toolUseId = yield* readToolUseId(id, event.tool_use_id)
							const edited =
								event.edited_input === undefined
									? undefined
									: yield* checkEditedInput(
											sessions.forSession(id),
											gradeJson,
											id,
											toolUseId,
											event.edited_input,
											index,
										)
							prepared.push({
								type: "user.tool_confirmation",
								eventId: event.id,
								...(event.actor === undefined ? {} : { actor: event.actor }),
								commandId,
								tool_use_id: toolUseId,
								result: event.result,
								deny_message: event.deny_message ?? "",
								...(edited === undefined ? {} : { edited_input: edited }),
							})
							continue
						}
						if (event.type === "user.answer") {
							const toolUseId = yield* readToolUseId(id, event.question_id)
							const stub = sessions.forSession(id)
							const asked = yield* stub.getToolConfirmation(toolConfirmationId(id, toolUseId))
							// A retry can arrive after the answer closed the question. The receipt checks below still match the payload.
							const retry =
								asked?.status === "returned" &&
								(event.id !== undefined || idempotencyKey !== undefined) &&
								(yield* stub.getRunForEvent(submittedSessionEventId(id, commandId)))?.turn ===
									asked.turn
							const question =
								asked === null ||
								asked.tool_name !== ASK_USER_TOOL ||
								asked.kind !== "custom_tool" ||
								(asked.status !== "pending" && !retry)
									? undefined
									: Option.getOrUndefined(decodeAskUserInput(asked.input_json))
							if (question === undefined) {
								return yield* reject(
									409,
									`events[${index}] answers ${event.question_id}, which is not an open question.`,
								)
							}
							const answer = {
								selection: event.selection,
								...(event.text === undefined ? {} : { text: event.text }),
							}
							const fault = askUserAnswerFault(question, answer)
							if (fault !== undefined) {
								return yield* reject(400, `events[${index}]: ${fault}`)
							}
							prepared.push({
								type: "user.custom_tool_result",
								eventId: event.id,
								...(event.actor === undefined ? {} : { actor: event.actor }),
								commandId,
								custom_tool_use_id: toolUseId,
								content: [{ type: "text", text: JSON.stringify(answer) }],
								is_error: false,
								source: "user.answer",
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
								requireSessionImageInput(id, "custom_tool_result", session),
								[id, commandId],
								workspaceId,
							)
							const content = yield* Schema.decodeEffect(ToolResultContent)([
								...split.text,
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
								...(event.actor === undefined ? {} : { actor: event.actor }),
								commandId,
								custom_tool_use_id: yield* readToolUseId(id, event.custom_tool_use_id),
								content,
								is_error: event.is_error === true,
								source: "user.custom_tool_result",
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
							requireSessionImageInput(id, "user_message", session),
							[id, commandId],
							workspaceId,
						)
						const now = yield* Clock.currentTimeMillis
						const item = {
							type: event.type,
							eventId: event.id,
							commandId,
							content,
							...(images.length === 0 ? {} : { images }),
							...(event.actor === undefined ? {} : { actor: event.actor }),
							...(event.traceparent === undefined ? {} : { traceparent: event.traceparent }),
							...(event.while_running === undefined ? {} : { while_running: event.while_running }),
							...(event.admission === undefined ? {} : { admission: event.admission }),
							...(event.repeat === undefined
								? {}
								: { repeat: yield* checkRepeat({ ...event, repeat: event.repeat }, index) }),
							...(event.scheduled_for === undefined
								? {}
								: { scheduled_for: yield* scheduledTime(event.scheduled_for, index, now) }),
						} as const
						// A failed batch must not reserve a key or dispatch earlier events.
						if (item.scheduled_for !== undefined && item.scheduled_for <= now) {
							if (item.eventId === undefined && idempotencyKey === undefined) {
								return yield* invalidSchedule(index)
							}
							const saved = yield* sessions.forSession(id).readIdempotency(commandId)
							if (saved === null) {
								return yield* invalidSchedule(index)
							}
							if (saved.fingerprint !== (yield* eventBatchFingerprint(digest, [item]))) {
								return yield* item.eventId === undefined ? reusedKey : reusedEventId
							}
							const receipt = decodeSendReceipt(saved.result_json)
							if (receipt === null) {
								return yield* invalidSchedule(index)
							}
							replayed.set(commandId, receipt)
						}
						prepared.push(item)
					}

					yield* checkQueuedImages(
						id,
						prepared.flatMap((item) => (item.type === "user.message" ? [item] : [])),
						workspaceId,
						session,
					)

					const stub = sessions.forSession(id)
					if (prepared.some((item) => item.type === "user.message" && item.repeat !== undefined)) {
						// A session object of v0.0.9 would drop `repeat` and send the message once. It lacks this
						// method, so asking it first ends the request with a retry before anything is stored.
						yield* stub.resultTakenBy(0)
					}
					if (idempotencyKey !== undefined) {
						const fingerprint = yield* eventBatchFingerprint(digest, prepared)
						const batchKeyHash = yield* idempotentCommandId(digest, "batch", [id, idempotencyKey])
						const claim = yield* stub.claimIdempotency({
							key_hash: batchKeyHash,
							fingerprint,
							result_json: "{}",
						})
						if (claim.status === "conflict") {
							return yield* reusedKey
						}
					}

					const accepted: Array<SendSessionEventReceipt> = []
					for (const [index, item] of prepared.entries()) {
						const replay = replayed.get(item.commandId)
						if (replay !== undefined) {
							accepted.push(replay)
							continue
						}
						const eventId = submittedSessionEventId(id, item.commandId)
						const eventConflict =
							item.eventId === undefined && idempotencyKey !== undefined ? reusedKey : reusedEventId

						const dispatchEvent = Effect.fnUntraced(function* (): Effect.fn.Return<
							SendSessionEventReceipt,
							ReturnType<typeof apiError>
						> {
							let claimedFingerprint: string | undefined
							if (item.eventId !== undefined || idempotencyKey !== undefined) {
								const fingerprint = yield* eventBatchFingerprint(digest, [item])
								const claim = yield* stub.claimIdempotency({
									key_hash: item.commandId,
									fingerprint,
									result_json: "{}",
								})
								if (claim.status === "conflict") {
									return yield* eventConflict
								}
								if (claim.status === "reused" && claim.result_json !== "{}") {
									const cached = decodeSendReceipt(claim.result_json)
									if (cached !== null) {
										return cached
									}
								}
								claimedFingerprint = fingerprint
							}

							const persistReceipt = (receipt: SendSessionEventReceipt) =>
								claimedFingerprint === undefined
									? Effect.succeed(receipt)
									: stub
											.claimIdempotency({
												key_hash: item.commandId,
												fingerprint: claimedFingerprint,
												result_json: encodeSendReceipt(receipt),
											})
											.pipe(Effect.as(receipt))

							if (item.type === "system.message") {
								const res = yield* runner.sendSystemMessage({
									session_id: id,
									workspace_id: workspaceId,
									text: item.content.map((b) => b.text).join("\n"),
									blocks: item.content,
									event_id: eventId,
								})
								if (res.status === "not_found") {
									return yield* reject(404, `Session ${id} not found.`, { resource_id: id })
								}
								if (res.status === "terminated") {
									return yield* rejectEnded(id, yield* runner.getSession(id, workspaceId))
								}
								if (res.status === "awaiting_action") {
									return yield* reject(409, `Session ${id} is awaiting an action.`, {
										code: ERROR_CODES.sessionAwaitingAction,
									})
								}
								if (res.status === "context_full") {
									return yield* reject(
										400,
										`Session ${id} system context exceeds ${MAX_AGENT_SYSTEM_LENGTH} characters.`,
									)
								}
								if (res.event.type !== "system.message") {
									return yield* eventConflict
								}
								return yield* persistReceipt({
									type: "system.message" as const,
									id: eventId,
									content: item.content,
									processed_at: DateTime.makeUnsafe(res.event.createdAt),
								})
							}

							if (item.type === "user.tool_confirmation") {
								const res = yield* runner.answerToolConfirmation({
									...(item.actor === undefined ? {} : { actor: item.actor }),
									session_id: id,
									workspace_id: workspaceId,
									tool_use_id: item.tool_use_id,
									allow: item.result === "allow",
									deny_message: item.deny_message === "" ? null : item.deny_message,
									...(item.edited_input === undefined ? {} : { edited_input: item.edited_input }),
									event_id: eventId,
								})
								if (res.status === "not_found") {
									return yield* reject(404, `Session ${id} not found.`, { resource_id: id })
								}
								if (res.status === "terminated") {
									return yield* rejectEnded(id, yield* runner.getSession(id, workspaceId))
								}
								if (res.status === "not_pending") {
									return yield* rejectNotWaiting(id, item.tool_use_id, res.answered)
								}
								return yield* persistReceipt({
									type: "user.tool_confirmation" as const,
									...(item.actor === undefined ? {} : { actor: item.actor }),
									id: eventId,
									processed_at: DateTime.makeUnsafe(res.event.createdAt),
									tool_use_id: toolUseEventId(id, item.tool_use_id),
									result: item.result,
									...(item.deny_message === "" ? {} : { deny_message: item.deny_message }),
									...(item.edited_input === undefined ? {} : { edited_input: item.edited_input }),
								})
							}

							if (item.type === "user.custom_tool_result") {
								const textBlocks = item.content.filter((b): b is TextBlock => b.type === "text")
								const imgBlocks = item.content.flatMap((b) =>
									b.type === "image" ? [{ file_id: b.file_id, media_type: b.media_type }] : [],
								)
								const res = yield* runner.returnCustomToolResult({
									...(item.actor === undefined ? {} : { actor: item.actor }),
									session_id: id,
									workspace_id: workspaceId,
									tool_use_id: item.custom_tool_use_id,
									text: textBlocks.map((b) => b.text).join("\n"),
									content: item.content,
									...(imgBlocks.length > 0 ? { images: imgBlocks } : {}),
									is_error: item.is_error,
									event_id: eventId,
									source: item.source,
								})
								if (res.status === "not_found") {
									return yield* reject(404, `Session ${id} not found.`, { resource_id: id })
								}
								if (res.status === "terminated") {
									return yield* rejectEnded(id, yield* runner.getSession(id, workspaceId))
								}
								if (res.status === "not_pending") {
									return yield* rejectNotWaiting(id, item.custom_tool_use_id)
								}
								if (res.status === "question") {
									return yield* reject(
										400,
										`${toolUseEventId(id, item.custom_tool_use_id)} is a question: answer it with user.answer and the picked values, so the answer is checked against the question.`,
									)
								}
								return yield* persistReceipt({
									type: "user.custom_tool_result" as const,
									...(item.actor === undefined ? {} : { actor: item.actor }),
									id: eventId,
									processed_at: DateTime.makeUnsafe(res.event.createdAt),
									custom_tool_use_id: toolUseEventId(id, item.custom_tool_use_id),
									content: item.content,
									...(item.is_error ? { is_error: true } : {}),
								})
							}

							if (item.type === "user.interrupt") {
								const res = yield* runner.sendUserInterrupt({
									session_id: id,
									workspace_id: workspaceId,
									event_id: eventId,
									...(item.actor === undefined ? {} : { actor: item.actor }),
								})
								if (res.status === "not_found") {
									return yield* reject(404, `Session ${id} not found.`, { resource_id: id })
								}
								if (res.status === "terminated") {
									return yield* rejectEnded(id, yield* runner.getSession(id, workspaceId))
								}
								return yield* persistReceipt({
									type: "user.interrupt" as const,
									...(item.actor === undefined ? {} : { actor: item.actor }),
									id: eventId,
									processed_at: null,
								})
							}

							const heldUntil =
								item.repeat === undefined
									? item.scheduled_for
									: upcomingOccurrences(
											item.repeat.expression,
											item.repeat.timezone,
											yield* Clock.currentTimeMillis,
											1,
										)[0]
							if (heldUntil !== undefined) {
								const held = yield* stub.scheduleUserMessage({
									input_id: eventId,
									text: item.content.map((b) => b.text).join("\n"),
									blocks: item.content,
									images: item.images ?? [],
									scheduled_for_ms: heldUntil,
									repeat: item.repeat,
									...(item.actor === undefined ? {} : { actor: item.actor }),
									...(item.traceparent === undefined ? {} : { traceparent: item.traceparent }),
								})
								if (held.status === "not_found") {
									return yield* reject(404, `Session ${id} not found.`)
								}
								if (held.status === "archived") {
									return yield* rejectEnded(id, yield* runner.getSession(id, workspaceId))
								}
								if (held.status === "conflict") {
									return yield* eventConflict
								}
								if (held.status === "dropped") {
									return yield* reject(409, DROPPED_MESSAGE, {
										code: ERROR_CODES.admissionTimeout,
									})
								}
								if (held.status === "full") {
									return yield* reject(
										429,
										`Session ${id} has ${held.count} messages scheduled, the most it may hold (${MAX_SCHEDULED_USER_MESSAGES}). Cancel one or wait for one to be sent.`,
									)
								}
								return yield* persistReceipt({
									type: "user.message" as const,
									id: eventId,
									processed_at: null,
									turn: null,
									queued: true,
									content: messageBlocks(item.content, item.images),
									scheduled_for: DateTime.makeUnsafe(heldUntil),
									...(item.repeat === undefined ? {} : { repeat: item.repeat }),
									...queueFields(null),
								})
							}
							const res = yield* runner.sendUserMessage({
								...(yield* sessionTokenSteering),
								session_id: id,
								workspace_id: workspaceId,
								text: item.content.map((b) => b.text).join("\n"),
								blocks: item.content,
								...(item.images === undefined ? {} : { images: item.images }),
								...(item.actor === undefined ? {} : { actor: item.actor }),
								...(item.traceparent === undefined ? {} : { traceparent: item.traceparent }),
								event_id: eventId,
								...(item.while_running === undefined ? {} : { while_running: item.while_running }),
								admission: item.admission ?? "workspace_default",
							})
							if (res.status === "not_found") {
								return yield* reject(404, `Session ${id} not found.`, { resource_id: id })
							}
							if (res.status === "terminated") {
								return yield* rejectEnded(id, yield* runner.getSession(id, workspaceId))
							}
							if (res.status === "workspace_paused") {
								return yield* rejectWorkspacePaused(workspaceId)
							}
							if (res.status === "concurrency_limited") {
								return yield* rejectConcurrencyLimited(workspaceId, res.limit)
							}
							if (res.status === "queue_full") {
								if (res.awaiting_action === true) {
									return yield* reject(409, `Session ${id} is awaiting an action.`, {
										code: ERROR_CODES.sessionAwaitingAction,
									})
								}
								return yield* rejectQueueFull(id, res.queue_length)
							}
							if (res.event.type !== "user.message") {
								return yield* eventConflict
							}
							// A dropped message stays in the log at turn 0, which no run has.
							if (res.turn === 0) {
								return yield* reject(409, DROPPED_MESSAGE, {
									code: ERROR_CODES.admissionTimeout,
								})
							}
							return yield* persistReceipt({
								type: "user.message" as const,
								id: eventId,
								processed_at: null,
								turn: res.turn,
								queued: !res.started,
								content: messageBlocks(item.content, item.images),
								scheduled_for: null,
								...(res.queue === undefined ? {} : queueFields(res.queue)),
							})
						})

						const outcome = yield* settled(dispatchEvent())
						if (outcome._tag === "Failure") {
							const { confirmed, error } = outcome.failure
							const mapped = toApiError(error, yield* currentRequestId)
							const before =
								accepted.length > 0 ? { accepted: encodeAcceptedReceipts(accepted) } : {}
							const isUnconfirmed = !confirmed || statusOf(mapped) >= 500
							if (isUnconfirmed) {
								return yield* Effect.fail({ ...mapped, ...before, unconfirmed_index: index })
							}
							return yield* Effect.fail(
								accepted.length > 0 ? { ...mapped, ...before, failed_index: index } : mapped,
							)
						}
						accepted.push(outcome.success)
					}
					return { data: accepted }
				}).pipe(handled, (send) =>
					Effect.andThen(
						authorizeSessionTokenEvents(payload.events),
						Effect.andThen(checkAnswerActors(sessions, params.session_id, payload.events), send),
					),
				),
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
					const details = yield* sessions.forSession(params.session_id).getDetails()
					const turnCompletedAt =
						decodeSessionExtendedContext(details.system_context_json).turn_completed_at ?? {}
					const page = yield* sessions.forSession(params.session_id).listEvents({
						...(after === undefined ? {} : { afterSeq: after }),
						limit: query.limit ?? 50,
						order: query.order ?? "asc",
						...(types.length === 0 ? {} : { types }),
					})
					const startEventIds = yield* pageStartEventIds(params.session_id, page.data)
					const readEvent = (row: SessionEventRow) =>
						Effect.gen(function* () {
							const startEventId = yield* hydrateStartEventId(params.session_id, row, startEventIds)
							const completedMs =
								row.type === "user.message" || row.type === "user.interrupt"
									? turnCompletedAt[String(row.turn)]
									: undefined
							const completedAt =
								completedMs === undefined ? null : DateTime.makeUnsafe(completedMs)
							const stored = serializeStoredEventRow(
								params.session_id,
								row,
								completedAt,
								startEventId,
							)
							const serialized = query.include === undefined ? stored : withThinking(stored, row)
							yield* noteUnreadable(params.session_id, serialized)
							if (!hasBounds) {
								return serialized
							}
							if (serialized.processed_at === null) {
								return null
							}
							const processed = DateTime.toEpochMillis(serialized.processed_at)
							return processed > afterExclusive &&
								processed >= afterInclusive &&
								processed < beforeExclusive &&
								processed <= beforeInclusive
								? serialized
								: null
						})
					const { data, lastHandled, firstOmitted } = yield* hydratePage(
						page.data,
						readEvent,
						historyDataBytes,
					)
					const nextCursor =
						firstOmitted === undefined ? page.nextAfterSeq : (lastHandled?.seq ?? page.nextAfterSeq)
					return listPage(data, nextCursor)
				}).pipe(handled),
			)
			.handle("createToken", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					yield* existing(params.session_id)
					const nowMs = yield* Clock.currentTimeMillis
					// never issued before its session's tokens were last revoked, so a new one is never refused
					const notBefore = yield* tenants
						.forTenant(workspaceId)
						.sessionTokensNotBefore(params.session_id)
					const iat = Math.max(Math.floor(nowMs / 1000), notBefore ?? 0)
					const ttl = payload.ttl_seconds ?? 3600
					const maker = yield* CallerSignIn
					// It ends with the sign-in it was made in, so the answer does not promise more.
					const exp = Math.min(iat + ttl, Math.floor((maker?.expiresAt ?? Infinity) / 1000))
					const scopes: ReadonlyArray<SessionTokenScope> = payload.scopes ?? [
						"events:read",
						"events:write",
						"actions:respond",
					]
					const keys = Option.isNone(tokenSigning) ? [] : yield* tokenSigning.value("session")
					if (keys.length === 0) {
						yield* Effect.logError("Session token signing is not configured.")
						return yield* reject(500, "Session token signing is not configured.")
					}
					const memberId = yield* ActingMember
					const token = yield* Effect.promise(() =>
						mintSessionToken(
							{
								tenantId: workspaceId,
								sessionId: params.session_id,
								scopes,
								...(payload.actor === undefined ? {} : { actor: payload.actor }),
								...(memberId === null ? {} : { memberId }),
								...(maker === null
									? {}
									: {
											signIn: {
												session: maker.session,
												...(maker.access === undefined ? {} : { access: maker.access }),
											},
										}),
								iat,
								exp,
							},
							keys,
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
			.handle("revokeTokens", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					yield* existing(params.session_id)
					// the next whole second: a token minted from now on is issued no earlier than it
					const cut = Math.floor((yield* Clock.currentTimeMillis) / 1000) + 1
					const notBefore = yield* tenants
						.forTenant(workspaceId)
						.cutSessionTokens(params.session_id, cut)
					return {
						type: "session_token_revocation" as const,
						session_id: params.session_id,
						not_before: DateTime.makeUnsafe(notBefore * 1000),
					}
				}).pipe(handled),
			)
			.handle("createBrowserLiveView", ({ params }) =>
				Effect.gen(function* () {
					const session = yield* existing(params.session_id)
					const view = yield* browserLiveView(
						conversationName(params.session_id, session.runtime?.generation),
					).pipe(
						Effect.catch(() =>
							reject(503, "The session's browser could not be reached. Try again."),
						),
					)
					const tab = view.tabs[0]
					if (tab === undefined) {
						return yield* reject(
							409,
							"The session has no open page to watch. The live view is available once the agent has opened one.",
						)
					}
					const nowMs = yield* Clock.currentTimeMillis
					return {
						type: "session_browser_live_view" as const,
						url: tab.url,
						expires_at: DateTime.makeUnsafe(nowMs + view.expires_in_ms),
						tabs: view.tabs.map(({ id, url, page_url, title }) => ({
							id,
							url,
							page_url: page_url ?? null,
							title: title ?? null,
						})),
					}
				}).pipe(handled),
			)
			.handle("createRun", ({ params, payload: body, headers }) =>
				Effect.gen(function* () {
					const payload = yield* asTokenActor(body)
					const workspaceId = yield* CurrentWorkspace
					yield* existing(params.session_id)
					const idempotencyKey = headers["idempotency-key"]
					const sendContent = yield* messageContent(
						[{ type: "text", text: payload.prompt }],
						false,
					).pipe(
						Effect.catch(() =>
							reject(400, `prompt must be between 1 and ${MAX_MESSAGE_TEXT_LENGTH} characters.`),
						),
					)
					if (payload.verify !== undefined && payload.while_running === "steer") {
						return yield* reject(400, "A run with verify starts its own turn: it cannot steer.")
					}
					if (
						payload.model_spend_limit_micro_usd !== undefined &&
						payload.while_running === "steer"
					) {
						return yield* reject(
							400,
							"A run with model_spend_limit_micro_usd starts its own turn: it cannot steer.",
						)
					}
					const outputSchema = payload.output_schema
					if (outputSchema !== undefined) {
						if (payload.while_running === "steer") {
							return yield* reject(
								400,
								"A run with output_schema starts its own turn: it cannot steer.",
							)
						}
						yield* checkOutputSchema(outputSchema)
					}
					let commandId: string
					if (idempotencyKey === undefined) {
						commandId = yield* randomId(random, "run")
					} else {
						commandId = yield* idempotentCommandId(digest, "run", [
							params.session_id,
							idempotencyKey,
						])
						const claim = yield* sessions.forSession(params.session_id).claimIdempotency({
							key_hash: commandId,
							fingerprint: yield* sha256Json(digest, {
								prompt: payload.prompt,
								actor: payload.actor ?? null,
								traceparent: payload.traceparent ?? null,
								while_running: payload.while_running ?? null,
								output_schema: outputSchema ?? null,
								output_schema_retries: payload.output_schema_retries ?? null,
								...(payload.verify === undefined ? {} : { verify: payload.verify }),
								...(payload.model_spend_limit_micro_usd === undefined
									? {}
									: { model_spend_limit_micro_usd: payload.model_spend_limit_micro_usd }),
							}),
							result_json: "{}",
						})
						if (claim.status === "conflict") {
							return yield* reusedKey
						}
					}
					const eventId = submittedSessionEventId(params.session_id, commandId)
					return yield* runSessionPrompt(runner, eventBus, sessions, tenants, {
						sessionId: params.session_id,
						workspaceId,
						prompt: payload.prompt,
						blocks: sendContent,
						...(payload.actor === undefined ? {} : { actor: payload.actor }),
						...(payload.traceparent === undefined ? {} : { traceparent: payload.traceparent }),
						eventId,
						...(payload.while_running === undefined ? {} : { whileRunning: payload.while_running }),
						...(payload.admission === undefined ? {} : { admission: payload.admission }),
						...(outputSchema === undefined
							? {}
							: {
									output: {
										schema: outputSchema,
										retries: payload.output_schema_retries ?? 0,
									},
								}),
						...(payload.verify === undefined ? {} : { verify: payload.verify }),
						...(payload.model_spend_limit_micro_usd === undefined
							? {}
							: { runSpendLimitMicroUsd: payload.model_spend_limit_micro_usd }),
						...(payload.wait === true ? { waitMs: payload.timeout_ms ?? 30_000 } : {}),
					})
				}).pipe(handled, (run) => Effect.andThen(authorizeSessionTokenRun(body), run)),
			)
			.handle("createStatelessRun", ({ headers, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const blocks = yield* messageContent(
						[{ type: "text", text: payload.prompt }],
						false,
					).pipe(
						Effect.catch(() =>
							reject(400, `prompt must be between 1 and ${MAX_MESSAGE_TEXT_LENGTH} characters.`),
						),
					)
					if (payload.output_schema !== undefined) {
						yield* checkOutputSchema(payload.output_schema)
					}
					const tenant = tenants.forTenant(workspaceId)
					const idempotencyKey = headers["idempotency-key"]
					const attemptId = yield* randomId(random, "runkey")
					const keyHash =
						idempotencyKey === undefined
							? undefined
							: yield* sha256Json(digest, ["run-create-key", workspaceId, idempotencyKey])
					const keyed =
						keyHash === undefined
							? undefined
							: yield* tenant.claimRun({
									key_hash: keyHash,
									fingerprint: yield* canonicalJsonDigest(digest, payload),
									attempt_id: attemptId,
								})
					if (keyed !== undefined && "error" in keyed) {
						return yield* reusedKey
					}
					if (keyed !== undefined && keyed.answer !== null) {
						return yield* keptRunAnswer(keyed.answer)
					}
					const key =
						keyHash === undefined || keyed === undefined
							? undefined
							: { key_hash: keyHash, attempt_id: keyed.attempt_id }
					const isFirst = key === undefined || key.attempt_id === attemptId
					const sessionKey = key === undefined ? undefined : `run\n${key.attempt_id}`
					const waitMs = payload.timeout_ms ?? 30_000
					const nowMs = yield* Clock.currentTimeMillis
					const archiveAt = nowMs + waitMs + RUN_END_MARGIN_MS

					const run = Effect.gen(function* () {
						const created = yield* createSession(
							{
								agent: payload.agent,
								...(payload.environment_id === undefined
									? {}
									: { environment_id: payload.environment_id }),
							},
							sessionKey,
							undefined,
							undefined,
							{
								archive_at: archiveAt,
								delete_at:
									key === undefined
										? archiveAt + RUN_END_MARGIN_MS
										: nowMs + IDEMPOTENCY_KEY_RETENTION_MS,
							},
						)
						if (HttpServerResponse.isHttpServerResponse(created)) {
							return created
						}
						const sessionId = created.id
						const answered = Effect.gen(function* () {
							const answer = withTimeoutError(
								yield* runSessionPrompt(runner, eventBus, sessions, tenants, {
									sessionId,
									workspaceId,
									prompt: payload.prompt,
									blocks,
									eventId: submittedSessionEventId(sessionId, key?.attempt_id ?? attemptId),
									admission: "reject",
									...(payload.output_schema === undefined
										? {}
										: {
												output: {
													schema: payload.output_schema,
													retries: payload.output_schema_retries ?? 0,
												},
											}),
									...(payload.model_spend_limit_micro_usd === undefined
										? {}
										: { runSpendLimitMicroUsd: payload.model_spend_limit_micro_usd }),
									waitMs,
									stopAfterWait: true,
								}),
								waitMs,
							)
							if (key === undefined) {
								return answer
							}
							const kept = yield* tenant.keepRunAnswer({
								...key,
								answer_json: encodeRunAnswer(answer),
							})
							return kept === null || kept.answer === null || kept.answer === "too_large"
								? answer
								: yield* keptRunAnswer(kept.answer)
						})
						// The session lives only as long as the request; its usage stays with the workspace. A keyed
						// request that died without an answer leaves its session to a repeat, or to the session's own end.
						return yield* Effect.onExit(answered, (exit) =>
							key === undefined || Exit.isSuccess(exit) || (isFirst && Cause.hasFails(exit.cause))
								? // The session's own timers finish what fails here; the answer is not lost to it.
									Effect.ignoreCause(
										deleteWithSubagents(
											sessions,
											runner,
											{ id: sessionId, running: !Exit.isSuccess(exit) },
											workspaceId,
										),
									)
								: Effect.void,
						)
					})
					if (key === undefined || sessionKey === undefined) {
						return yield* run
					}
					return yield* run.pipe(
						Effect.catch((error) =>
							Effect.gen(function* () {
								// Another request with the key may have answered and deleted the session while this one waited on it.
								const kept = yield* tenant.keyedRun(key.key_hash)
								if (kept !== null && kept.attempt_id === key.attempt_id && kept.answer !== null) {
									return yield* keptRunAnswer(kept.answer)
								}
								if (isFirst) {
									yield* tenant.releaseRun(key)
									return yield* Effect.fail(error)
								}
								const slot = yield* slotOf(
									SessionId.make(
										yield* keyedWorkspaceCreationId(digest, "session", sessionKey, workspaceId),
									),
								)
								return yield* slot === "free" || slot === "live"
									? Effect.fail(error)
									: reject(
											409,
											"The first request with this Idempotency-Key ended without an answer. Send the run again with another key.",
										)
							}),
						),
					)
				}).pipe(handled),
			)
			.handle("listPeople", ({ query }) =>
				Effect.gen(function* () {
					const workspace = yield* CurrentWorkspace
					const after =
						query.page === undefined
							? null
							: Option.getOrUndefined(Schema.decodeOption(Schema.StringFromBase64Url)(query.page))
					if (after === undefined || after === "") {
						return yield* reject(400, "Use the next_page of an earlier answer as page.")
					}
					const page = yield* tenants
						.forTenant(workspace)
						.listPeople(workspace, after, query.limit ?? 50)
					return {
						data: page.data.map((person) => ({
							...person,
							first_seen_at: DateTime.makeUnsafe(person.first_seen_at),
							last_seen_at: DateTime.makeUnsafe(person.last_seen_at),
						})),
						next_page: page.next_page === null ? null : Base64Url.encode(page.next_page),
					}
				}).pipe(handled),
			)
			.handle("listRunIndex", ({ query }) => listRunIndex(query).pipe(handled))
			.handle("listIssues", ({ query }) => issues.list(query).pipe(handled))
			.handle("retrieveIssue", ({ params }) => issues.retrieve(params.issue_id).pipe(handled))
			.handle("updateIssue", ({ params, payload }) =>
				issues.update(params.issue_id, payload).pipe(handled),
			)
			.handle("importHistory", ({ params, payload }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					if (payload.append && payload.cursor === undefined) {
						return yield* reject(400, "append true needs the cursor the previous call answered.")
					}
					if (!payload.append && payload.cursor !== undefined) {
						return yield* reject(400, "A cursor goes with append true only.")
					}
					if (payload.append && payload.summary !== undefined) {
						return yield* reject(400, "Send the summary with the first call, append false.")
					}
					const cursor = payload.cursor === undefined ? 0 : Number(payload.cursor)
					if (
						!Number.isSafeInteger(cursor) ||
						cursor < 0 ||
						String(cursor) !== (payload.cursor ?? "0")
					) {
						return yield* reject(400, "cursor is not one an import answered.")
					}
					const nowMs = yield* Clock.currentTimeMillis
					const late = payload.messages.findIndex(
						({ at }) => at !== undefined && DateTime.toEpochMillis(at) > nowMs,
					)
					if (late !== -1) {
						return yield* reject(400, `messages[${late}].at is in the future.`)
					}
					const atsMs = payload.messages.map(({ at }) =>
						at === undefined ? nowMs : DateTime.toEpochMillis(at),
					)
					const backwards = atsMs.findIndex(
						(atMs, index) => index > 0 && atMs < (atsMs[index - 1] ?? 0),
					)
					if (backwards !== -1) {
						return yield* reject(400, earlierThanBefore(backwards))
					}
					const fingerprint = yield* sha256Json(digest, {
						append: payload.append,
						cursor,
						summary: payload.summary ?? null,
						messages: payload.messages.map(({ role, content, at }) => ({
							role,
							content,
							at: at === undefined ? null : DateTime.toEpochMillis(at),
						})),
					})
					const result = yield* sessions.forSession(params.session_id).importHistory({
						append: payload.append,
						cursor,
						fingerprint,
						summary: payload.summary ?? null,
						messages: payload.messages.map(({ role, content }, index) => ({
							eventId: submittedSessionEventId(params.session_id, `import_${cursor + index}`),
							role,
							text: content.map(({ text }) => text).join("\n"),
							payloadJson: JSON.stringify({
								type: role === "user" ? "user.message" : "agent.message",
								content,
								imported: true,
							}),
							atMs: atsMs[index] ?? nowMs,
						})),
					})
					switch (result.status) {
						case "not_found":
							return yield* reject(404, `Session ${params.session_id} not found.`)
						case "archived":
							return yield* rejectEnded(params.session_id, yield* existing(params.session_id))
						case "has_turns":
							return yield* reject(
								409,
								`Session ${params.session_id} has already run a turn; history is imported before the first one.`,
							)
						case "contradicts":
							return yield* reject(
								409,
								"This call differs from the import already taken at its cursor. Start the import in a new session.",
							)
						case "before_previous":
							return yield* reject(400, earlierThanBefore(0))
						case "out_of_order":
							return yield* reject(
								409,
								result.imported === 0
									? "Start the import with append false."
									: `The import has ${result.imported} messages; continue with cursor ${result.imported}.`,
							)
						case "imported":
						case "repeated":
							return {
								type: "session_history_import" as const,
								session_id: params.session_id,
								imported: result.imported,
								cursor: String(result.imported),
							}
					}
				}).pipe(handled),
			)
			.handle("messageAgent", ({ headers, params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const idempotencyKey = headers["idempotency-key"]
					const created = yield* createSession(
						{
							agent: params.agent_id,
							...(payload.key === undefined ? {} : { key: payload.key }),
						},
						payload.key === undefined && idempotencyKey !== undefined
							? `message\n${idempotencyKey}`
							: undefined,
					)
					if (HttpServerResponse.isHttpServerResponse(created)) {
						return created
					}
					if (created.agent.id !== params.agent_id) {
						return yield* reject(
							409,
							`The key ${payload.key ?? ""} holds a session of another agent: ${created.id}.`,
						)
					}
					const commandId = yield* idempotencyKey === undefined
						? randomId(random, "msg")
						: idempotentCommandId(digest, "message", [created.id, idempotencyKey])
					if (idempotencyKey !== undefined) {
						const claim = yield* sessions.forSession(created.id).claimIdempotency({
							key_hash: commandId,
							fingerprint: yield* sha256Json(digest, {
								input: payload.input,
								actor: payload.actor ?? null,
							}),
							result_json: "{}",
						})
						if (claim.status === "conflict") {
							return yield* reusedKey
						}
					}
					const run = yield* runSessionPrompt(runner, eventBus, sessions, tenants, {
						sessionId: created.id,
						workspaceId,
						prompt: payload.input,
						...(payload.actor === undefined ? {} : { actor: payload.actor }),
						eventId: submittedSessionEventId(created.id, commandId),
						...(created.turn > 0
							? {}
							: {
									opened: {
										repeatWith:
											payload.key !== undefined
												? "key"
												: idempotencyKey === undefined
													? undefined
													: "Idempotency-Key",
									},
								}),
						...(payload.wait === false ? {} : { waitMs: payload.timeout_ms ?? 60_000 }),
					})
					return {
						type: "agent_message" as const,
						session_id: created.id,
						run_id: run.id,
						status: run.status,
						text: run.text,
						stop_reason:
							run.status === "completed" && run.stop_reason?.type === "end_turn"
								? null
								: run.stop_reason,
						...(run.budget_stop === undefined ? {} : { budget_stop: run.budget_stop }),
						error: run.error,
						warning: run.warning ?? null,
					}
				}).pipe(handled),
			)
			.handle("suggestEvalCases", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspaceId)
					const agent = yield* tenant.getAgentV2(params.agent_id)
					if (agent === null || agent.workspace_id !== workspaceId) {
						return yield* reject(404, `Agent ${params.agent_id} not found.`, {
							resource_id: params.agent_id,
						})
					}
					const since = (yield* Clock.currentTimeMillis) - SUGGESTION_WINDOW_MS
					const readRuns = (status: "failed" | "completed") =>
						tenant
							.listRunIndex(
								{
									workspace_id: workspaceId,
									agent_id: params.agent_id,
									status,
									finished_after_ms: since,
									without_eval_cases: true,
								},
								null,
								SUGGESTION_RUNS_READ,
							)
							.pipe(
								Effect.flatMap(({ data }) =>
									Effect.forEach(
										data.filter((row) => row.turn > 0),
										(row) =>
											sessions
												.forSession(SessionId.make(row.session_id))
												.readTurnEvents(row.turn, ["user.message", "agent.message"])
												.pipe(
													Effect.map((events) => ({
														session_id: row.session_id,
														turn: row.turn,
														error_type: row.error_type,
														exchange: turnExchange(events),
													})),
												),
										{ concurrency: 4 },
									),
								),
							)
					const cases = suggestEvalCases(yield* readRuns("failed"), yield* readRuns("completed"))
					return {
						type: "eval_suggestions" as const,
						agent_id: AgentId.make(params.agent_id),
						set:
							cases.length === 0
								? null
								: {
										name: `Suggested cases for ${agent.name}`
											.replaceAll(/\p{Cc}+/gu, " ")
											.slice(0, 200),
										cases: cases.map(({ id, input, expected }) => ({
											id,
											input,
											...(expected === null ? {} : { expected }),
										})),
										graders: [{ type: "rubric" as const, rubric: SUGGESTED_RUBRIC }],
									},
						sources: cases.map(({ id, source }) => ({
							case_id: id,
							...source,
							session_id: SessionId.make(source.session_id),
						})),
					}
				}).pipe(handled),
			)
			.handle("createEvalSet", ({ payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const stored = yield* storedEvalSet({ cases: payload.cases, graders: payload.graders })
					const row = yield* tenants.forTenant(workspaceId).createEvalSet({
						workspace_id: workspaceId,
						id: yield* randomId(random, "evset"),
						name: payload.name,
						...stored,
					})
					return yield* evalSetResource(row)
				}).pipe(handled),
			)
			.handle("listEvalSets", ({ query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const limit = query.limit ?? 50
					const split = query.page?.indexOf(":") ?? -1
					const rows = yield* tenants.forTenant(workspaceId).listEvalSets(workspaceId, {
						...(query.page === undefined || split === -1
							? {}
							: {
									after: {
										created_at: Number(query.page.slice(0, split)),
										id: query.page.slice(split + 1),
									},
								}),
						limit: limit + 1,
					})
					const page = rows.slice(0, limit)
					const last = page.at(-1)
					return listPage(
						page.map(evalSetSummary),
						rows.length > limit && last !== undefined ? `${last.created_at}:${last.id}` : null,
					)
				}).pipe(handled),
			)
			.handle("getEvalSet", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const row = yield* tenants
						.forTenant(workspaceId)
						.getEvalSet(workspaceId, params.eval_set_id, query.version)
					if (row === null) {
						return yield* evalSetNotFound(params.eval_set_id, query.version)
					}
					return yield* evalSetResource(row)
				}).pipe(handled),
			)
			.handle("updateEvalSet", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const tenant = tenants.forTenant(workspaceId)
					const id = params.eval_set_id
					const missing = () => evalSetNotFound(id)
					const prepareBody = Effect.gen(function* () {
						if (payload.cases === undefined && payload.graders === undefined) {
							return undefined
						}
						const current = yield* tenant.getEvalSet(workspaceId, id)
						if (current === null) {
							return yield* missing()
						}
						const prior = yield* evalSetBody(current)
						const merged = {
							cases: payload.cases ?? prior.cases,
							graders: payload.graders ?? prior.graders,
						}
						if (!validEvalSet(merged)) {
							return yield* reject(
								400,
								`An eval set's cases and graders are at most ${MAX_EVAL_SET_BYTES} bytes of JSON.`,
							)
						}
						return { expected_version: current.version, ...(yield* storedEvalSet(merged)) }
					})
					for (let attempt = 0; attempt < 3; attempt++) {
						const body = yield* prepareBody
						const answer: EvalSetUpdate | EvalSetRow | null = yield* tenant.updateEvalSet({
							workspace_id: workspaceId,
							id,
							...(payload.name === undefined ? {} : { name: payload.name }),
							...(body === undefined ? {} : { body }),
						})
						// An object still on the release before this one answers the row itself, or null.
						const result: EvalSetUpdate =
							answer === null
								? { status: "missing" }
								: "status" in answer
									? answer
									: { status: "saved", row: answer }
						if (result.status === "missing") {
							return yield* missing()
						}
						if (result.status === "saved") {
							return yield* evalSetResource(result.row)
						}
					}
					return yield* reject(409, "The eval set changed during the update. Try again.")
				}).pipe(handled),
			)
			.handle("deleteEvalSet", ({ params: { eval_set_id: id } }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					if (!(yield* tenants.forTenant(workspaceId).deleteEvalSet(workspaceId, id))) {
						return yield* evalSetNotFound(id)
					}
					return { id, type: "eval_set_deleted" as const }
				}).pipe(handled),
			)
			.handle("createEvalRun", ({ headers, payload }) =>
				Effect.flatMap(CurrentWorkspace, (workspaceId) =>
					startEvalRun(workspaceId, payload, headers["idempotency-key"]),
				).pipe(handled),
			)
			.handle("suggestInstructions", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const set =
						query.eval_set_id === undefined
							? null
							: yield* suggestionSet(workspaceId, query.eval_set_id)
					return yield* instructionSuggestions(workspaceId, params.agent_id, set)
				}).pipe(handled),
			)
			.handle("testInstructionSuggestions", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const set = yield* suggestionSet(workspaceId, payload.eval_set_id)
					const before = yield* instructionSuggestions(workspaceId, params.agent_id, set)
					const untried = [
						...(before.baseline === null ? [undefined] : []),
						...before.data.filter(({ test }) => test === null).map(({ system }) => system),
					]
					yield* Effect.forEach(
						untried,
						(system) =>
							Effect.gen(function* () {
								const test = {
									eval_set_id: payload.eval_set_id,
									eval_set_version: set.version,
									agent_id: params.agent_id,
									agent_version: before.agent_version,
									...(payload.environment_id === undefined
										? {}
										: { environment_id: payload.environment_id }),
									...(system === undefined ? {} : { system }),
								}
								// Two requests at once both find the test missing; the key gives them one run.
								const key = yield* sha256Json(digest, ["instruction-suggestion-test", test])
								return yield* startEvalRun(workspaceId, test, key)
							}),
						{ concurrency: 1 },
					)
					return yield* instructionSuggestions(
						workspaceId,
						params.agent_id,
						yield* suggestionSet(workspaceId, payload.eval_set_id),
					)
				}).pipe(handled),
			)
			.handle("listEvalRuns", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const limit = query.limit ?? 50
					const split = query.page?.indexOf(":") ?? -1
					const after =
						query.page === undefined
							? undefined
							: { created_at: Number(query.page.slice(0, split)), id: query.page.slice(split + 1) }
					if (after !== undefined && (split <= 0 || !Number.isSafeInteger(after.created_at))) {
						return yield* reject(400, "page is not a page token this list answered.")
					}
					const tenant = tenants.forTenant(workspaceId)
					if ((yield* tenant.getEvalSet(workspaceId, params.eval_set_id)) === null) {
						return yield* evalSetNotFound(params.eval_set_id)
					}
					const rows = yield* tenant.listEvalRuns(workspaceId, params.eval_set_id, {
						...(after === undefined ? {} : { after }),
						limit: limit + 1,
					})
					const page = rows.slice(0, limit)
					const kept = new Map<string, ReadonlyArray<EvalCaseResult>>()
					for (const { id, results_json } of page) {
						if (results_json !== null) {
							kept.set(
								id,
								yield* decodeEvalCaseResults(results_json).pipe(
									Effect.catch(() => reject(503, `Eval run ${id} could not be read. Try again.`)),
								),
							)
						}
					}
					const oldest = page.findLast(({ id }) => kept.has(id))
					const withSpend = yield* caseSpends(
						workspaceId,
						oldest?.created_at ?? 0,
						[...kept.values()].flat(),
					)
					const items = yield* Effect.forEach(page, (row) =>
						Effect.gen(function* () {
							// Recover runs started on older workers or still running when the request ended.
							const results = kept.get(row.id)
							if (results === undefined) {
								const run = yield* readEvalRun(workspaceId, row.id)
								const { results: _, ...item } = run
								return { ...item, summary: run.status === "completed" ? run.summary : null }
							}
							return {
								type: "eval_run" as const,
								id: row.id,
								eval_set_id: row.eval_set_id,
								eval_set_version: row.eval_set_version,
								agent_id: AgentId.make(row.agent_id),
								agent_version: row.agent_version,
								system: row.system_override,
								status: "completed" as const,
								summary: summarize(results.map(withSpend)),
								created_at: DateTime.makeUnsafe(row.created_at),
								completed_at:
									row.completed_at === null ? null : DateTime.makeUnsafe(row.completed_at),
							}
						}),
					)
					const last = page.at(-1)
					return listPage(
						items,
						rows.length > limit && last !== undefined ? `${last.created_at}:${last.id}` : null,
					)
				}).pipe(handled),
			)
			.handle("getEvalRun", ({ params }) =>
				Effect.flatMap(CurrentWorkspace, (workspaceId) =>
					readEvalRun(workspaceId, params.eval_run_id),
				).pipe(handled),
			)
			.handle("compareEvalRuns", ({ params, query }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const base = yield* readEvalRun(workspaceId, params.eval_run_id)
					const other = yield* readEvalRun(workspaceId, query.with)
					if (base.eval_set_id !== other.eval_set_id) {
						return yield* reject(
							400,
							`Eval runs ${base.id} and ${other.id} ran different eval sets; only runs of one set compare.`,
						)
					}
					return {
						type: "eval_run_comparison" as const,
						eval_set_id: base.eval_set_id,
						base: {
							eval_run_id: base.id,
							agent_version: base.agent_version,
							system: base.system,
							summary: base.summary,
						},
						other: {
							eval_run_id: other.id,
							agent_version: other.agent_version,
							system: other.system,
							summary: other.summary,
						},
						...compareResults(base, other),
					}
				}).pipe(handled),
			)
			.handle("listRuns", ({ params, query }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					const tools = yield* handoffToolsOf(params.session_id)
					const page = yield* sessions.forSession(params.session_id).listRuns({
						...(query.page === undefined ? {} : { afterTurn: Number(query.page) }),
						limit: query.limit ?? 20,
						order: query.order ?? "asc",
						...(query.handed_off === undefined
							? {}
							: { handedOff: { value: query.handed_off, tools } }),
					})
					return listPage(
						page.data.map((run) => serializeSessionRun(params.session_id, run, tools)),
						page.nextAfterTurn,
					)
				}).pipe(handled),
			)
			.handle("listInputs", ({ params }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					const stub = sessions.forSession(params.session_id)
					const waiting = yield* stub.listPendingInputs("steering")
					const scheduled = yield* stub.listScheduledInputs()
					const queue = waiting.length === 0 ? null : yield* queueOf(params.session_id)
					const active =
						queue?.reason === "running_turn" &&
						waiting.some((input) => input.canSteer) &&
						!(yield* tenants.workspacePaused(yield* CurrentWorkspace))
					const item = (
						payload: (typeof waiting)[number]["payload"],
						createdAt: number,
						scheduledFor: number | null,
						repeat: MessageRepeat | null,
					) => ({
						type: "session_input" as const,
						id: payload.event_id,
						turn: scheduledFor === null ? payload.turn : null,
						queued_at: DateTime.makeUnsafe(createdAt),
						content: messageBlocks(
							[{ type: "text" as const, text: payload.text }],
							payload.images.length === 0 ? undefined : payload.images,
						),
						scheduled_for: scheduledFor === null ? null : DateTime.makeUnsafe(scheduledFor),
						...(repeat === null ? {} : { repeat }),
						...queueFields(scheduledFor === null ? queue : null),
					})
					return listPage(
						[
							...waiting.map((input) => ({
								...item(input.payload, input.createdAt, null, null),
								can_steer: active && input.canSteer === true,
							})),
							...scheduled.map((input) =>
								// Rows of a session object of v0.0.9 have no `repeat`.
								item(input.payload, input.createdAt, input.scheduledFor, input.repeat ?? null),
							),
						],
						null,
					)
				}).pipe(handled),
			)
			.handle("cancelInput", ({ params }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					const cancelled = yield* runner.cancelQueuedMessage(params.session_id, params.input_id)
					if (cancelled.type === "gone") {
						return yield* reject(404, noWaitingMessage(params.session_id, params.input_id))
					}
					if (cancelled.type === "taken_back") {
						yield* eventBus.publish(params.session_id, cancelled.mark)
					}
					return { type: "session_input_cancelled" as const, id: params.input_id }
				}).pipe(handled),
			)
			.handle("steerInput", ({ params }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					yield* existing(params.session_id)
					const steered = yield* runner.steerQueuedMessage({
						session_id: params.session_id,
						workspace_id: workspaceId,
						input_id: params.input_id,
					})
					const stays = `Message ${params.input_id} stays queued:`
					switch (steered.status) {
						case "ok":
							return {
								type: "session_input_steered" as const,
								id: params.input_id,
								turn: steered.turn,
							}
						case "not_waiting":
							return yield* reject(404, noWaitingMessage(params.session_id, params.input_id))
						case "workspace_paused":
							return yield* rejectWorkspacePaused(workspaceId)
						case "needs_own_turn":
							return yield* reject(
								409,
								`${stays} it has images, or its run set output_schema, verify or a spend limit, so it needs a turn of its own.`,
							)
						case "other_sender":
							return yield* reject(409, `${stays} the running turn is another actor's.`)
						case "no_turn":
							return yield* reject(409, `${stays} no running turn can still read it.`)
					}
				}).pipe(handled),
			)
			.handle("getRun", ({ params }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					const run = yield* runOfId(params.session_id, params.run_id)
					if (run === null) {
						return yield* reject(404, `Session run ${params.run_id} not found.`, {
							resource_id: params.run_id,
						})
					}
					return serializeSessionRun(
						params.session_id,
						run,
						yield* handoffToolsOf(params.session_id),
					)
				}).pipe(handled),
			)
			.handle("getRunDiff", ({ params }) =>
				Effect.gen(function* () {
					yield* existing(params.session_id)
					const session = sessions.forSession(params.session_id)
					const run = yield* runOfId(params.session_id, params.run_id)
					if (run === null) {
						return yield* reject(404, `Session run ${params.run_id} not found.`, {
							resource_id: params.run_id,
						})
					}
					const commits = yield* session.getRunCommits(run.turn)
					return {
						type: "session_run_diff" as const,
						run_id: sessionRunId(params.session_id, run.turn),
						session_id: params.session_id,
						base_commit_id: commits.fromCommitId,
						commit_id: commits.toCommitId,
						...(yield* diffOfCommits(
							repos.forLineage(commits.lineageId),
							commits.fromCommitId,
							commits.toCommitId,
						)),
					}
				}).pipe(handled),
			)
			.handle("listWorkspaceFiles", ({ params, query }) =>
				Effect.flatMap(savedWorkspace(params.session_id), (saved) =>
					listWorkspaceFiles(saved, query),
				).pipe(handled),
			)
			.handle("getWorkspaceFile", ({ params, query }) =>
				Effect.flatMap(savedWorkspace(params.session_id), (saved) =>
					readWorkspaceFile(saved, query),
				).pipe(handled),
			)
			.handleRaw("downloadWorkspaceFile", ({ params, query, request }) =>
				Effect.flatMap(savedWorkspace(params.session_id), (saved) =>
					downloadWorkspaceFile(saved, query, request, lineageBlobs),
				).pipe(handled),
			)
			.handle("searchWorkspace", ({ params, query }) =>
				Effect.flatMap(savedWorkspace(params.session_id), (saved) =>
					searchWorkspace(saved, query),
				).pipe(handled),
			)
			.handle("listWorkspaceCommits", ({ params, query }) =>
				Effect.flatMap(savedWorkspace(params.session_id), (saved) =>
					listWorkspaceCommits(saved, query),
				).pipe(handled),
			)
			.handle("writeWorkspaceFile", ({ params, payload }) =>
				Effect.gen(function* () {
					const path = yield* workspaceEditPath("path", payload.path)
					const content =
						payload.encoding === "base64"
							? yield* Effect.try({
									try: () => Uint8Array.from(atob(payload.content), (c) => c.charCodeAt(0)),
									catch: () => "invalid",
								}).pipe(Effect.catch(() => reject(400, "content is not valid base64.")))
							: new TextEncoder().encode(payload.content)
					if (content.byteLength > MAX_WORKSPACE_WRITE_BYTES) {
						return yield* reject(400, `content is more than ${MAX_WORKSPACE_WRITE_BYTES} bytes.`)
					}
					const { commit } = yield* editWorkspaceFile(params.session_id, payload.expected_commit, {
						type: "write",
						path,
						content,
						...(payload.expected_sha256 === undefined
							? {}
							: { expectedSha256: payload.expected_sha256 }),
					})
					return {
						type: "session_workspace_file_written" as const,
						path,
						bytes: content.byteLength,
						sha256: yield* Effect.promise(() => sha256Hex(content)),
						commit,
					}
				}).pipe(handled),
			)
			.handle("listProcesses", ({ params }) =>
				Effect.gen(function* () {
					const answer = yield* processOf(params.session_id, { type: "list" })
					return {
						data: (answer.type === "list" ? answer.processes : []).map((process) => ({
							type: "session_process" as const,
							id: process.id,
							command: process.command,
							started_by: process.startedBy,
							status: process.status,
							exit_code: process.exitCode,
						})),
					}
				}).pipe(handled),
			)
			.handle("startProcess", ({ params, payload }) =>
				Effect.gen(function* () {
					const session = yield* requireMachineBudget(params.session_id)
					const answer = yield* processOf(params.session_id, {
						type: "start",
						command: payload.command,
						...(payload.cwd === undefined ? {} : { cwd: payload.cwd }),
						maxSeconds: payload.max_seconds ?? DEFAULT_PROCESS_SECONDS,
					})
					if (answer.type !== "started") {
						return yield* reject(500, "The process could not be started.")
					}
					yield* appendWorkspaceAudit({
						workspace_id: session.workspace_id,
						action: "session.process_started",
						resource_id: session.id,
						detail: { process_id: answer.id, program: programOf(payload.command) },
					})
					return { type: "session_process_started" as const, id: answer.id }
				}).pipe(handled),
			)
			.handle("readProcessOutput", ({ params, query }) =>
				Effect.gen(function* () {
					const answer = yield* processOf(params.session_id, {
						type: "read",
						id: params.process_id,
						offset: Number(query.after ?? 0),
					})
					return answer.type === "output"
						? {
								type: "session_process_output" as const,
								id: params.process_id,
								status: answer.status,
								exit_code: answer.exitCode,
								text: answer.text,
								next: answer.next,
								size: answer.size,
							}
						: yield* noProcess(params.process_id)
				}).pipe(handled),
			)
			.handle("stopProcess", ({ params }) =>
				Effect.gen(function* () {
					const answer = yield* processOf(params.session_id, {
						type: "stop",
						id: params.process_id,
					})
					return answer.type === "stopped"
						? { type: "session_process_stopped" as const, id: params.process_id }
						: yield* noProcess(params.process_id)
				}).pipe(handled),
			)
			.handle("deleteWorkspaceFile", ({ params, query }) =>
				Effect.gen(function* () {
					const path = yield* workspaceEditPath("path", query.path)
					const { commit } = yield* editWorkspaceFile(params.session_id, query.expected_commit, {
						type: "delete",
						path,
						...(query.expected_sha256 === undefined
							? {}
							: { expectedSha256: query.expected_sha256 }),
					})
					return { type: "session_workspace_file_deleted" as const, path, commit }
				}).pipe(handled),
			)
			.handle("moveWorkspaceFile", ({ params, payload }) =>
				Effect.gen(function* () {
					const from = yield* workspaceEditPath("from", payload.from)
					const to = yield* workspaceEditPath("to", payload.to)
					const { commit } = yield* editWorkspaceFile(params.session_id, payload.expected_commit, {
						type: "move",
						path: from,
						to,
						...(payload.expected_sha256 === undefined
							? {}
							: { expectedSha256: payload.expected_sha256 }),
					})
					return { type: "session_workspace_file_moved" as const, from, to, commit }
				}).pipe(handled),
			)
			.handle("restoreWorkspace", ({ params, payload }) =>
				Effect.gen(function* () {
					const session = yield* existing(params.session_id)
					if (session.status === "running") {
						return yield* reject(
							409,
							`Session ${params.session_id} has a run going. Restore its workspace once the run stops.`,
						)
					}
					const outcome = Option.isNone(workspaces)
						? { status: "unknown_commit" as const }
						: yield* workspaces.value.restoreWorkspace(
								params.session_id,
								payload.commit_id,
								session.turn,
							)
					if (outcome.status !== "restored") {
						return yield* outcome.status === "busy"
							? reject(
									409,
									`The machine of session ${params.session_id} is running a command. Restore its workspace once the command ends.`,
								)
							: outcome.status !== "unknown_commit"
								? reject(
										409,
										`The workspace of session ${params.session_id} could not be saved as a commit, so nothing was restored. ${UNCOMMITTED[outcome.status]}`,
									)
								: reject(
										404,
										`Commit ${payload.commit_id} is not in the workspace history of session ${params.session_id}.`,
									)
					}
					yield* publishSessionEvent(yield* CurrentWorkspace, {
						event_id: `evt_workspace_restored_${session.id}_${outcome.commit.id}`,
						event_type: "workspace.restored",
						session_id: session.id,
						data: { commit_id: outcome.commit.id, restored_from: payload.commit_id },
					})
					return {
						type: "session_workspace_commit" as const,
						id: outcome.commit.id,
						message: outcome.commit.message,
						created_at: DateTime.makeUnsafe(outcome.commit.created_at),
					}
				}).pipe(handled),
			)
			.handle("fork", ({ params, payload, headers }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const source = yield* existing(params.session_id)
					yield* requireMountScopes(source.resources)
					const idempotencyKey = headers["idempotency-key"]
					const title = payload.title === undefined ? source.title : payload.title
					const { [SUBAGENT_PARENT_KEY]: _parent, ...baseMetadata } = resourceMetadataFields(
						source.metadata,
					).metadata
					const forkedMetadata = encodeResourceMetadata({
						...baseMetadata,
						forked_from_session_id: source.id,
						...(payload.at_seq === undefined ? {} : { forked_at_seq: String(payload.at_seq) }),
					})
					const bodyForFingerprint = {
						fork_source: source.id,
						at_seq: payload.at_seq ?? null,
						...(payload.title === undefined ? {} : { title: payload.title }),
						...(payload.overrides === undefined ? {} : { overrides: payload.overrides }),
						...(payload.model_spend_limit_micro_usd === undefined
							? {}
							: { model_spend_limit_micro_usd: payload.model_spend_limit_micro_usd }),
					}
					const forkAt = yield* onVersionAt(source, payload.at_seq, payload.overrides)
					const configuration =
						forkAt?.configuration ??
						(payload.overrides === undefined
							? undefined
							: yield* mergeOverrides(source, payload.overrides))
					const identity = yield* createIdentity(digest, random, {
						resource: "session",
						key: idempotencyKey,
						scope: workspaceCreationScope(workspaceId),
						body: bodyForFingerprint,
					})
					const bodyFingerprint =
						idempotencyKey === undefined ? undefined : yield* sha256Json(digest, bodyForFingerprint)
					const newId = SessionId.make(identity.id)
					const result = yield* runner.forkSession({
						source_session_id: source.id,
						new_session_id: newId,
						workspace_id: workspaceId,
						...(payload.at_seq === undefined ? {} : { at_seq: payload.at_seq }),
						title,
						metadata_json: forkedMetadata,
						...(forkAt === undefined ? {} : { agent: forkAt.agent }),
						...forkedConfiguration(configuration),
						...(payload.model_spend_limit_micro_usd === undefined
							? {}
							: { model_spend_limit_micro_usd: payload.model_spend_limit_micro_usd }),
						...(idempotencyKey === undefined || bodyFingerprint === undefined
							? {}
							: {
									idempotency: {
										key_hash: sessionCreateKey(idempotencyKey),
										fingerprint: bodyFingerprint,
									},
								}),
					})
					if (result.status === "not_found") {
						return yield* reject(404, `Session ${source.id} not found.`, { resource_id: source.id })
					}
					if (result.status === "conflict") {
						return yield* reusedKey
					}
					if (result.status === "past_last_event") {
						return yield* reject(
							400,
							`at_seq ${payload.at_seq ?? ""} is past session ${source.id}'s last event, ${result.latest_seq}.`,
						)
					}
					if (result.status === "workspace_model_unset") {
						return yield* reject(400, result.message)
					}
					const forked = result.session
					yield* publishSessionEvent(
						workspaceId,
						{
							event_id: `evt_session_forked_${forked.id}`,
							event_type: "session.forked",
							session_id: forked.id,
							data: {
								forked_from_session_id: source.id,
								...(payload.at_seq === undefined ? {} : { at_seq: payload.at_seq }),
							},
						},
						idempotencyKey !== undefined,
					)
					const agent = yield* resolvePinnedAgent(
						forked.agent_id,
						forked.agent_version,
						workspaceId,
					)
					return yield* sessionView(forked, agent)
				}).pipe(handled),
			)
			.handle("replayTurn", ({ params, payload }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const source = yield* existing(params.session_id)
					yield* requireMountScopes(source.resources)
					const stub = sessions.forSession(source.id)
					const run = yield* stub.getRun(payload.turn)
					if (run === null) {
						return yield* reject(404, `Session ${source.id} has no turn ${payload.turn}.`)
					}
					if (run.status !== "settled" && run.status !== "stopped") {
						return yield* reject(
							409,
							`Turn ${payload.turn} has not ended, so it cannot be replayed.`,
						)
					}
					const turnEvents = yield* stub.readTurnEvents(payload.turn)
					const recorded = recordedTurn(turnEvents)
					// A turn whose messages were all taken back never ran.
					let previous: typeof run | null = null
					for (let turn = payload.turn - 1; turn >= 1 && previous === null; turn -= 1) {
						previous = yield* stub.getRun(turn)
					}
					const cut = recorded.message === null ? null : recorded.message.seq - 1
					if (recorded.message === null || cut === null || cut < (previous?.lastSeq ?? 0)) {
						return yield* reject(
							409,
							`Turn ${payload.turn} did not start from a message of its own, so it cannot be replayed.`,
						)
					}
					if (recorded.missing_result) {
						return yield* reject(
							409,
							`A tool result of turn ${payload.turn} cannot be read, so the turn cannot be replayed.`,
						)
					}
					if (
						new TextEncoder().encode(JSON.stringify(recorded.calls)).length > MAX_REPLAY_CALLS_BYTES
					) {
						return yield* reject(
							400,
							`Turn ${payload.turn}'s tool results are over ${MAX_REPLAY_CALLS_BYTES} bytes, too many to replay.`,
						)
					}
					// A message can wait for a running slot while its session moves, so the version is the one at the start.
					const started = turnEvents.find(({ type }) => type === "session.status_running")
					const forkAt = yield* onVersionAt(source, started?.seq ?? cut)
					if (yield* tenants.workspacePaused(workspaceId)) {
						return yield* rejectWorkspacePaused(workspaceId)
					}
					const identity = yield* createIdentity(digest, random, {
						resource: "session",
						key: undefined,
						scope: workspaceCreationScope(workspaceId),
						body: { replay_of: source.id, turn: payload.turn },
					})
					const result = yield* runner.forkSession({
						source_session_id: source.id,
						new_session_id: SessionId.make(identity.id),
						workspace_id: workspaceId,
						at_seq: cut,
						title: source.title,
						metadata_json: encodeResourceMetadata({
							...resourceMetadataFields(source.metadata).metadata,
							replay_of_session_id: source.id,
							replay_of_turn: String(payload.turn),
						}),
						...(forkAt === undefined ? {} : { agent: forkAt.agent }),
						...forkedConfiguration(forkAt?.configuration),
					})
					if (result.status === "workspace_model_unset") {
						return yield* reject(400, result.message)
					}
					if (result.status !== "ok") {
						return yield* reject(409, `Session ${source.id} could not be forked for the replay.`)
					}
					const forked = result.session
					const sent = yield* runner.sendUserMessage({
						session_id: forked.id,
						workspace_id: workspaceId,
						text: recorded.message.text,
						event_id: submittedSessionEventId(forked.id, yield* randomId(random, "replay")),
						replay: recorded.calls,
					})
					if (sent.status !== "ok") {
						return yield* reject(409, `The replay session ${forked.id} could not start its turn.`)
					}
					const agent = yield* resolvePinnedAgent(
						forked.agent_id,
						forked.agent_version,
						workspaceId,
					)
					return yield* sessionView(forked, agent)
				}).pipe(handled),
			)
			.handleRaw("streamEvents", ({ params, query, request }) =>
				Effect.gen(function* () {
					const workspaceId = yield* CurrentWorkspace
					const id = params.session_id
					const { snapshot: headState, turnCompletedAt } = yield* existingWithDetails(id)
					const header = request.headers["last-event-id"]
					const rawCursor = header !== undefined && header.length > 0 ? header : query.after
					const after =
						rawCursor === undefined
							? undefined
							: yield* decodeCursor(rawCursor).pipe(
									Effect.catch(() => reject(400, "Cursor must be a non-negative integer.")),
								)
					const from = after ?? 0
					const streamHeaders = {
						"content-type": "text/event-stream; charset=utf-8",
						"cache-control": "no-cache, no-store",
					}
					const terminal = headState.archived_at !== null || headState.status === "terminated"
					if (request.method === "HEAD") {
						if (terminal && (yield* sessions.forSession(id).getLatestSeq()) <= from) {
							return HttpServerResponse.empty({ status: 204 })
						}
						return HttpServerResponse.empty({ status: 200, headers: streamHeaders })
					}
					// A stream opened with a session token ends when the token expires, as its requests do.
					const grant = yield* SessionTokenGrant
					const connectionLimit =
						grant === null
							? sseMaxConnectionDuration
							: Duration.min(
									Duration.fromInputUnsafe(sseMaxConnectionDuration),
									Duration.millis(Math.max(0, grant.exp * 1000 - (yield* Clock.currentTimeMillis))),
								)
					// A stream ends once the key or session token that opened it no longer authenticates, checked at each keepalive.
					const keyCheck = yield* CallerKeyCheck
					const keyArchived =
						keyCheck === null
							? Effect.never
							: Effect.sleep(sseKeepaliveInterval).pipe(
									Effect.andThen(keyCheck),
									Effect.repeat({ until: (valid) => !valid }),
								)
					return yield* Effect.uninterruptibleMask((restore) =>
						Effect.gen(function* () {
							const liveSub = yield* restore(
								eventBus
									.open(id)
									.pipe(
										Effect.catchTag("SessionEventBusLimitExceeded", () =>
											reject(429, `Session ${id} has too many active event stream subscribers.`),
										),
									),
							)
							let transferredToStream = false
							return yield* restore(
								Effect.gen(function* () {
									const headCursor =
										liveSub.latestSeq ?? (yield* sessions.forSession(id).getLatestSeq())
									if (terminal && headCursor <= from) {
										return HttpServerResponse.empty({ status: 204 })
									}
									let cursor = Math.min(from, headCursor)
									const pagesAfterCursor = () =>
										Stream.suspend(() =>
											Stream.paginate(cursor, (seq: number) =>
												Effect.map(
													sessions.forSession(id).listEvents({
														afterSeq: seq,
														limit: SSE_CATCHUP_PAGE_SIZE,
														order: "asc",
													}),
													(page) => [page.data, Option.fromNullOr(page.nextAfterSeq)] as const,
												),
											),
										).pipe(
											Stream.mapEffect((row) => {
												cursor = Math.max(cursor, row.seq)
												if (!isInheritedSessionEnd(id, row.type, row.eventId)) {
													return Effect.succeed(row)
												}
												if (row.type === "session.archived" || row.turn === 0) {
													return Effect.undefined
												}
												// Only an archive that actually ended a turn interrupts it in the fork.
												return Effect.map(sessions.forSession(id).getRun(row.turn), (run) =>
													run?.settledBy?.seq === row.seq
														? {
																...row,
																type: "session.status_idle",
																payloadJson: JSON.stringify({
																	turn: row.turn,
																	event_ids: parseJsonObj(row.payloadJson).event_ids,
																	type: "session.status_idle",
																	stop_reason: { type: "interrupted" },
																}),
															}
														: undefined,
												)
											}),
											Stream.filter((row) => row !== undefined),
										)
									const deltaTypes = query["event_deltas[]"] ?? []
									let caughtUp = false
									const previewOrder = sessionPreviewOrder(id, deltaTypes)
									if (deltaTypes.length > 0 && headCursor > 0) {
										previewOrder.advance(headCursor, headState)
									}
									const pinnedPreviews = Stream.unwrap(
										resolvePinnedAgent(
											headState.agent_id,
											headState.agent_version,
											workspaceId,
										).pipe(
											Effect.map(({ harness: agentHarness }) =>
												isAgentHarness(agentHarness)
													? keepSessionPreviews(() => watchPreviews(id, agentHarness))
													: Stream.empty,
											),
										),
									)
									const preview = yield* SubscriptionRef.make(headState.runtime)
									const previews = SubscriptionRef.changes(preview).pipe(
										Stream.changesWith(
											(fromRuntime, toRuntime) => fromRuntime?.generation === toRuntime?.generation,
										),
										Stream.switchMap((runtime) => {
											const source =
												runtime === undefined
													? pinnedPreviews
													: keepSessionPreviews(() =>
															watchPreviews(
																conversationName(id, runtime.generation),
																runtime.harness,
															),
														)
											return source.pipe(Stream.catchCause(() => Stream.empty))
										}),
										Stream.filter(() => caughtUp),
										Stream.map((packet) => ({ type: "preview", packet }) as const),
									)
									const catchUp = cursor < headCursor ? pagesAfterCursor() : Stream.empty
									const live = liveSub.stream.pipe(
										Stream.filter((row) => row.seq > cursor),
										Stream.tap((row) => Effect.sync(() => (cursor = Math.max(cursor, row.seq)))),
										// The bus carries an event too large for its row without its content.
										Stream.mapEffect((row) =>
											row.spilloverR2Key === null
												? Effect.succeed(row)
												: Effect.map(
														sessions.forSession(id).listEvents({ afterSeq: row.seq - 1, limit: 1 }),
														({ data: [stored] }) => (stored?.seq === row.seq ? stored : row),
													),
										),
									)
									const startEventIds = new Map<string, string>()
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
										Stream.takeUntil((row) => row.type === "session.archived"),
										Stream.filter((row) => row.seq > from),
										Stream.mapEffect((row) =>
											Effect.gen(function* () {
												const started =
													row.type === "span.model_request_start" ? startIdOf(row) : undefined
												if (started !== undefined) {
													if (startEventIds.size >= 256) {
														const oldest = startEventIds.keys().next().value
														if (oldest !== undefined) {
															startEventIds.delete(oldest)
														}
													}
													startEventIds.set(started, row.eventId)
												}
												const startEventId = yield* hydrateStartEventId(id, row, startEventIds)
												let completedAt: DateTime.Utc | null = null
												if (
													(row.type === "user.message" || row.type === "user.interrupt") &&
													row.seq <= headCursor
												) {
													const completedMs = turnCompletedAt[String(row.turn)]
													if (completedMs !== undefined) {
														completedAt = DateTime.makeUnsafe(completedMs)
													}
												}
												const stored = serializeStoredEventRow(id, row, completedAt, startEventId)
												const payload =
													query.include === undefined ? stored : withThinking(stored, row)
												yield* noteUnreadable(id, payload)
												const isLiveEvent = row.seq > headCursor
												const snap =
													deltaTypes.length > 0 && isLiveEvent && movesPreview(row.type)
														? yield* runner.getSession(id, workspaceId)
														: null
												if (
													deltaTypes.length > 0 &&
													isLiveEvent &&
													row.type === "session.status_running"
												) {
													const parsedRow = parseJsonObj(row.payloadJson)
													const eventRuntime =
														parsedRow.runtime === undefined
															? snap?.runtime
															: (decodeSessionRuntimeJson(JSON.stringify(parsedRow.runtime)) ??
																snap?.runtime)
													yield* SubscriptionRef.set(preview, eventRuntime)
												}
												return { type: "committed" as const, row, payload, snap }
											}),
										),
										Stream.interruptWhen(Effect.sleep(connectionLimit)),
										Stream.interruptWhen(keyArchived),
									)
									const ordered = (
										deltaTypes.length === 0
											? frames
											: Stream.merge(frames, previews, { haltStrategy: "left" })
									).pipe(
										Stream.map((frame) => {
											const ready =
												frame.type === "preview"
													? previewOrder.preview(frame.packet)
													: deltaTypes.length > 0 && frame.snap !== null
														? previewOrder.advance(frame.row.seq, frame.snap)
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
											if (payload.type === "agent.message" || payload.type === "agent.thinking") {
												previewOrder.committed(payload.id)
											}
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
									// The first goes out at once: a proxy may hold the response's headers until its body starts.
									const keepalive = Stream.tick(sseKeepaliveInterval).pipe(
										Stream.as(SSE_KEEPALIVE_FRAME),
									)
									const response = HttpServerResponse.stream(
										Stream.merge(ordered, keepalive, { haltStrategy: "left" }).pipe(
											Stream.encodeText,
											Stream.ensuring(liveSub.close),
										),
										{
											status: 200,
											headers: streamHeaders,
										},
									)
									transferredToStream = true
									return response
								}),
							).pipe(
								Effect.ensuring(
									Effect.suspend(() => (transferredToStream ? Effect.void : liveSub.close)),
								),
							)
						}),
					)
				}).pipe(handled),
			)
	}),
)
