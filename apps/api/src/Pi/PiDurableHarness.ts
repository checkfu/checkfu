import type { AgentHarness } from "@checkfu/sdk/Schemas"
import { conversationName } from "../Harness/RuntimeConversation.ts"
import { isAgentHarness } from "@checkfu/sdk/AgentInput"
import { TurnExecutor } from "../Harness/TurnExecutor.ts"
import type {
	RecoveredTurn,
	TurnControlRoute,
	TurnExecutorService,
} from "../Harness/TurnExecutor.ts"
import { MachineCredentialAccess } from "../MachineCredentialAccess.ts"
import { describeMachineCredentials } from "../Workspace/MachineCredentials.ts"
import { resolveHarnessModel, supportsHarnessModel } from "../Harness/AgentHarnessAdmission.ts"
import {
	AgentVersionByNumberView,
	agentVersionLookupKey,
} from "@checkfu/domain/Agent/AgentVersionByNumberView.view"
import { Artifact } from "@checkfu/domain/Artifact/Artifact.aggregate"
import { ArtifactId } from "@checkfu/domain/Artifact/Artifact.id"
import { Environment } from "@checkfu/domain/Environment/Environment.aggregate"
import { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import { File } from "@checkfu/domain/File/File.aggregate"
import { FileId } from "@checkfu/domain/File/File.id"
import { bindMcpServers, encodeAgentTools, openApiServers } from "@checkfu/domain/Mcp/McpServers"
import { DEFAULT_TURN_TIMEOUT_MS, boundedHarness } from "@checkfu/domain/Session/Harness.external"
import type {
	HarnessReply,
	HarnessUnavailable,
	TurnFailed,
	TurnInterrupted,
	TurnPaused,
} from "@checkfu/domain/Session/Harness.external"
import { PublishMcpToolResultDecision } from "@checkfu/domain/Session/PublishMcpToolResult.decision"
import { recordToolEvents } from "@checkfu/domain/Session/RecordToolEvents"
import { RequestToolAction } from "@checkfu/domain/Session/RequestToolAction.command"
import { RequestToolActionDecision } from "@checkfu/domain/Session/RequestToolAction.decision"
import { segmentKey } from "@checkfu/domain/Session/RunTurn.saga"
import { Session, sessionWasAdmitted } from "@checkfu/domain/Session/Session.aggregate"
import type { ToolEvent } from "@checkfu/domain/Session/SessionTypes"
import { ToolConfirmation } from "@checkfu/domain/Session/ToolConfirmation.aggregate"
import { toolConfirmationId } from "@checkfu/domain/Session/ToolConfirmation.id"
import type { SessionId } from "@checkfu/domain/Session/Session.id"
import { SessionView } from "@checkfu/domain/Session/SessionView.view"
import { MAX_MEMORIES_PER_STORE, MAX_MEMORY_CONTENT_BYTES } from "@checkfu/sdk/Schemas"
import {
	artifactsOf,
	filesOf,
	memoryStoresOf,
	repositoriesOf,
	skillsOf,
} from "@checkfu/domain/Session/SessionResource"
import type {
	ArtifactMount,
	FileMount,
	MemoryStoreResource,
	SessionResource,
	SkillMount,
} from "@checkfu/domain/Session/SessionResource"
import * as Context from "effect/Context"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import * as Layer from "effect/Layer"
import * as Schedule from "effect/Schedule"
import * as Result from "effect/Result"
import { MemoryStore } from "@checkfu/domain/Memory/MemoryStore.aggregate"
import { readableMemoryStores } from "../SessionMemoryAccess.ts"
import {
	configuredApiCustomProviders,
	resolveCatalogModel,
	supportedProvidersDescription,
} from "./PiCatalog.ts"
import { turnOperationId } from "../Harness/TurnContract.ts"
import type {
	HarnessActionAnswer,
	HarnessParkedCall,
	HarnessTurnOutcome,
	HarnessTurnRequest,
} from "../Harness/TurnContract.ts"
import { HarnessCallFailed, HarnessLimits } from "../HarnessCall.ts"
import { allowedHostsOf } from "../Workspace/MachineEgress.ts"
import { SessionWorkspaces } from "../Workspace/SessionWorkspaces.ts"
import type { SessionWorkspacesService } from "../Workspace/SessionWorkspaces.ts"
import type { RepositoryMount } from "../Workspace/WorkspaceShapes.ts"

const RECORD_RETRY_CAP = "10 seconds"

const withRetry = <A>(call: Effect.Effect<A, HarnessCallFailed>) =>
	Effect.gen(function* () {
		const { attempts, baseDelay } = yield* HarnessLimits
		return yield* Effect.retry(call, {
			times: attempts - 1,
			schedule: Schedule.exponential(baseDelay).pipe(Schedule.jittered),
		})
	})

export const retryRecording = <A, E, R>(write: Effect.Effect<A, E, R>, session_id: SessionId) =>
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
) => retryRecording(recordToolEvents({ ...args, events }), args.session_id)

export const AgentVersionLookupTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/AgentVersionLookupTimeout",
	{ defaultValue: () => "5 seconds" },
)

export const HarnessTurnTimeout = Context.Reference<Duration.Input>(
	"@checkfu/api/HarnessTurnTimeout",
	{ defaultValue: () => Duration.millis(DEFAULT_TURN_TIMEOUT_MS) },
)

const settleTimeout = Effect.gen(function* () {
	const { settleMargin } = yield* HarnessLimits
	return Duration.sum(
		Duration.fromInputUnsafe(yield* HarnessTurnTimeout),
		Duration.fromInputUnsafe(settleMargin),
	)
})

type TurnOutcomeError = Extract<HarnessTurnOutcome, { readonly ok: false }>["error"]

const unpublishedTurns = (lastReplyTurn: number, turn: number): ReadonlyArray<string> =>
	Array.from({ length: Math.max(0, turn - lastReplyTurn - 1) }, (_, i) =>
		turnOperationId(lastReplyTurn + 1 + i),
	)

const checkoutLabel = ({ checkout }: RepositoryMount): string =>
	checkout === null
		? "default branch"
		: checkout.type === "branch"
			? `branch ${checkout.name}`
			: `commit ${checkout.sha}`

const describeStore = (store: MemoryStoreResource): string =>
	[
		`- ${store.mount_path} (${store.access === "read_only" ? "read-only" : "read and write"}): ${store.name}.`,
		store.description,
		store.instructions ?? "",
	]
		.filter((part) => part.length > 0)
		.join(" ")

export const describeMounts = (
	system: string | null,
	repositories: ReadonlyArray<RepositoryMount>,
	stores: ReadonlyArray<MemoryStoreResource> = [],
	artifacts: ReadonlyArray<ArtifactMount> = [],
	skills: ReadonlyArray<SkillMount> = [],
	files: ReadonlyArray<FileMount> = [],
	hasUnavailableMemoryStores = false,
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
								`- ${repository.mount_path}: ${repository.url} (${checkoutLabel(repository)}${repository.access === "read_only" ? ", read-only: pushing is refused" : ""})`,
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
							...(stores.some(({ access }) => access === "read_write")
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
								`- ${artifact.mount_path}: ${artifact.name} (version ${artifact.version})`,
						),
					].join("\n"),
				]),
		...(files.length === 0
			? []
			: [
					[
						"Files the user gave you, read-only. Read them with the read tool; commands run in the shell cannot see them:",
						...files.map((file) => `- ${file.mount_path} (${file.size} bytes)`),
					].join("\n"),
				]),
		...(skills.length === 0
			? []
			: [
					[
						"Skills in your workspace. Each is a directory of instructions for one kind of task. When a task matches a skill's description, read its SKILL.md before you start:",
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
	const artifactOwners = yield* Artifact
	const fileOwners = yield* File
	const lookups = new Map<string, Effect.Effect<boolean>>()
	for (const { artifact_id } of [...artifacts, ...skills]) {
		lookups.set(
			artifact_id,
			Effect.map(
				artifactOwners.get(ArtifactId.make(artifact_id)),
				({ status }) => status === "active",
			),
		)
	}
	for (const { file_id } of files) {
		lookups.set(
			file_id,
			Effect.map(fileOwners.get(FileId.make(file_id)), ({ status }) => status === "ready"),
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

export const PiDurableHarnessLive = boundedHarness(
	Effect.gen(function* () {
		const agentVersionsByNumber = yield* AgentVersionByNumberView
		const environments = yield* Environment
		const memoryStores = yield* MemoryStore
		const artifactOwners = yield* Artifact
		const fileOwners = yield* File
		const executor = yield* TurnExecutor
		const workspaces = yield* SessionWorkspaces
		const customProviders = yield* configuredApiCustomProviders
		const sessions = yield* Session
		const machineCredentialsOf = yield* MachineCredentialAccess
		const sessionViews = yield* SessionView
		const confirmations = yield* ToolConfirmation
		const requestAction = yield* RequestToolActionDecision
		const publishMcpResult = yield* PublishMcpToolResultDecision

		const pinnedVersion = Effect.fn("TurnExecutor.pinnedVersion")(function* (
			agentId: string,
			number: number,
			route?: AgentHarness,
		) {
			const lookupTimeout = yield* AgentVersionLookupTimeout
			const lookupKey = agentVersionLookupKey(agentId, number)
			const missingVersion: TurnFailed = {
				_tag: "TurnFailed",
				error_type: "agent_version_not_found",
				message: `Agent version ${agentId}@${number} was not found.`,
				terminal: false,
			}
			const version = yield* agentVersionsByNumber
				.waitFor(lookupKey, { version: number }, { timeout: lookupTimeout })
				.pipe(
					Effect.mapError(() => missingVersion),
					Effect.catchDefect(() => Effect.fail(missingVersion)),
				)
			if (version === null) {
				return yield* Effect.fail(missingVersion)
			}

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

		type TurnArgs = {
			readonly session_id: SessionId
			readonly turn: number
			readonly segment: number
		}

		const record = (args: TurnArgs, events: ReadonlyArray<ToolEvent>) =>
			recordSettledToolEvents(
				{
					session_id: args.session_id,
					turn: args.turn,
					segment: args.segment,
				},
				events,
			).pipe(
				Effect.provideService(Session, sessions),
				Effect.provideService(ToolConfirmation, confirmations),
				Effect.provideService(PublishMcpToolResultDecision, publishMcpResult),
			)

		const waitOn = (args: TurnArgs, calls: ReadonlyArray<HarnessParkedCall>) =>
			Effect.gen(function* () {
				const segment = args.segment
				const requestId = `${segmentKey(args.session_id, args.turn, segment)}:req:${segment}`
				const answers: Array<{
					readonly tool_use_id: string
					readonly answer: typeof HarnessActionAnswer.Type
				}> = []
				for (const call of calls) {
					const confirmation_id = toolConfirmationId(args.session_id, call.tool_use_id)
					yield* retryRecording(
						requestAction
							.send(
								new RequestToolAction({
									session_id: args.session_id,
									confirmation_id,
									turn: args.turn,
									model_request_start_id: requestId,
									tool_use_id: call.tool_use_id,
									name: call.name,
									input: call.input,
									awaits: call.awaits,
									mcp_server_name: call.mcp_server_name,
								}),
								{ commandId: `action:${args.session_id}:${call.tool_use_id}` },
							)
							.pipe(
								Effect.catchTag(
									["UnknownModelRequest", "SessionNotFound", "SessionNotRunning", "StaleTurn"],
									() => Effect.void,
								),
							),
						args.session_id,
					)
					const state = yield* confirmations.get(confirmation_id)
					if (state.status === "allowed" || state.status === "denied") {
						answers.push({
							tool_use_id: call.tool_use_id,
							answer: {
								type: "confirmation",
								allow: state.status === "allowed",
								deny_message: state.deny_message,
							},
						})
					} else if (state.status === "returned") {
						answers.push({
							tool_use_id: call.tool_use_id,
							answer: { type: "result", text: state.result_text, is_error: state.result_is_error },
						})
					}
				}
				return answers
			})

		const settled = (
			args: TurnArgs & {
				readonly conversation: string
				readonly operationId: string
				readonly route: TurnControlRoute | null
			},
			outcome: RecoveredTurn,
			again: (route: TurnControlRoute) => Effect.Effect<RecoveredTurn, HarnessUnavailable>,
		): Effect.Effect<HarnessReply, TurnOutcomeError | HarnessUnavailable | TurnPaused> =>
			Effect.gen(function* () {
				if (outcome.ok === true) {
					yield* record(args, outcome.tool_events ?? [])
					return outcome.reply
				}
				if (outcome.ok === false) {
					yield* record(args, outcome.tool_events ?? [])
					return yield* Effect.fail(outcome.error)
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
				yield* record(args, outcome.tool_events ?? [])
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
						yield* record(args, next.tool_events ?? [])
						yield* Effect.logError(
							"Harness rejected a tool action it still requires",
							args.conversation,
						)
						return yield* Effect.fail<HarnessUnavailable>({ _tag: "HarnessUnavailable" })
					}
					return yield* settled({ ...args, route }, next, again)
				}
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
				const settle = Effect.gen(function* () {
					const operationId = turnOperationId(args.turn)

					const pinned = yield* Effect.result(
						pinnedVersion(args.agent_id, args.agent_version, args.runtime?.harness),
					)
					if (Result.isFailure(pinned) && pinned.failure.error_type === "unsupported_harness") {
						return yield* Effect.fail(pinned.failure)
					}
					const selection =
						args.runtime?.harness ?? (Result.isSuccess(pinned) ? pinned.success.harness : null)
					const turnArgs = {
						session_id: args.session_id,
						turn: args.turn,
						segment: args.segment,
						conversation,
						operationId,
						route: selection,
					}

					const recover = (route: TurnControlRoute | null) =>
						withRetry(executor.recoverTurn(conversation, operationId, route, args.segment)).pipe(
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
					const recovered = yield* recover(selection)
					if (recovered !== null) {
						return yield* settled(turnArgs, recovered, again)
					}

					if (Result.isFailure(pinned)) {
						return yield* Effect.fail(pinned.failure)
					}
					const { version, harness } = pinned.success
					const lookupTimeout = yield* AgentVersionLookupTimeout
					const modelId = args.runtime?.model.id ?? version.model.id
					const resolved = resolveHarnessModel(
						harness,
						modelId,
						resolveCatalogModel(modelId, customProviders),
					)
					if (resolved === null || !supportsHarnessModel(harness, resolved, customProviders)) {
						return yield* Effect.fail<TurnFailed>({
							_tag: "TurnFailed",
							error_type: "unknown_model_error",
							message: `Unsupported model "${modelId}". Supported providers: ${supportedProvidersDescription(customProviders)}.`,
							terminal: true,
						})
					}

					const modelCredentialId =
						version.model.provider_credential_id === ""
							? undefined
							: version.model.provider_credential_id
					if (modelCredentialId !== undefined && harness !== "pi") {
						return yield* Effect.fail<TurnFailed>({
							_tag: "TurnFailed",
							error_type: "invalid_provider_credential",
							message: "This agent's dashboard model credential requires the Pi harness.",
							terminal: true,
						})
					}

					const userText = args.input.join("\n")
					if (userText.length === 0) {
						return yield* Effect.fail<TurnFailed>({
							_tag: "TurnFailed",
							error_type: "invalid_turn_input",
							message: "Turn contained no user message.",
							terminal: false,
						})
					}

					const token = { turn: args.turn }
					const repositories = repositoriesOf(args.resources)
					const { config: environmentConfig } = yield* environments.get(
						EnvironmentId.make(args.environment_id),
					)
					const prepared = yield* withRetry(
						workspaces.prepareWorkspace(
							args.session_id,
							token,
							repositories,
							allowedHostsOf(environmentConfig),
							environmentConfig,
						),
					).pipe(
						Effect.tapError((error) =>
							Effect.logError("Workspace unreachable", args.session_id, error.cause),
						),
						Effect.mapError((): HarnessUnavailable => ({ _tag: "HarnessUnavailable" })),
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
					// A workspace from an earlier build omits bindings from its reply.
					const machineCredentials = prepared.ok
						? (prepared.machine_credentials ??
							(yield* machineCredentialsOf(args.session_id).pipe(
								Effect.catchDefect(() => Effect.succeed(null)),
							)))
						: null
					if (!prepared.ok || machineCredentials === null) {
						return yield* Effect.fail<TurnFailed>({
							_tag: "TurnFailed",
							error_type: "machine_credentials_unavailable",
							message: "The session's machine credentials could not be read. Retry the turn.",
							terminal: false,
						})
					}
					const attachedStores = memoryStoresOf(args.resources)
					const [stores, { artifacts, skills, files }] = yield* Effect.all(
						[
							readableMemoryStores(attachedStores).pipe(
								Effect.provideService(MemoryStore, memoryStores),
							),
							readableAttachments(args.resources).pipe(
								Effect.provideService(Artifact, artifactOwners),
								Effect.provideService(File, fileOwners),
							),
						],
						{ concurrency: 2 },
					)
					const mounts = describeMounts(
						null,
						repositories,
						stores,
						artifacts,
						skills,
						files,
						stores.length < attachedStores.length,
					)
					const machine = describeMachineCredentials(machineCredentials)
					const systemContext = [mounts, machine, args.system_context].filter(Boolean).join("\n\n")

					const toolServers = [...version.mcp_servers, ...openApiServers(version.tools)]
					const mcp =
						toolServers.length === 0 || !sessionWasAdmitted(yield* sessions.get(args.session_id))
							? undefined
							: {
									servers: bindMcpServers(
										toolServers,
										(yield* sessionViews
											.waitFor(
												Session.ref(args.session_id),
												{ id: args.session_id },
												{ timeout: lookupTimeout },
											)
											.pipe(
												Effect.orElseSucceed(() => null),
												Effect.filterOrFail(
													(view) => view !== null,
													(): TurnFailed => ({
														_tag: "TurnFailed",
														error_type: "session_not_ready",
														message: `Session ${args.session_id} is not ready yet.`,
														terminal: false,
													}),
												),
											)).mcp_server_credentials,
									),
									networking:
										(prepared.environment_config === undefined
											? environmentConfig
											: prepared.environment_config
										)?.networking ?? null,
								}

					const tools = version.tools.length === 0 ? undefined : encodeAgentTools(version.tools)

					const request: HarnessTurnRequest = {
						...(harness === "pi" ? {} : { harness }),
						operationId,
						turn: args.turn,
						provider: resolved.provider,
						modelId: resolved.modelId,
						...(modelCredentialId === undefined ? {} : { modelCredentialId }),
						system: version.system,
						systemContext,
						...(args.unattended === undefined ? {} : { unattended: args.unattended }),
						text: userText,
						...(mcp === undefined ? {} : { mcp }),
						...(tools === undefined ? {} : { tools }),
						unpublishedOperationIds: unpublishedTurns(args.last_reply_turn, args.turn),
						...(args.published === undefined ? {} : { published: args.published }),
					}
					const { attempts, baseDelay } = yield* HarnessLimits
					const submitted =
						attempts > 0
							? withRetry(executor.runTurn(conversation, request))
							: Effect.fail(new HarnessCallFailed({ cause: "No submission attempts are allowed" }))
					const outcome = yield* submitted.pipe(
						Effect.catchTag("HarnessCallFailed", (failed) =>
							executor.recoverTurn(conversation, operationId, harness, args.segment).pipe(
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

					return yield* settled(turnArgs, outcome, again)
				})
				return Effect.flatMap(settleTimeout, (duration) =>
					Effect.timeoutOrElse(settle, {
						duration,
						orElse: () =>
							Effect.andThen(
								Effect.logError("Harness did not settle the turn in time", conversation),
								Effect.fail<HarnessUnavailable>({ _tag: "HarnessUnavailable" }),
							),
					}),
				)
			},
			interrupt: (args) =>
				Effect.gen(function* () {
					const { interruptTimeout } = yield* HarnessLimits
					const attempts = yield* Effect.all(
						[
							Effect.result(
								Effect.gen(function* () {
									if (args.runtime !== undefined) {
										return yield* withRetry(
											executor.abortTurn(
												conversationName(args.session_id, args.runtime.generation),
												turnOperationId(args.turn),
												args.runtime.harness,
											),
										)
									}
									const pinned = yield* Effect.result(
										Effect.gen(function* () {
											const timeout = yield* AgentVersionLookupTimeout
											const session = yield* sessionViews
												.waitFor(Session.ref(args.session_id), { id: args.session_id }, { timeout })
												.pipe(Effect.catchDefect(() => Effect.succeed(null)))
											return session === null
												? null
												: yield* pinnedVersion(session.agent_id, session.agent_version)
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
			discardWorkspace: (args) =>
				withRetry(workspaces.discardWorkspace(args.session_id)).pipe(
					Effect.tap(() => Effect.logInfo("Workspace discarded", args.session_id)),
					Effect.tapError((error) =>
						Effect.logError("Workspace not discarded", args.session_id, error.cause),
					),
					Effect.orDie,
				),
		}
	}),
)

const NO_WORKSPACES: SessionWorkspacesService = {
	prepareWorkspace: (_sessionId, _token, _repositories, _hosts, config) =>
		Effect.succeed({ ok: true, environment_config: config ?? null, machine_credentials: [] }),
	storeRepositoryToken: () => Effect.void,
	interruptWorkspace: () => Effect.void,
	listOutputs: () => Effect.succeed({ ok: true, files: [], skipped: [] }),
	readOutputs: () => Effect.succeed([]),
	discardWorkspace: () => Effect.void,
}

export const makePiTurnExecutorLayer = (
	turns: Omit<TurnExecutorService, "pauseUsage" | "answerCall"> &
		Partial<Pick<TurnExecutorService, "pauseUsage" | "answerCall">>,
	workspaces: SessionWorkspacesService = NO_WORKSPACES,
) =>
	Layer.mergeAll(
		Layer.succeed(TurnExecutor, {
			pauseUsage: () =>
				Effect.fail(new HarnessCallFailed({ cause: "No turn of this harness pauses" })),
			answerCall: () => Effect.succeed("gone" as const),
			...turns,
		}),
		Layer.succeed(SessionWorkspaces, workspaces),
	)
