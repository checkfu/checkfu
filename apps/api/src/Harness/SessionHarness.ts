import {
	ProviderCredentialRegistry,
	formatSavedProviderCredentials,
	listWorkspaceProviderCredentials,
} from "../Connection/ProviderCredentialRegistry.ts"
import {
	allowLoopbackMcp,
	mcpAddressAllowed,
	MCP_ADDRESS_REQUIRED,
} from "../Connection/McpDestination.ts"
import type { AgentHarness, AgentSubagents, RunnerMounts, WorkspaceId } from "@checkfu/sdk/Schemas"
import {
	MAX_IMAGE_INPUT_BYTES,
	UNANSWERED_RESULT,
	conversationName,
	toolCallIdempotencyKey,
	turnOperationId,
	unpublishedTurns,
} from "@checkfu/pi/session-protocol"
import { isAgentHarness } from "@checkfu/sdk/AgentInput"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import { TurnExecutor } from "./TurnExecutor.ts"
import type { RecoveredTurn, TurnControlRoute } from "./TurnExecutor.ts"
import { describeMachineCredentials } from "../Workspace/MachineCredentials.ts"
import { resolveModelSpecifier, retiredModelMessage } from "@checkfu/pi/providers"
import {
	bindMcpServers,
	builtinToolsOf,
	encodeAgentTools,
	harnessTools,
	lateMcpServerCredentials,
	openApiServers,
} from "@checkfu/domain/Mcp"
import {
	DEFAULT_TURN_TIMEOUT_MS,
	TURN_TIMEOUT,
	boundedHarness,
	submittedSessionEventId,
	toolConfirmationId,
	decodeSessionOverrides,
	sessionToolConfiguration,
	artifactsOf,
	filesOf,
	memoryStoresOf,
	repositoriesOf,
	skillsOf,
} from "@checkfu/domain/Session"
import type {
	HarnessReply,
	HarnessUnavailable,
	TurnFailed,
	TurnInterrupted,
	TurnPaused,
	SessionId,
	ToolEvent,
	ArtifactMount,
	FileMount,
	MemoryStoreResource,
	MessageImage,
	SessionResource,
	SkillMount,
} from "@checkfu/domain/Session"
import {
	MAX_AGENT_STREAM_IDLE_TIMEOUT_SECONDS,
	AgentEffort,
	MAX_MEMORIES_PER_STORE,
	MAX_MEMORY_CONTENT_BYTES,
	isWorkspaceModelAlias,
} from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import * as Base64 from "effect/encoding/Base64"
import * as Redacted from "effect/Redacted"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { readableMemoryStores } from "../SessionMemoryAccess.ts"
import {
	credentialWithoutPublicHost,
	savedProvidersForModel,
} from "../Connection/WorkspaceProviders.ts"
import { isCatalogMcpServer } from "../Connection/CatalogMcpServers.ts"
import { vaultCredentialClaims } from "../Connection/VaultCredentialClaims.ts"
import { toolUrlRequest } from "./ToolUrlRequest.ts"
import type { ToolUrlRequest, ToolUrls } from "./ToolUrlRequest.ts"
import {
	configuredApiCustomProviders,
	replacementForRetired,
	supportedProvidersDescription,
} from "../Pi/PiCatalog.ts"
import type {
	HarnessActionAnswer,
	HarnessImage,
	HarnessParkedCall,
	HarnessTurnOutcome,
	HarnessTurnRequest,
	McpServerError,
	ModelFallback,
	RunVerifyStep,
} from "@checkfu/pi/session-protocol"
import { HarnessCallFailed, HarnessLimits } from "../HarnessCall.ts"
import { Metrics, toolFailuresOf } from "../Metrics.ts"
import { FileStore } from "../Files/FileStore.ts"
import type { FileStoreService } from "../Files/FileStore.ts"
import { resourceMetadataFields } from "@checkfu/domain/ResourceMetadata"
import { SessionClient } from "../Session/SessionClient.ts"
import { SUBAGENT_PARENT_KEY } from "../Session/SubagentIds.ts"
import { SessionEventBus } from "../Session/SessionEventBus.ts"
import { PreloadedTurnReads } from "../Session/SessionRunner.ts"
import {
	buildSessionViewSnapshot,
	decodeSessionExtendedContext,
	decodeSessionRuntimeJson,
} from "../Session/SessionSnapshotCodec.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import {
	parseTenantEnvironmentConfig,
	tenantAgentVersionToSnapshot,
} from "../Tenant/TenantResourceHelpers.ts"

const decodeConfirmationJson = Schema.decodeSync(
	Schema.fromJsonString(
		Schema.Struct({
			deny_message: Schema.optionalKey(Schema.String),
			edited_input: Schema.optionalKey(Schema.JsonObject),
		}),
	),
)

const ParsedCustomToolResultSchema = Schema.Struct({
	text: Schema.optionalKey(Schema.String),
	images: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				file_id: Schema.String,
				media_type: Schema.Literals(["image/png", "image/jpeg", "image/gif", "image/webp"]),
			}),
		),
	),
	is_error: Schema.optionalKey(Schema.Boolean),
})
type ParsedCustomToolResultJson = typeof ParsedCustomToolResultSchema.Type

const decodeCustomToolResultJson = Schema.decodeUnknownOption(
	Schema.fromJsonString(ParsedCustomToolResultSchema),
)

const parseCustomToolResultJson = (raw: string): ParsedCustomToolResultJson =>
	Option.getOrElse(decodeCustomToolResultJson(raw), () => ({}))
import { subagentAgentOf } from "./Subagents.ts"
import { imageInputBytes, tooLargeMessage, turnText } from "../Session/ImageInputs.ts"
import { hostFolderPath, WORKSPACE_PROMPT } from "../Workspace/WorkspacePolicy.ts"
import { approvalSummary } from "../Session/ApprovalSummary.ts"
import {
	agentInSession,
	unsetWorkspaceModelMessage,
	workspaceModelOfSession,
} from "../Workspaces/WorkspaceModels.ts"
import { SessionWorkspaces } from "../Workspace/SessionWorkspaces.ts"
import type { RepositoryMount, WorkspacePreparation } from "../Workspace/WorkspaceShapes.ts"
import { announceSaved } from "../ResourceEvents.ts"

const imageUnavailable = (message: string): TurnFailed => ({
	_tag: "TurnFailed",
	error_type: "image_unavailable",
	message,
	terminal: false,
})

const imageUnread = (file_id: string, cause: unknown) =>
	Effect.andThen(
		Effect.logWarning("Image not read", file_id, cause),
		Effect.fail(
			imageUnavailable(
				`Image file ${file_id} could not be read. Send the message again. If it fails again, upload the image again.`,
			),
		),
	)

const withRetry = <A, E>(call: Effect.Effect<A, E>, again: (error: E) => boolean = () => true) =>
	Effect.gen(function* () {
		const { attempts, baseDelay } = yield* HarnessLimits
		return yield* Effect.retry(call, {
			times: attempts - 1,
			while: again,
			schedule: Schedule.exponential(baseDelay).pipe(Schedule.jittered),
		})
	})

const readTurnImages = (
	store: FileStoreService,
	tenants: TenantClientService,
	images: ReadonlyArray<MessageImage>,
	text: string,
	where: string,
	interrupted: Effect.Effect<boolean>,
): Effect.Effect<ReadonlyArray<HarnessImage>, TurnFailed | TurnInterrupted> =>
	Effect.gen(function* () {
		const stopIfInterrupted = Effect.flatMap(interrupted, (stop) =>
			stop ? Effect.fail<TurnInterrupted>({ _tag: "TurnInterrupted" }) : Effect.void,
		)
		const read = yield* Effect.forEach(
			images,
			({ file_id, media_type }) =>
				Effect.gen(function* () {
					let failed = false
					const bytes = yield* withRetry(
						Effect.gen(function* () {
							if (failed) {
								yield* stopIfInterrupted
							}
							const state = yield* tenants.getFileById(file_id)
							if (state === null || state.status !== "ready") {
								return null
							}
							const body = yield* store.content(file_id)
							return body === null
								? yield* imageUnread(file_id, "The file has no bytes.")
								: yield* Stream.mkUint8Array(body)
						}).pipe(
							Effect.catchTag("FileStoreError", (error) => imageUnread(file_id, error)),
							Effect.catchDefect((defect) => imageUnread(file_id, defect)),
							Effect.tapError(() => {
								failed = true
								return stopIfInterrupted
							}),
						),
						(error) => error._tag !== "TurnInterrupted",
					)
					if (bytes === null) {
						return yield* Effect.fail(
							imageUnavailable(
								`Image file ${file_id} is no longer available. Send the image again.`,
							),
						)
					}
					return { media_type, data: Base64.encode(bytes), size: bytes.byteLength }
				}),
			{ concurrency: 4 },
		)
		const bytes = imageInputBytes(
			text,
			read.map(({ size }) => size),
		)
		if (bytes > MAX_IMAGE_INPUT_BYTES) {
			return yield* Effect.fail<TurnFailed>({
				_tag: "TurnFailed",
				error_type: "images_too_large",
				message: tooLargeMessage(where, bytes),
				terminal: false,
			})
		}
		return read.map(({ media_type, data }): HarnessImage => ({ media_type, data }))
	})

const RECORD_RETRY_CAP = "10 seconds"

/** The session's machine could not be started while its workspace was prepared; the turn retries it, then fails with the reason. */
class MachineUnavailable extends Data.TaggedError("MachineUnavailable")<{
	readonly message: string
}> {}

type MachineUnavailablePreparation = Extract<
	WorkspacePreparation,
	{ readonly machine_unavailable: true }
>

const machineStarted = (
	preparation: WorkspacePreparation,
): preparation is Exclude<WorkspacePreparation, MachineUnavailablePreparation> =>
	!("machine_unavailable" in preparation)

const machineUnavailable = (preparation: WorkspacePreparation): MachineUnavailable =>
	new MachineUnavailable({
		message: machineStarted(preparation)
			? "The session's machine could not be started."
			: preparation.message,
	})

const retryRecording = <A, E, R>(write: Effect.Effect<A, E, R>, session_id: SessionId) =>
	Effect.gen(function* () {
		const { baseDelay } = yield* HarnessLimits
		return yield* write.pipe(
			Effect.catchDefect((defect) =>
				Effect.andThen(
					Effect.logWarning("Tool events not recorded yet", session_id, defect),
					Effect.fail({ _tag: "NotRecorded" as const, defect }),
				),
			),
			Effect.retry({
				schedule: Schedule.min([
					Schedule.exponential(baseDelay),
					Schedule.spaced(RECORD_RETRY_CAP),
				]).pipe(Schedule.jittered),
				while: (error) => isNotRecorded(error),
			}),
			Effect.catchIf(isNotRecorded, ({ defect }) => Effect.die(defect)),
		)
	})

const isNotRecorded = (
	error: unknown,
): error is { readonly _tag: "NotRecorded"; readonly defect: unknown } =>
	typeof error === "object" && error !== null && "_tag" in error && error._tag === "NotRecorded"

export const recordSettledToolEvents = (
	args: { readonly session_id: SessionId; readonly turn: number; readonly segment: number },
	events: ReadonlyArray<ToolEvent>,
) =>
	Effect.gen(function* () {
		const sessionClient = yield* SessionClient
		const bus = Option.getOrUndefined(yield* Effect.serviceOption(SessionEventBus))
		const stub = sessionClient.forSession(args.session_id)
		for (const event of events) {
			if (
				event.type === "tool_result" &&
				event.mcp !== true &&
				typeof stub.getToolConfirmation === "function"
			) {
				const confirmation = yield* retryRecording(
					stub.getToolConfirmation(toolConfirmationId(args.session_id, event.tool_use_id)),
					args.session_id,
				)
				if (confirmation?.kind === "custom_tool") {
					continue
				}
			}
			const storedType =
				event.type === "tool_use"
					? event.mcp_server_name !== undefined
						? "agent.mcp_tool_use"
						: "agent.tool_use"
					: event.mcp === true
						? "agent.mcp_tool_result"
						: "agent.tool_result"
			const eventId = submittedSessionEventId(
				args.session_id,
				`tool:${args.turn}:${event.tool_use_id}:${storedType}`,
			)
			const row = yield* retryRecording(
				stub.appendEvent({
					eventId,
					turn: args.turn,
					type: storedType,
					payload: { ...event, type: storedType },
				}),
				args.session_id,
			)
			if (bus !== undefined) {
				yield* bus.publish(args.session_id, row)
			}
		}
	})

const isAgentEffort = Schema.is(AgentEffort)

export const AgentVersionLookupTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/AgentVersionLookupTimeout",
	{ defaultValue: () => "5 seconds" },
)

export const HarnessTurnTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/HarnessTurnTimeout",
	{ defaultValue: () => Duration.millis(DEFAULT_TURN_TIMEOUT_MS) },
)

export const HarnessTurnDeadlineMargin = Context.Reference<Duration.Input>(
	"@checkfu/api/HarnessTurnDeadlineMargin",
	{ defaultValue: () => "30 seconds" },
)

/** How long after one look at a running turn's finished tool calls the next one waits. */
export const ToolEventsPollInterval = Context.Reference<Duration.Input>(
	"@checkfu/api/ToolEventsPollInterval",
	{ defaultValue: () => "1 second" },
)

const TURN_TIME_LIMIT_MESSAGE = "The turn reached its time limit before finishing."

const settleTimeout = Effect.gen(function* () {
	const { settleMargin } = yield* HarnessLimits
	return Duration.sum(
		Duration.fromInputUnsafe(yield* HarnessTurnTimeout),
		Duration.fromInputUnsafe(settleMargin),
	)
})

type TurnOutcomeError = Extract<HarnessTurnOutcome, { readonly ok: false }>["error"]

const checkoutLabel = ({ checkout, coding_task }: RepositoryMount): string => {
	const source =
		checkout === null
			? "default branch"
			: checkout.type === "branch"
				? `branch ${checkout.name}`
				: checkout.type === "commit"
					? `commit ${checkout.sha}`
					: `pull request #${checkout.number}`
	if (coding_task !== undefined) {
		return `based on ${source}, task branch ${coding_task.branch}`
	}
	return checkout?.type === "pull_request"
		? `${source}, on the local branch pull/${checkout.number}`
		: source
}

const sparseNote = ({ sparse_paths }: RepositoryMount): string =>
	sparse_paths === undefined
		? ""
		: `, only these folders are checked out: ${sparse_paths.join(", ")}; git sparse-checkout add brings another`

const describeStore = (store: MemoryStoreResource): string =>
	[
		`- ${store.mount_path} (${store.access === "read_only" ? "read-only" : "read and write"}): ${store.name}.`,
		store.description,
		store.instructions ?? "",
	]
		.filter((part) => part.length > 0)
		.join(" ")

const describeUnavailableRepositories = (
	unavailable: ReadonlyArray<{ readonly repository: RepositoryMount; readonly message: string }>,
): string | null =>
	unavailable.length === 0
		? null
		: [
				"Repositories that could not be cloned this turn, so their mounts are missing; the next turn tries again:",
				...unavailable.map(
					({ repository, message }) => `- ${repository.mount_path}: ${repository.url} (${message})`,
				),
			].join("\n")

const describeHostFolders = (folders: RunnerMounts = []): string | null =>
	folders.length === 0
		? null
		: [
				"Folders of the user's own machine. Changes there are changes to the user's files at once. They are not part of /workspace: they are not saved, shown in diffs or restored.",
				...folders.map(
					({ name, access }) =>
						`- ${hostFolderPath(name)} (${access === "read_only" ? "read-only" : "read and write"})`,
				),
			].join("\n")

const describeMounts = (
	system: string | null,
	repositories: ReadonlyArray<RepositoryMount>,
	stores: ReadonlyArray<MemoryStoreResource> = [],
	artifacts: ReadonlyArray<ArtifactMount> = [],
	skills: ReadonlyArray<SkillMount> = [],
	files: ReadonlyArray<FileMount> = [],
	{
		repliesOnly = false,
		hasUnavailableMemoryStores = false,
		repositoryNotes = [],
	}: {
		readonly repliesOnly?: boolean
		readonly hasUnavailableMemoryStores?: boolean
		readonly repositoryNotes?: ReadonlyArray<{
			readonly resource_id: string
			readonly message: string
		}>
	} = {},
): string | null => {
	const sections = [
		...(system === null || system.length === 0 ? [] : [system]),
		...(repositories.length === 0
			? []
			: [
					[
						"Repositories mounted in your workspace:",
						...repositories.map(
							(repository) =>
								`- ${repository.mount_path}: ${repository.url} (${checkoutLabel(repository)}${sparseNote(repository)}${repository.access === "read_only" ? ", read-only: pushing is refused" : ""}${repositoryNotes
									.filter(({ resource_id }) => resource_id === repository.id)
									.map(({ message }) => `; ${message}`)
									.join("")})`,
						),
					].join("\n"),
				]),
		...(stores.length === 0
			? hasUnavailableMemoryStores
				? ["No attached memory stores are currently available."]
				: []
			: [
					[
						[
							"Memory stores currently mounted in your workspace outlast this session.",
							...(!repliesOnly && stores.some(({ access }) => access === "read_write")
								? ["What you write there is saved as you write it."]
								: []),
							`Each file holds at most ${MAX_MEMORY_CONTENT_BYTES} bytes of UTF-8 text, and each store holds at most ${MAX_MEMORIES_PER_STORE} files.`,
						].join(" "),
						...stores.map(describeStore),
						...(hasUnavailableMemoryStores
							? ["Some attached memory stores are currently unavailable."]
							: []),
					].join("\n"),
				]),
		...(artifacts.length === 0
			? []
			: [
					[
						"Files mounted in your workspace, read-only:",
						...artifacts.map(
							(artifact) =>
								`- ${artifact.mount_path}: ${artifact.name} (version ${artifact.version})${!repliesOnly && artifact.access === "read_write" ? ". To change it, put new and changed files in a directory and call save_artifact with save_to set to this path" : ""}`,
						),
					].join("\n"),
				]),
		...(files.length === 0
			? []
			: [
					[
						repliesOnly
							? "Files the user attached to this Session, read-only:"
							: "Files the user gave you, read-only:",
						...files.map((file) => `- ${file.mount_path} (${file.size} bytes)`),
					].join("\n"),
				]),
		...(skills.length === 0
			? []
			: [
					[
						repliesOnly
							? "Skills attached to this Session:"
							: "Skills in your workspace. Each is a directory of instructions for one kind of task. When a task matches a skill's description, read its SKILL.md before you start:",
						...skills.map(
							(skill) => `- ${skill.mount_path}/SKILL.md: ${skill.name}. ${skill.description}`,
						),
					].join("\n"),
				]),
	]
	return sections.length === 0 ? system : sections.join("\n\n")
}

const readableAttachments = Effect.fn(function* (resources: ReadonlyArray<SessionResource>) {
	const artifacts = artifactsOf(resources)
	const skills = skillsOf(resources)
	const files = filesOf(resources)
	const tenants = yield* TenantClient
	const lookups = new Map<string, Effect.Effect<boolean>>()
	for (const { artifact_id } of [...artifacts, ...skills]) {
		lookups.set(
			artifact_id,
			Effect.map(
				tenants.getArtifactById(artifact_id),
				(art) => art !== null && art.status === "active",
			),
		)
	}
	for (const { file_id } of files) {
		lookups.set(
			file_id,
			Effect.map(tenants.getFileById(file_id), (file) => file !== null && file.status === "ready"),
		)
	}
	const available = new Set(
		yield* Effect.forEach(
			lookups,
			([id, lookup]) =>
				lookup.pipe(
					Effect.map((readable) => (readable ? id : null)),
					Effect.catchDefect((cause) =>
						Effect.as(Effect.logWarning("Could not read a session attachment", id, cause), null),
					),
				),
			{ concurrency: 8 },
		),
	)
	return {
		artifacts: artifacts.filter(({ artifact_id }) => available.has(artifact_id)),
		skills: skills.filter(({ artifact_id }) => available.has(artifact_id)),
		files: files.filter(({ file_id }) => available.has(file_id)),
	}
})

export const SessionHarnessLive = boundedHarness(
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const sessionClient = yield* SessionClient
		const bus = Option.getOrUndefined(yield* Effect.serviceOption(SessionEventBus))
		const fileStore = yield* FileStore
		const executor = yield* TurnExecutor
		const workspaces = yield* SessionWorkspaces
		const allowLoopback = yield* allowLoopbackMcp
		const customProviders = yield* configuredApiCustomProviders
		const metrics = yield* Metrics
		const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))

		const sessionViewOf = (sessionId: SessionId) =>
			Effect.gen(function* () {
				const stub = sessionClient.forSession(sessionId)
				const snapshot = yield* stub.getSnapshot()
				if (snapshot === null || snapshot.details.deleted) {
					return null
				}
				return {
					...buildSessionViewSnapshot(snapshot.meta, snapshot.state, snapshot.details),
					connect_vault: decodeSessionExtendedContext(snapshot.details.system_context_json)
						.connect_vault,
					storage: {
						tenantId: snapshot.meta.tenantId,
						lineageId: snapshot.meta.lineageId,
						refName: snapshot.meta.refName,
						headCommitId: snapshot.state.headCommitId,
					},
				}
			})
		const readSessionSnapshot = (sessionId: SessionId) =>
			sessionViewOf(sessionId).pipe(Effect.catchDefect(() => Effect.succeed(null)))

		const storedRuntime = (sessionId: SessionId) =>
			sessionClient
				.forSession(sessionId)
				.getSnapshot()
				.pipe(
					Effect.map((snapshot) =>
						snapshot === null ? undefined : decodeSessionRuntimeJson(snapshot.details.runtime_json),
					),
					Effect.catchDefect(() => Effect.undefined),
				)

		const pinnedVersion = Effect.fn("TurnExecutor.pinnedVersion")(function* (
			agentId: string,
			number: number,
			route?: AgentHarness,
			knownWorkspaceId?: WorkspaceId,
		) {
			const missingVersion: TurnFailed = {
				_tag: "TurnFailed",
				error_type: "agent_version_not_found",
				message: `Agent version ${agentId}@${number} was not found.`,
				terminal: false,
			}
			const preloaded = yield* PreloadedTurnReads
			const record =
				preloaded !== undefined &&
				preloaded.agentId === agentId &&
				preloaded.agentVersion === number &&
				preloaded.agentVersionRecord !== null &&
				(knownWorkspaceId === undefined || preloaded.workspaceId === knownWorkspaceId)
					? preloaded.agentVersionRecord
					: yield* tenants
							.forTenant(knownWorkspaceId ?? (yield* tenants.resolveAgentWorkspace(agentId)))
							.getAgentVersionV2(agentId, number)
			if (record === null) {
				return yield* Effect.fail(missingVersion)
			}
			const version = tenantAgentVersionToSnapshot(record)
			const harness = route ?? version.harness
			if (!isAgentHarness(harness)) {
				return yield* Effect.fail<TurnFailed>({
					_tag: "TurnFailed",
					error_type: "unsupported_harness",
					message: "The pinned agent revision uses a harness that is no longer available.",
					terminal: true,
				})
			}
			return { version, harness }
		})

		const rosterOf = Effect.fn("TurnExecutor.rosterOf")(function* (
			config: AgentSubagents,
			knownWorkspaceId?: WorkspaceId,
		) {
			const agents = yield* Effect.forEach(
				config.agents ?? [],
				(entry) =>
					Effect.gen(function* () {
						const { version: listed } = yield* pinnedVersion(
							entry.agent_id,
							entry.version ?? 0,
							"pi",
							knownWorkspaceId,
						)
						return subagentAgentOf(listed)
					}),
				{ concurrency: 8 },
			)
			return {
				maxConcurrent: config.max_concurrent,
				...(agents.length === 0 ? {} : { agents }),
			}
		})

		type TurnArgs = {
			readonly modelId?: string
			readonly session_id: SessionId
			readonly turn: number
			readonly segment: number
			readonly actionTimeoutSeconds?: number
			readonly toolUrls?: ToolUrls
			readonly verify?: RunVerifyStep
		}

		const toolUrlCall = (
			sessionId: SessionId,
			context: ToolUrls,
			call: HarnessParkedCall,
			url: string,
		): Effect.Effect<ToolUrlRequest | { readonly refused: string }> =>
			Effect.gen(function* () {
				const tenant = tenants.forTenant(context.workspace_id)
				const held = yield* Effect.forEach(
					context.vault_ids,
					(vaultId) => vaultCredentialClaims(tenant, context.workspace_id, vaultId, [], true),
					{ concurrency: 4 },
				)
				return toolUrlRequest({
					session_id: sessionId,
					context,
					call,
					url,
					vaults: held.flatMap((vault) => (vault === null ? [] : [vault])),
					idempotency_key: yield* Effect.promise(() =>
						toolCallIdempotencyKey(sessionId, call.tool_use_id),
					),
				})
			})

		// A repository that could not be cloned is told once a turn; the next turn tries the clone again.
		const recordUnavailableRepositories = (
			args: TurnArgs,
			unavailable: ReadonlyArray<{
				readonly repository: RepositoryMount
				readonly message: string
			}>,
		) =>
			Effect.forEach(
				unavailable,
				({ repository, message }) =>
					Effect.gen(function* () {
						const row = yield* retryRecording(
							sessionClient.forSession(args.session_id).appendEvent({
								eventId: submittedSessionEventId(
									args.session_id,
									`repo-err:${args.turn}:${repository.id}`,
								),
								turn: args.turn,
								type: "session.error",
								payload: {
									type: "session.error",
									turn: args.turn,
									error: {
										type: "repository_unavailable",
										message: `Could not clone ${repository.url}: ${message}`,
										retry_status: { type: "retrying" as const },
										resource_id: repository.id,
									},
								},
							}),
							args.session_id,
						)
						if (bus !== undefined) {
							yield* bus.publish(args.session_id, row)
						}
					}),
				{ discard: true },
			)

		const record = (
			args: TurnArgs,
			outcome: {
				readonly tool_events?: ReadonlyArray<ToolEvent>
				readonly mcp_errors?: ReadonlyArray<McpServerError>
				readonly model_fallbacks?: ReadonlyArray<ModelFallback>
			},
		) =>
			Effect.gen(function* () {
				const stub = sessionClient.forSession(args.session_id)
				for (const mcpError of outcome.mcp_errors ?? []) {
					const row = yield* retryRecording(
						stub.appendEvent({
							eventId: submittedSessionEventId(
								args.session_id,
								`mcp-err:${args.turn}:${mcpError.mcp_server_name}:${mcpError.attempt}`,
							),
							turn: args.turn,
							type: "session.error",
							payload: {
								type: "session.error",
								turn: args.turn,
								error: {
									type: mcpError.type,
									message: mcpError.message,
									retry_status: { type: "retrying" as const },
									mcp_server_name: mcpError.mcp_server_name,
								},
							},
						}),
						args.session_id,
					)
					if (bus !== undefined) {
						yield* bus.publish(args.session_id, row)
					}
				}
				for (const fallback of outcome.model_fallbacks ?? []) {
					const row = yield* retryRecording(
						stub.appendEvent({
							eventId: submittedSessionEventId(
								args.session_id,
								`model-fallback:${args.turn}:${fallback.to}`,
							),
							turn: args.turn,
							type: "session.model_fallback",
							payload: { type: "session.model_fallback", turn: args.turn, ...fallback },
						}),
						args.session_id,
					)
					if (bus !== undefined) {
						yield* bus.publish(args.session_id, row)
					}
				}
				yield* recordSettledToolEvents(
					{
						session_id: args.session_id,
						turn: args.turn,
						segment: args.segment,
					},
					outcome.tool_events ?? [],
				).pipe(
					Effect.provideService(SessionClient, sessionClient),
					bus === undefined ? (e) => e : Effect.provideService(SessionEventBus, bus),
				)
			}).pipe(
				Effect.ensuring(
					Effect.forEach(
						toolFailuresOf(
							outcome.tool_events ?? [],
							outcome.model_fallbacks?.length ? undefined : args.modelId,
						),
						metrics.toolCallFailed,
						{
							discard: true,
						},
					),
				),
			)

		/**
		 * Runs `run`, a call that waits on the host while a turn goes on, and writes each tool call to the event log as
		 * it ends. The settled turn records its calls again under the same event ids, so each is in the log once; a
		 * look that fails costs nothing but the earlier sight of those calls.
		 */
		const whileRecordingToolEvents = <A, E, R>(
			args: TurnArgs & { readonly conversation: string; readonly operationId: string },
			run: Effect.Effect<A, E, R>,
		): Effect.Effect<A, E, R> =>
			Effect.scoped(
				Effect.gen(function* () {
					const interval = yield* ToolEventsPollInterval
					const recorded = new Set<string>()
					const look = Effect.gen(function* () {
						const events = yield* executor.toolEvents(
							args.conversation,
							args.operationId,
							args.segment,
						)
						const ended = events.filter(
							(event) => !recorded.has(`${event.type}:${event.tool_use_id}`),
						)
						yield* recordSettledToolEvents(args, ended).pipe(
							Effect.provideService(SessionClient, sessionClient),
							bus === undefined ? (e) => e : Effect.provideService(SessionEventBus, bus),
						)
						for (const event of ended) {
							recorded.add(`${event.type}:${event.tool_use_id}`)
						}
					}).pipe(
						Effect.ignoreCause({
							log: "Warn",
							message: "Tool events not recorded while the turn ran",
						}),
					)
					yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(interval), look)))
					return yield* run
				}),
			)

		const interruptedTurn = (session_id: SessionId) =>
			sessionClient
				.forSession(session_id)
				.getDetails()
				.pipe(
					Effect.map((details) => details.interrupted),
					Effect.catchDefect(() => Effect.succeed(false)),
				)

		const waitOn = (args: TurnArgs, calls: ReadonlyArray<HarnessParkedCall>) =>
			Effect.gen(function* () {
				const stub = sessionClient.forSession(args.session_id)
				const answers: Array<{
					readonly tool_use_id: string
					readonly answer: typeof HarnessActionAnswer.Type
				}> = []
				for (const call of calls) {
					const confirmationId = toolConfirmationId(args.session_id, call.tool_use_id)
					const kind =
						call.awaits === "result" ? ("custom_tool" as const) : ("confirmation" as const)
					const currentDetails = yield* retryRecording(stub.getDetails(), args.session_id)
					if (!currentDetails.interrupted) {
						const expiresAt =
							args.actionTimeoutSeconds === undefined
								? undefined
								: (yield* Clock.currentTimeMillis) + args.actionTimeoutSeconds * 1000
						const { expires_at } = yield* retryRecording(
							stub.putToolConfirmation({
								id: confirmationId,
								turn: args.turn,
								tool_use_id: call.tool_use_id,
								tool_name: call.name,
								server_name: call.mcp_server_name ?? null,
								input_json: JSON.stringify(call.input),
								...(call.input_schema === undefined
									? {}
									: { input_schema_json: JSON.stringify(call.input_schema) }),
								kind,
								...(expiresAt === undefined ? {} : { expires_at: expiresAt }),
							}),
							args.session_id,
						)
						const eventType =
							kind === "custom_tool" ? "agent.custom_tool_use" : "agent.mcp_tool_use"
						const summary =
							kind === "confirmation"
								? approvalSummary({
										name: call.name,
										server: call.mcp_server_name,
										input: call.input,
									})
								: null
						const row = yield* retryRecording(
							stub.appendEvent({
								eventId: submittedSessionEventId(
									args.session_id,
									`action:${args.turn}:${call.tool_use_id}`,
								),
								turn: args.turn,
								type: eventType,
								payload: {
									type: eventType,
									tool_use_id: call.tool_use_id,
									name: call.name,
									input: call.input,
									...(kind === "confirmation" ? { evaluated_permission: "ask" as const } : {}),
									...(summary === null ? {} : { approval_summary: summary }),
									...(expires_at === null ? {} : { expires_at }),
									// A custom tool waits on no server; an MCP call waits on its server for a confirmation or the person's input.
									...(call.mcp_server_name === undefined ||
									(kind === "custom_tool" && call.mcp_server_name === "")
										? {}
										: { mcp_server_name: call.mcp_server_name }),
									...(call.tool_title === undefined ? {} : { tool_title: call.tool_title }),
									...(call.tool_annotations === undefined
										? {}
										: { tool_annotations: call.tool_annotations }),
									...(call.permission_rule === undefined
										? {}
										: { permission_rule: call.permission_rule }),
									...(call.permission_source === undefined
										? {}
										: { permission_source: call.permission_source }),
									...(call.subagent_id === undefined ? {} : { subagent_id: call.subagent_id }),
								},
							}),
							args.session_id,
						)
						if (bus !== undefined) {
							yield* bus.publish(args.session_id, row)
						}
						const url = kind === "custom_tool" ? args.toolUrls?.urls.get(call.name) : undefined
						if (url !== undefined && args.toolUrls !== undefined) {
							const urlCall = yield* toolUrlCall(args.session_id, args.toolUrls, call, url)
							yield* retryRecording(
								stub.callToolUrl({
									id: confirmationId,
									tool_use_id: call.tool_use_id,
									call: urlCall,
								}),
								args.session_id,
							)
						}
					}
					const state = yield* retryRecording(
						stub.getToolConfirmation(confirmationId),
						args.session_id,
					)
					if (state !== null && state.status === "expired") {
						answers.push({
							tool_use_id: call.tool_use_id,
							answer:
								state.kind === "custom_tool"
									? { type: "result", text: UNANSWERED_RESULT, is_error: true }
									: { type: "confirmation", allow: false, deny_message: "", unanswered: true },
						})
					} else if (state !== null && (state.status === "approved" || state.status === "denied")) {
						const { deny_message = "", edited_input } =
							state.result_json === null ? {} : decodeConfirmationJson(state.result_json)
						answers.push({
							tool_use_id: call.tool_use_id,
							answer: {
								type: "confirmation",
								allow: state.status === "approved",
								deny_message,
								...(edited_input === undefined ? {} : { edited_input }),
							},
						})
					} else if (state !== null && state.status === "returned" && state.result_json !== null) {
						const parsed = parseCustomToolResultJson(state.result_json)
						const resultText = parsed.text ?? ""
						const attached = parsed.images ?? []
						const images =
							attached.length === 0
								? []
								: yield* readTurnImages(
										fileStore,
										tenants,
										attached,
										resultText,
										`The result of ${call.name}`,
										interruptedTurn(args.session_id),
									)
						answers.push({
							tool_use_id: call.tool_use_id,
							answer: {
								type: "result",
								text: resultText,
								...(images.length === 0 ? {} : { images }),
								is_error: parsed.is_error ?? false,
							},
						})
					}
				}
				return answers
			})

		const MISSING_PROVIDER_CREDENTIAL_ERRORS = new Set([
			"native_provider_unavailable",
			"missing_api_key_error",
			"missing_credentials",
		])

		type CredentialFailureContext = {
			readonly workspaceId: WorkspaceId
			readonly agentId: string
			readonly agentVersion: number
			readonly provider: string
			readonly modelCredentialId: string | undefined
		}

		const enrichMissingCredentialError = (
			error: TurnOutcomeError,
			context: CredentialFailureContext | undefined,
		): Effect.Effect<TurnOutcomeError> =>
			Effect.gen(function* () {
				if (
					error._tag !== "TurnFailed" ||
					!MISSING_PROVIDER_CREDENTIAL_ERRORS.has(error.error_type) ||
					context === undefined ||
					context.modelCredentialId !== undefined
				) {
					return error
				}
				const registry = yield* ProviderCredentialRegistry
				if (registry === null) {
					return error
				}
				const matches = yield* listWorkspaceProviderCredentials(
					registry,
					context.workspaceId,
					context.provider,
				).pipe(Effect.catchDefect(() => Effect.succeed([])))
				if (matches.length === 0) {
					return error
				}
				return {
					...error,
					message: `Agent ${context.agentId} version ${context.agentVersion} has no model.provider_credential_id for "${context.provider}". Saved credentials: ${formatSavedProviderCredentials(matches)}. Update the agent with model.provider_credential_id, or configure deployment credentials for ${context.provider}.`,
				}
			})

		// The id names the turn segment, so a checkpoint made again after a restart is announced once.
		const publishCheckpoint = (args: {
			readonly session_id: SessionId
			readonly turn: number
			readonly segment: number
		}) =>
			webhookEvents === undefined
				? Effect.void
				: Effect.gen(function* () {
						const view = yield* readSessionSnapshot(args.session_id)
						if (view === null) {
							return
						}
						yield* announceSaved(webhookEvents.publish)({
							event_id: `evt_workspace_checkpoint_${args.session_id}_${args.turn}_${args.segment}`,
							event_type: "workspace.checkpoint",
							resource_type: "session",
							resource_id: args.session_id,
							workspace_id: view.workspace_id,
							occurred_at: yield* Clock.currentTimeMillis,
							data: { turn: args.turn },
						})
					})

		const settled = (
			args: TurnArgs & {
				readonly conversation: string
				readonly operationId: string
				readonly route: TurnControlRoute | null
				readonly repliesOnly: boolean
				readonly repositoriesLength: number
				readonly hadPause?: boolean
				readonly credentialContext?: CredentialFailureContext
			},
			outcome: RecoveredTurn,
			again: (route: TurnControlRoute) => Effect.Effect<RecoveredTurn, HarnessUnavailable>,
		): Effect.Effect<HarnessReply, TurnOutcomeError | HarnessUnavailable | TurnPaused> =>
			Effect.gen(function* () {
				// The workspace is saved at a turn's end, so its files are what Files, put-back and fork read.
				// A turn that failed or stopped at its limit saves too: what its tools wrote would wait for
				// the machine's sleep, and a session ending there would never show it.
				const checkpointAtEnd = (ended: { readonly tool_events?: ReadonlyArray<unknown> }) => {
					const skipCheckpoint =
						(args.repliesOnly && args.repositoriesLength === 0) ||
						(args.turn === 1 &&
							args.segment === 1 &&
							args.repositoriesLength === 0 &&
							args.hadPause !== true &&
							(ended.tool_events?.length ?? 0) === 0)
					return skipCheckpoint
						? Effect.void
						: workspaces.checkpointWorkspace(args.session_id, { turn: args.turn }).pipe(
								Effect.timeoutOption("6 seconds"),
								Effect.tap((saved) =>
									Option.isSome(saved) ? publishCheckpoint(args) : Effect.void,
								),
								Effect.tapError((error) =>
									Effect.logWarning(
										"Workspace checkpoint failed at end of turn",
										args.session_id,
										error.cause,
									),
								),
								Effect.ignore,
							)
				}
				if (outcome.ok === true) {
					const verification =
						args.verify === undefined
							? undefined
							: args.repliesOnly
								? {
										status: "error" as const,
										exit_code: null,
										duration_ms: 0,
										output_excerpt: "The agent replies only, so it has no machine to verify in.",
									}
								: yield* workspaces
										.verifyWorkspace(args.session_id, { turn: args.turn }, args.verify)
										.pipe(
											Effect.orElseSucceed(() => ({
												status: "error" as const,
												exit_code: null,
												duration_ms: 0,
												output_excerpt: "The session's machine could not be reached.",
											})),
										)
					yield* checkpointAtEnd(outcome)
					yield* record(args, outcome)
					const reply = {
						...outcome.reply,
						...(verification === undefined ? {} : { verification }),
						...(outcome.timing === undefined ? {} : { timing: outcome.timing }),
					}
					return args.repliesOnly ? { ...reply, replies_only: true as const } : reply
				}
				if (outcome.ok === false) {
					yield* checkpointAtEnd(outcome)
					yield* record(args, outcome)
					return yield* Effect.fail(
						yield* enrichMissingCredentialError(outcome.error, args.credentialContext),
					)
				}
				if (outcome.pause_usage !== undefined) {
					return yield* Effect.fail<TurnPaused>({
						_tag: "TurnPaused",
						model_usage: outcome.pause_usage,
					})
				}
				const route = outcome.runtime ?? args.route
				if (route === null) {
					return yield* Effect.fail<HarnessUnavailable>({ _tag: "HarnessUnavailable" })
				}
				yield* record(args, outcome)
				const answers = yield* waitOn(args, outcome.calls)
				if (answers.length > 0) {
					const undelivered = yield* Effect.forEach(answers, ({ tool_use_id, answer }) =>
						withRetry(executor.answerCall(args.conversation, tool_use_id, answer, route)).pipe(
							Effect.map((delivery) => (delivery === "gone" ? tool_use_id : undefined)),
						),
					).pipe(Effect.mapError((): HarnessUnavailable => ({ _tag: "HarnessUnavailable" })))
					const next = yield* again(route)
					if (
						next.ok === "paused" &&
						next.calls.some(({ tool_use_id }) => undelivered.includes(tool_use_id))
					) {
						yield* record(args, next)
						yield* Effect.logError(
							"Harness rejected a tool action it still requires",
							args.conversation,
						)
						return yield* Effect.fail<HarnessUnavailable>({ _tag: "HarnessUnavailable" })
					}
					return yield* settled({ ...args, route, hadPause: true }, next, again)
				}
				// The public pause is the point at which the caller can leave and later resume.
				yield* withRetry(workspaces.checkpointWorkspace(args.session_id, { turn: args.turn })).pipe(
					Effect.mapError((): HarnessUnavailable => ({ _tag: "HarnessUnavailable" })),
				)
				yield* publishCheckpoint(args)
				const pause = outcome.calls.map((call) => call.tool_use_id).join(",")
				const model_usage = yield* withRetry(
					executor.pauseUsage(args.conversation, args.operationId, pause, route, args.segment),
				).pipe(
					Effect.catchTag("HarnessCallFailed", (failure) =>
						executor
							.recoverTurn(args.conversation, args.operationId, route, args.segment)
							.pipe(
								Effect.flatMap((recovered) =>
									recovered?.ok === "paused" && recovered.pause_usage !== undefined
										? Effect.succeed(recovered.pause_usage)
										: Effect.fail(failure),
								),
							),
					),
					Effect.mapError((): HarnessUnavailable => ({ _tag: "HarnessUnavailable" })),
				)
				return yield* Effect.fail<TurnPaused>({ _tag: "TurnPaused", model_usage })
			})

		return {
			runTurn: (args) => {
				const conversation = conversationName(args.session_id, args.runtime?.generation)
				const readTurn = Effect.gen(function* () {
					const sessionView = yield* withRetry(
						sessionViewOf(args.session_id).pipe(
							Effect.catchDefect((defect) =>
								Effect.andThen(
									Effect.logWarning("Session not read yet", args.session_id, defect),
									Effect.fail<HarnessUnavailable>({ _tag: "HarnessUnavailable" }),
								),
							),
						),
					)
					if (sessionView === null) {
						return yield* Effect.fail<TurnInterrupted>({ _tag: "TurnInterrupted" })
					}
					const workspaceId = sessionView.workspace_id
					const pinned = yield* Effect.result(
						pinnedVersion(args.agent_id, args.agent_version, args.runtime?.harness, workspaceId),
					)
					return { sessionView, workspaceId, pinned }
				})
				const settle = Effect.fnUntraced(function* ({
					sessionView,
					workspaceId,
					pinned,
				}: Effect.Success<typeof readTurn>) {
					const startedAt = yield* Clock.currentTimeMillis
					const turnTimeoutMs = Duration.toMillis(
						Duration.fromInputUnsafe(yield* HarnessTurnTimeout),
					)
					const deadlineMarginMs = Duration.toMillis(
						Duration.fromInputUnsafe(yield* HarnessTurnDeadlineMargin),
					)
					const gracefulBudgetMs =
						turnTimeoutMs > deadlineMarginMs ? turnTimeoutMs - deadlineMarginMs : null
					const operationId = turnOperationId(args.turn)

					if (Result.isFailure(pinned) && pinned.failure.error_type === "unsupported_harness") {
						return yield* Effect.fail(pinned.failure)
					}
					const selection =
						args.runtime?.harness ?? (Result.isSuccess(pinned) ? pinned.success.harness : null)
					const repliesOnly =
						Result.isSuccess(pinned) && pinned.success.version.replies_only === true
					const repositories = repositoriesOf(args.resources)
					const toolUrls = new Map(
						Result.isSuccess(pinned)
							? sessionToolConfiguration(
									pinned.success.version,
									decodeSessionOverrides(sessionView.overrides),
								).tools.flatMap((tool) =>
									tool.type === "custom" && tool.url !== undefined
										? [[tool.name, tool.url] as const]
										: [],
								)
							: [],
					)
					const turnArgs = {
						session_id: args.session_id,
						turn: args.turn,
						segment: args.segment,
						...(args.verify === undefined ? {} : { verify: args.verify }),
						conversation,
						operationId,
						route: selection,
						repliesOnly,
						repositoriesLength: repositories.length,
						...(Result.isSuccess(pinned) &&
						pinned.success.version.requires_action_timeout_seconds !== undefined
							? { actionTimeoutSeconds: pinned.success.version.requires_action_timeout_seconds }
							: {}),
						...(toolUrls.size === 0
							? {}
							: {
									toolUrls: {
										urls: toolUrls,
										workspace_id: sessionView.workspace_id,
										agent_id: args.agent_id,
										vault_ids: sessionView.vault_ids,
									},
								}),
					}

					const recover = (route: TurnControlRoute | null) =>
						whileRecordingToolEvents(
							turnArgs,
							withRetry(executor.recoverTurn(conversation, operationId, route, args.segment)),
						).pipe(
							Effect.tapError((error) =>
								Effect.logError("Harness unreachable", conversation, error.cause),
							),
							Effect.mapError((): HarnessUnavailable => ({ _tag: "HarnessUnavailable" })),
						)
					const again = (route: TurnControlRoute) =>
						recover(route).pipe(
							Effect.filterOrFail(
								(outcome): outcome is RecoveredTurn => outcome !== null,
								(): HarnessUnavailable => ({ _tag: "HarnessUnavailable" }),
							),
						)
					const { attempts, baseDelay, interruptTimeout } = yield* HarnessLimits
					const skipInitialRecover =
						args.fresh_dispatch === true && args.segment === 1 && attempts > 0
					const recovered = skipInitialRecover ? null : yield* recover(selection)
					if (recovered !== null) {
						return yield* settled(turnArgs, recovered, again)
					}

					if (Result.isFailure(pinned)) {
						return yield* Effect.fail(pinned.failure)
					}
					const { harness } = pinned.success
					const version = agentInSession(
						pinned.success.version,
						yield* workspaceModelOfSession(tenants, sessionView, pinned.success.version.model.id),
					)
					const gitIdentity = version.git_identity
					const overrides = decodeSessionOverrides(sessionView.overrides)
					const configured = sessionToolConfiguration(version, overrides)
					const modelId = args.runtime?.model.id ?? overrides?.model?.id ?? version.model.id
					const { providers, credentials: savedCredentials } = yield* savedProvidersForModel(
						modelId,
						customProviders,
						workspaceId,
					)
					if (isWorkspaceModelAlias(modelId)) {
						return yield* Effect.fail<TurnFailed>({
							_tag: "TurnFailed",
							error_type: "unknown_model_error",
							message: `${unsetWorkspaceModelMessage(modelId)} Then start a new session, or give this one a model with POST /v1/sessions/{session_id}/runtime.`,
							terminal: false,
						})
					}
					const replacement = yield* replacementForRetired(modelId)
					if (replacement !== undefined) {
						return yield* Effect.fail<TurnFailed>({
							_tag: "TurnFailed",
							error_type: ERROR_CODES.modelRetired,
							message: `${retiredModelMessage(modelId, replacement)} Switch this session with POST /v1/sessions/{session_id}/runtime.`,
							terminal: false,
						})
					}
					const resolved = resolveModelSpecifier(modelId, { customProviders: providers })
					// A model the deployment itself serves needs no saved address.
					const unreachable =
						resolved === null || providers !== customProviders
							? credentialWithoutPublicHost(
									modelId,
									version.model.provider_credential_id || undefined,
									savedCredentials,
								)
							: undefined
					if (unreachable !== undefined) {
						return yield* Effect.fail<TurnFailed>({
							_tag: "TurnFailed",
							error_type: "model_request_failed_error",
							message: `The model "${modelId}" was not asked: the base_url of its saved provider credential ${unreachable.id} is not a public HTTPS address. Save a provider credential with a public base_url and choose it on the agent, or switch this session to another model with POST /v1/sessions/{session_id}/runtime.`,
							terminal: false,
						})
					}
					if (resolved === null) {
						return yield* Effect.fail<TurnFailed>({
							_tag: "TurnFailed",
							error_type: "unknown_model_error",
							message: `Unsupported model "${modelId}". Supported providers: ${supportedProvidersDescription(providers)}.`,
							terminal: true,
						})
					}

					const fallbacks = (overrides?.model?.fallbacks ?? version.model.fallbacks ?? []).flatMap(
						({ id }) => {
							const backup = resolveModelSpecifier(id, { customProviders: providers })
							return backup === null ||
								(backup.provider === resolved.provider && backup.modelId === resolved.modelId)
								? []
								: [{ provider: backup.provider, modelId: backup.modelId }]
						},
					)
					const modelCredentialId =
						version.model.provider_credential_id === ""
							? undefined
							: version.model.provider_credential_id
					const credentialContext: CredentialFailureContext = {
						workspaceId,
						agentId: args.agent_id,
						agentVersion: args.agent_version,
						provider: resolved.provider,
						modelCredentialId,
					}
					const activeTurnArgs = { ...turnArgs, credentialContext, modelId: resolved.modelId }

					const userText = turnText(args.input)
					if (userText.length === 0 && (args.images ?? []).length === 0) {
						return yield* Effect.fail<TurnFailed>({
							_tag: "TurnFailed",
							error_type: "invalid_turn_input",
							message: "Turn contained no user message.",
							terminal: false,
						})
					}

					const images =
						args.images === undefined
							? []
							: yield* readTurnImages(
									fileStore,
									tenants,
									args.images,
									userText,
									`Turn ${args.turn}'s input`,
									interruptedTurn(args.session_id),
								)

					const token = { turn: args.turn }
					const skipWorkspace = repliesOnly && repositories.length === 0
					const preloaded = skipWorkspace ? undefined : yield* PreloadedTurnReads
					const environmentRecord = skipWorkspace
						? null
						: preloaded !== undefined &&
							  preloaded.environmentId === args.environment_id &&
							  preloaded.environmentRecord !== null &&
							  (workspaceId === undefined || preloaded.workspaceId === workspaceId)
							? preloaded.environmentRecord
							: workspaceId !== undefined
								? yield* tenants.forTenant(workspaceId).getEnvironmentV2(args.environment_id)
								: yield* tenants.getEnvironmentById(args.environment_id)
					const environmentConfig = parseTenantEnvironmentConfig(environmentRecord)
					const prepared: WorkspacePreparation = skipWorkspace
						? { ok: true, environment_config: null, machine_credentials: [] }
						: yield* withRetry(
								workspaces
									.prepareWorkspace(
										args.session_id,
										args.first_turn === true ? { ...token, first: true } : token,
										repositories,
										environmentConfig,
										args.environment_id,
										gitIdentity,
										{
											storage: sessionView.storage,
											machine_credentials: sessionView.machine_credentials.length > 0,
										},
									)
									.pipe(Effect.filterOrFail(machineStarted, machineUnavailable)),
							).pipe(
								Effect.tapError((error) =>
									Effect.logError(
										"Workspace unreachable",
										args.session_id,
										error._tag === "HarnessCallFailed" ? error.cause : error.message,
									),
								),
								Effect.catchTags({
									MachineUnavailable: ({ message }) =>
										Effect.fail<TurnFailed>({
											_tag: "TurnFailed",
											error_type: "machine_unavailable",
											message,
											terminal: false,
										}),
									HarnessCallFailed: () =>
										Effect.fail<HarnessUnavailable>({ _tag: "HarnessUnavailable" }),
								}),
							)
					if (!prepared.ok && "interrupted" in prepared) {
						return yield* Effect.fail<TurnInterrupted>({ _tag: "TurnInterrupted" })
					}
					if (!prepared.ok && "resource_id" in prepared) {
						const failed = repositories.find(({ id }) => id === prepared.resource_id)
						return yield* Effect.fail<TurnFailed>({
							_tag: "TurnFailed",
							error_type: "repository_unavailable",
							message: `Could not clone ${failed?.url ?? prepared.resource_id}: ${prepared.message}`,
							terminal: false,
						})
					}
					if (!prepared.ok) {
						return yield* Effect.fail<TurnFailed>({
							_tag: "TurnFailed",
							error_type: "machine_credentials_unavailable",
							message: "The session's machine credentials could not be read. Retry the turn.",
							terminal: false,
						})
					}
					const unavailableRepositories = (prepared.unavailable_repositories ?? []).flatMap(
						(failure) => {
							const repository = repositories.find(({ id }) => id === failure.resource_id)
							return repository === undefined ? [] : [{ repository, message: failure.message }]
						},
					)
					yield* recordUnavailableRepositories(args, unavailableRepositories)
					const mountedRepositories = repositories.filter(
						({ id }) => !unavailableRepositories.some(({ repository }) => repository.id === id),
					)
					const attachedStores = memoryStoresOf(args.resources)
					const [stores, { artifacts, skills, files }] = yield* Effect.all(
						[
							readableMemoryStores(attachedStores).pipe(
								Effect.provideService(TenantClient, tenants),
							),
							readableAttachments(args.resources).pipe(
								Effect.provideService(TenantClient, tenants),
							),
						],
						{ concurrency: 2 },
					)
					const mounts = describeMounts(
						null,
						mountedRepositories,
						stores,
						artifacts,
						skills,
						files,
						{
							repliesOnly,
							hasUnavailableMemoryStores: stores.length < attachedStores.length,
							repositoryNotes: prepared.repository_notes ?? [],
						},
					)
					const machine = repliesOnly
						? null
						: describeMachineCredentials(prepared.machine_credentials)
					const systemContext = [
						repliesOnly ? null : WORKSPACE_PROMPT,
						mounts,
						describeHostFolders(prepared.host_folders),
						describeUnavailableRepositories(unavailableRepositories),
						machine,
						args.system_context,
					]
						.filter(Boolean)
						.join("\n\n")

					if (
						!repliesOnly &&
						configured.mcp_servers.some(({ url }) => !mcpAddressAllowed(url, allowLoopback))
					) {
						return yield* Effect.fail<TurnFailed>({
							_tag: "TurnFailed",
							error_type: "mcp_connection_failed_error",
							message: MCP_ADDRESS_REQUIRED,
							terminal: true,
						})
					}
					const apis = repliesOnly ? [] : openApiServers(configured.tools)
					const toolServers = repliesOnly ? [] : [...configured.mcp_servers, ...apis]
					const opened = sessionView.mcp_server_credentials
					const unbound = toolServers.filter(
						({ name }) => !opened.some((pair) => pair.mcp_server_name === name),
					)
					// A credential saved to one of the session's vaults since it opened binds from this turn.
					const late =
						unbound.length === 0
							? []
							: lateMcpServerCredentials({
									servers: unbound.filter((server) => !apis.includes(server)),
									apis: unbound.filter((server) => apis.includes(server)),
									vaults: (yield* Effect.forEach(sessionView.vault_ids, (vaultId) =>
										vaultCredentialClaims(
											tenants.forTenant(sessionView.workspace_id),
											sessionView.workspace_id,
											vaultId,
											unbound.flatMap((server) => (apis.includes(server) ? [] : [server.url])),
											unbound.some((server) => apis.includes(server)),
										),
									)).flatMap((held) => (held === null ? [] : [held])),
								})
					const activeEnvironment =
						prepared.environment_config === undefined
							? environmentConfig
							: prepared.environment_config
					const environmentNetworking = activeEnvironment?.networking ?? null
					const allowWebSearch =
						!repliesOnly &&
						(environmentNetworking === null || environmentNetworking.type === "unrestricted")
					const connectionRequests = !repliesOnly && sessionView.connect_vault !== undefined
					// An API named for a catalog service is one the person in the conversation can connect.
					const connectable =
						connectionRequests && apis.length > 0
							? (yield* Effect.promise(() => import("../Connection/Catalog.ts"))).connectService
							: undefined
					const mcp = repliesOnly
						? undefined
						: {
								servers: bindMcpServers(
									toolServers,
									[...opened, ...late],
									(server) => configured.mcp_servers.includes(server) && isCatalogMcpServer(server),
								).map((binding) =>
									apis.some(({ name }) => name === binding.name) &&
									connectable !== undefined &&
									connectable(binding.name) !== null
										? { ...binding, connect: binding.name }
										: binding,
								),
								networking: environmentNetworking,
								caller: {
									workspace_id: sessionView.workspace_id,
									agent_id: args.agent_id,
									...(args.actor === undefined ? {} : { actor: args.actor }),
								},
							}

					// A subagent session runs its parent's agent, so its own turns would otherwise start subagents too.
					const isSubagent =
						resourceMetadataFields(sessionView.metadata).metadata[SUBAGENT_PARENT_KEY] !== undefined
					const declaredTools = harnessTools(
						isSubagent
							? configured.tools.filter((tool) => tool.type !== "custom" || tool.url !== undefined)
							: configured.tools,
					)
					const tools = repliesOnly ? undefined : encodeAgentTools(declaredTools)
					const builtins = repliesOnly ? undefined : builtinToolsOf(configured.tools)
					const subagents =
						harness !== "pi" || repliesOnly || version.subagents === null || isSubagent
							? undefined
							: yield* rosterOf(version.subagents, workspaceId)

					const request: HarnessTurnRequest = {
						...(harness === "pi" ? {} : { harness }),
						...(repliesOnly ? { repliesOnly: true as const } : {}),
						operationId,
						turn: args.turn,
						provider: resolved.provider,
						modelId: resolved.modelId,
						...(fallbacks.length === 0 ? {} : { fallbacks }),
						...(modelCredentialId === undefined ? {} : { modelCredentialId }),
						...(overrides?.effort !== undefined
							? { effort: overrides.effort }
							: isAgentEffort(version.model.effort)
								? { effort: version.model.effort }
								: {}),
						system: overrides?.system === undefined ? version.system : overrides.system,
						systemContext,
						...(args.unattended === undefined ? {} : { unattended: args.unattended }),
						text: userText,
						...(images.length === 0 ? {} : { images }),
						...(mcp === undefined ? {} : { mcp }),
						...(tools === undefined ? {} : { tools }),
						...(builtins === undefined ? {} : { builtins }),
						...(subagents === undefined ? {} : { subagents }),
						...(!repliesOnly && activeEnvironment?.browser?.type === "cdp"
							? { browserProvider: "cdp" as const }
							: {}),
						...(!repliesOnly ? { allowWebSearch, networking: environmentNetworking } : {}),
						...(connectionRequests ? { connectionRequests: true as const } : {}),
						...(args.output === undefined ? {} : { output: args.output }),
						...(args.replay === undefined ? {} : { replay: args.replay }),
						streamIdleTimeoutSeconds:
							version.stream_idle_timeout_seconds ?? MAX_AGENT_STREAM_IDLE_TIMEOUT_SECONDS,
						...(gracefulBudgetMs === null ? {} : { scriptsEndAtMs: startedAt + gracefulBudgetMs }),
						...(version.max_identical_tool_calls === undefined
							? {}
							: { maxIdenticalToolCalls: version.max_identical_tool_calls }),
						...(version.max_tool_calls_per_turn === undefined
							? {}
							: { maxToolCalls: version.max_tool_calls_per_turn }),
						unpublishedOperationIds: unpublishedTurns(
							args.last_context_turn ?? args.last_reply_turn,
							args.turn,
						),
						...(args.published === undefined ? {} : { published: args.published }),
					}
					const submitted =
						attempts > 0
							? whileRecordingToolEvents(
									turnArgs,
									withRetry(executor.runTurn(conversation, request)),
								)
							: Effect.fail(new HarnessCallFailed({ cause: "No submission attempts are allowed" }))
					const submittedOutcome = submitted.pipe(
						Effect.catchTag("HarnessCallFailed", (failed) =>
							whileRecordingToolEvents(
								turnArgs,
								executor.recoverTurn(conversation, operationId, harness, args.segment),
							).pipe(
								Effect.delay(baseDelay),
								Effect.filterOrFail(
									(recovered): recovered is HarnessTurnOutcome => recovered !== null,
									() => failed,
								),
							),
						),
						Effect.tapError((error) =>
							Effect.logError("Harness unreachable", conversation, error.cause),
						),
						Effect.mapError((): HarnessUnavailable => ({ _tag: "HarnessUnavailable" })),
					)

					if (gracefulBudgetMs === null) {
						const outcome = yield* submittedOutcome
						return yield* settled(activeTurnArgs, outcome, again)
					}

					const elapsedBeforeSubmit = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt)
					const remainingGracefulMs = Math.max(0, gracefulBudgetMs - elapsedBeforeSubmit)
					const { outcome, timedOut } = yield* Effect.scoped(
						Effect.gen(function* () {
							const submission = yield* Effect.forkScoped(Effect.result(submittedOutcome))
							const raced = yield* Effect.raceFirst(
								Effect.map(Fiber.join(submission), (result) => ({
									_tag: "settled" as const,
									result,
								})),
								Effect.as(Effect.sleep(Duration.millis(remainingGracefulMs)), {
									_tag: "deadline" as const,
								}),
							)
							if (raced._tag === "settled") {
								return {
									outcome: yield* Effect.fromResult(raced.result),
									timedOut: false,
								}
							}
							const durationMs = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt)
							yield* Effect.logWarning("Turn reached its time limit").pipe(
								Effect.annotateLogs({
									session_id: args.session_id,
									turn: args.turn,
									segment: args.segment,
									conversation,
									duration_ms: durationMs,
								}),
							)
							yield* Effect.all(
								[
									Effect.result(withRetry(executor.abortTurn(conversation, operationId, harness))),
									Effect.result(
										withRetry(workspaces.interruptWorkspace(args.session_id, { turn: args.turn })),
									),
								],
								{ concurrency: "unbounded" },
							).pipe(Effect.timeoutOption(interruptTimeout))
							const afterAbort = yield* Fiber.join(submission)
							return {
								outcome: yield* Effect.fromResult(afterAbort),
								timedOut: true,
							}
						}),
					)

					if (!timedOut || outcome.ok === true || outcome.ok === "paused") {
						return yield* settled(activeTurnArgs, outcome, again)
					}
					yield* record(activeTurnArgs, outcome)
					if (outcome.error._tag === "TurnFailed" && outcome.error.terminal) {
						return yield* Effect.fail(
							yield* enrichMissingCredentialError(outcome.error, credentialContext),
						)
					}
					return yield* Effect.fail<TurnFailed>({
						_tag: "TurnFailed",
						error_type: TURN_TIMEOUT,
						message: TURN_TIME_LIMIT_MESSAGE,
						terminal: false,
						...(outcome.error.model_usage === undefined
							? {}
							: { model_usage: outcome.error.model_usage }),
					})
				})
				const bounded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
					Effect.flatMap(settleTimeout, (duration) =>
						Effect.timeoutOrElse(effect, {
							duration,
							orElse: () =>
								Effect.andThen(
									Effect.logError("Harness did not settle the turn in time", conversation),
									Effect.fail<HarnessUnavailable>({ _tag: "HarnessUnavailable" }),
								),
						}),
					)
				return Effect.flatMap(bounded(readTurn), (read) => {
					// The pinned agent version's turn limit, when it sets one, replaces the deployment's. The turn
					// stops gracefully at that limit; the hard deadline is the margin after it.
					const agentTurnSeconds = Result.isSuccess(read.pinned)
						? read.pinned.success.version.turn_timeout_seconds
						: undefined
					const turn = bounded(settle(read))
					return agentTurnSeconds === undefined
						? turn
						: Effect.flatMap(HarnessTurnDeadlineMargin, (margin) =>
								Effect.provideService(
									turn,
									HarnessTurnTimeout,
									Duration.sum(
										Duration.seconds(agentTurnSeconds),
										Duration.fromInputUnsafe(margin),
									),
								),
							)
				})
			},
			interrupt: (args) =>
				Effect.gen(function* () {
					const { interruptTimeout } = yield* HarnessLimits
					const attempts = yield* Effect.all(
						[
							Effect.result(
								Effect.gen(function* () {
									// A runtime switch moves the turn to a later conversation generation.
									const runtime = args.runtime ?? (yield* storedRuntime(args.session_id))
									if (runtime !== undefined) {
										return yield* withRetry(
											executor.abortTurn(
												conversationName(args.session_id, runtime.generation),
												turnOperationId(args.turn),
												runtime.harness,
											),
										)
									}
									const pinned = yield* Effect.result(
										Effect.gen(function* () {
											const session = yield* readSessionSnapshot(args.session_id)
											return session === null
												? null
												: yield* pinnedVersion(
														session.agent_id,
														session.agent_version,
														undefined,
														session.workspace_id,
													)
										}),
									)
									if (
										Result.isFailure(pinned) &&
										pinned.failure._tag === "TurnFailed" &&
										pinned.failure.error_type === "unsupported_harness"
									) {
										return yield* Effect.fail(pinned.failure)
									}
									const selection = Result.isSuccess(pinned)
										? (pinned.success?.harness ?? null)
										: null
									return yield* withRetry(
										executor.abortTurn(
											conversationName(args.session_id),
											turnOperationId(args.turn),
											selection,
										),
									)
								}),
							),
							Effect.result(
								withRetry(workspaces.interruptWorkspace(args.session_id, { turn: args.turn })),
							),
						],
						{ concurrency: "unbounded" },
					).pipe(Effect.timeout(interruptTimeout))
					const failed = attempts.find(Result.isFailure)
					if (failed !== undefined) {
						return yield* Effect.fail(failed.failure)
					}
				}).pipe(
					Effect.tapError((error) =>
						Effect.logError("Interrupt not delivered to the harness", error),
					),
					Effect.mapError((): HarnessUnavailable => ({ _tag: "HarnessUnavailable" })),
				),
			storeRepositoryToken: (args) => {
				const store = workspaces.storeRepositoryToken(
					args.session_id,
					args.resource_id,
					Redacted.value(args.authorization_token),
					args.replace,
				)
				return (args.replace ? store : withRetry(store)).pipe(
					Effect.tapError((error) =>
						Effect.logError("Repository token not stored", args.session_id, error.cause),
					),
					Effect.mapError((): HarnessUnavailable => ({ _tag: "HarnessUnavailable" })),
				)
			},
			eraseSession: ({ session_id, generation }) =>
				Effect.all(
					[
						Effect.forEach(
							[
								conversationName(session_id),
								...Array.from({ length: generation }, (_, index) =>
									conversationName(session_id, index + 1),
								),
							],
							(conversation) => withRetry(executor.eraseConversation(conversation)),
							{ concurrency: 4, discard: true },
						),
						withRetry(workspaces.discardWorkspace(session_id)),
					],
					{ concurrency: "unbounded", discard: true },
				).pipe(
					Effect.tapError((error) =>
						Effect.logError("Session runtime not erased", session_id, error.cause),
					),
					Effect.mapError((): HarnessUnavailable => ({ _tag: "HarnessUnavailable" })),
				),
			discardWorkspace: (args) =>
				withRetry(workspaces.discardWorkspace(args.session_id)).pipe(
					Effect.tap(() => Effect.logInfo(`Workspace discarded ${args.session_id}`)),
					Effect.tapError((error) =>
						Effect.logError(`Workspace not discarded ${args.session_id}`, error.cause),
					),
					Effect.orDie,
				),
		}
	}),
)
