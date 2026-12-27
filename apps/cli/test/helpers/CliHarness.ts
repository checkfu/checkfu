import { posix } from "node:path"
import { ArtifactBytesLive } from "@checkfu/api/Artifacts/ArtifactBytesLive"
import { makeArtifactStoreMemory } from "@checkfu/api/Artifacts/ArtifactStoreMemory"
import { makeAuditStoreMemory } from "@checkfu/api/Audit/AuditStore"
import {
	CredentialSecretsLive,
	makeConnectionExecutorLayer,
} from "@checkfu/api/Connection/CredentialCustody"
import { CustodyRewrapper } from "@checkfu/api/Connection/CustodyRewrapper"
import { ProviderCredentialRegistry } from "@checkfu/api/Connection/ProviderCredentialRegistry"
import {
	VaultCustodySettler,
	makeVaultCustodySettler,
} from "@checkfu/api/Connection/VaultCustodySettler"
import { FileBytesLive } from "@checkfu/api/Files/FileBytesLive"
import { makeFileStoreMemory } from "@checkfu/api/Files/FileStoreMemory"
import { ModelImageSupport } from "@checkfu/api/Http/ModelImageSupport"
import { makeApiHandler } from "@checkfu/api/Http/Router"
import { SessionInputsLive } from "@checkfu/api/Http/SessionInputs"
import { ResourceEventsNoop } from "@checkfu/api/ResourceEvents"
import { CustomToolFaults, OpenApiImporter } from "@checkfu/api/Http/ToolSchemas"
import { SystemOneJudgmentLive, SystemOneNetwork } from "@checkfu/api/Judgment/SystemOne"
import { importOpenApi } from "@checkfu/api/OpenApi/OpenApiImport"
import { ModelRetirements } from "@checkfu/api/Pi/PiCatalog"
import { makePiModelImageSupport } from "@checkfu/api/Pi/PiModelImageSupport"
import { makeRepoClientMemory } from "@checkfu/api/Repo/RepoClientMemory"
import { SessionClient } from "@checkfu/api/Session/SessionClient"
import { makeSessionClientMemory } from "@checkfu/api/Session/SessionClientMemory"
import { SessionEventBus, SessionEventBusRemoteLive } from "@checkfu/api/Session/SessionEventBus"
import { SessionRunnerLive } from "@checkfu/api/Session/SessionRunner"
import { readSkill } from "@checkfu/api/Skills/ReadSkill"
import { SkillReader } from "@checkfu/api/Skills/SkillReader"
import { makeTenantClientMemory } from "@checkfu/api/Tenant/TenantClientMemory"
import { TenantListingStore } from "@checkfu/api/Tenant/TenantDataStores"
import { makeUsageStoreMemory } from "@checkfu/api/Usage/UsageStore"
import { makeAutomationClientMemory } from "@checkfu/api/Workflow/AutomationClientMemory"
import { AutomationResourcesLive } from "@checkfu/api/Workflow/AutomationResources"
import { AutomationRunExecutorLive } from "@checkfu/api/Workflow/AutomationRunExecutor"
import { EnvironmentLayerObjects } from "@checkfu/api/Workspace/EnvironmentLayerObjects"
import { WorkflowCode, WorkflowTool } from "@checkfu/domain/Automation"
import {
	OutputsUnsaved,
	boundedHarness,
	submittedSessionEventId,
	toolConfirmationId,
} from "@checkfu/domain/Session"
import type {
	HarnessReply,
	HarnessUnavailable,
	SessionId,
	ToolEvent,
	TurnFailed,
	TurnInterrupted,
} from "@checkfu/domain/Session"
import { WebhookEventsNoop } from "@checkfu/domain/Webhook"
import { customToolFaults } from "@checkfu/pi/openapi"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as ByteSize from "effect/ByteSize"
import type * as Cause from "effect/Cause"
import { ADMISSION_WAIT_MS } from "@checkfu/sdk/Limits"
import * as Clock from "effect/Clock"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Path from "effect/Path"
import * as PlatformError from "effect/PlatformError"
import * as Predicate from "effect/Predicate"
import type * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Queue from "effect/Queue"
import * as Redacted from "effect/Redacted"
import * as Sink from "effect/Sink"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as Terminal from "effect/Terminal"
import { traceTestLayer } from "../../../api/test/helpers/TraceTestLayer.ts"
import { AutomationToolCatalog } from "../../../api/src/Workflow/AutomationTool.ts"
import { makeWebhooksTestSupport } from "../../../api/test/helpers/WebhookTestLayer.ts"
import { runCli } from "../../src/Cli.ts"
import { Checkout, CheckoutResolver } from "../../src/Commands/Deploy.ts"
import type { ResolveCheckout } from "../../src/Commands/Deploy.ts"
import { SigintCoordinator, makeSigintController } from "../../src/Signals.ts"
import type { SigintController } from "../../src/Signals.ts"

const TEST_RUNTIME = {
	Type: "Test",
	id: "test",
	env: {},
	get: () => Effect.undefined,
	set: (id: string) => Effect.succeed(id),
}
const TestRuntimeContext = Layer.succeed(RuntimeContext, TEST_RUNTIME)

// These clients never reach the root-only rewrap sweep.
const noCustodyRewraps = Layer.succeed(CustodyRewrapper, {
	vault: () => Effect.die(new Error("No custody rewrap runs in this harness.")),
	session: () => Effect.die(new Error("No custody rewrap runs in this harness.")),
})
export const TEST_API_KEY = "ck_cli_test_secret"

const notFoundError = (method: string, filePath: string) =>
	PlatformError.systemError({
		_tag: "NotFound",
		module: "FileSystem",
		method,
		pathOrDescriptor: filePath,
	})

const permissionDenied = (method: string, filePath: string) =>
	PlatformError.systemError({
		_tag: "PermissionDenied",
		module: "FileSystem",
		method,
		pathOrDescriptor: filePath,
	})

const toWebRequest = (input: RequestInfo | URL, init?: RequestInit): Request => {
	if (typeof input !== "string" && !("href" in input)) {
		return input
	}
	const body = init?.body
	if (!Predicate.isUint8Array(body)) {
		return new Request(input, init)
	}
	const headers = new Headers(init?.headers)
	headers.set("content-length", String(body.byteLength))
	return new Request(input, { ...init, headers })
}

export interface ModelTurnInput {
	readonly session_id: SessionId
	readonly agent_id: string
	readonly agent_version: number
	readonly environment_id: string
	readonly turn: number
	readonly input: ReadonlyArray<string>
}

export interface ModelHandler {
	readonly generate?: (
		args: ModelTurnInput,
	) => Effect.Effect<HarnessReply, TurnFailed | TurnInterrupted | HarnessUnavailable>
	readonly interrupt?: (args: {
		readonly session_id: SessionId
		readonly turn: number
	}) => Effect.Effect<void, HarnessUnavailable>
	readonly toolEvents?: (args: ModelTurnInput) => ReadonlyArray<ToolEvent>
	/** Names of the MCP servers the turn goes on without. */
	readonly unreachable?: (args: ModelTurnInput) => ReadonlyArray<string>
	readonly asks?: (args: ModelTurnInput) => ReadonlyArray<{
		readonly tool_use_id: string
		readonly name: string
		readonly mcp_server_name: string
		readonly input: Record<string, string>
	}>
}

export interface CliRunOptions {
	readonly env?: Record<string, string>
	readonly stdin?: string | Stream.Stream<Uint8Array, PlatformError.PlatformError>
	readonly stdinIsTerminal?: boolean
	readonly stdoutIsTerminal?: boolean
	readonly stderrIsTerminal?: boolean
	readonly files?: Record<string, string | Stream.Stream<Uint8Array, PlatformError.PlatformError>>
	readonly fileSystem?: Layer.Layer<FileSystem.FileSystem>
	readonly onChmod?: (filePath: string, mode: number) => void
	readonly onRead?: (filePath: string) => void
	readonly readyWithin?: Duration.Input
	readonly checkout?: Partial<Checkout>
	readonly checkoutResolver?: ResolveCheckout
	readonly refuseRemove?: (filePath: string) => boolean
	readonly spawn?: (
		args: ReadonlyArray<string>,
		env: ChildProcess.CommandOptions["env"],
	) => {
		readonly exitCode: number
		readonly stderr?: string
		readonly stdout?: string | Stream.Stream<Uint8Array>
	}
	readonly terminalReads?: ReadonlyArray<Effect.Effect<string, Terminal.QuitError>>
	readonly terminalInputs?: ReadonlyArray<Terminal.UserInput>
	readonly sigintController?: SigintController
	readonly clock?: Clock.Clock
	readonly onStdoutChunk?: (chunk: string) => Effect.Effect<void>
	readonly onStderrChunk?: (chunk: string) => Effect.Effect<void>
	readonly interceptFetch?: (
		next: (request: Request) => Promise<Response>,
		request: Request,
	) => Promise<Response>
}

export interface CliRunResult {
	readonly exitCode: number
	readonly stdout: string
	readonly stderr: string
	readonly errorMessage: string | undefined
}

const defaultModelHandler: Required<ModelHandler> = {
	generate: (args) =>
		Effect.succeed({
			thinking: `Thinking about turn ${args.turn}`,
			text: `Echo: ${args.input.join(" | ")}`,
			input_tokens: 10,
			output_tokens: 5,
			stop_reason: { type: "end_turn" as const },
		}),
	interrupt: () => Effect.void,
	toolEvents: () => [],
	unreachable: () => [],
	asks: () => [],
}

let temporaryDirectorySequence = 0

export const makeTestServer = (
	handler?: ModelHandler,
	options?: {
		readonly configuredProviders?: ReadonlyArray<string>
		readonly pendingProjectWrites?: boolean
		readonly typesafeKey?: string
		readonly systemOneNetwork?: typeof fetch
		readonly workflowTool?: WorkflowTool["Service"]
		readonly workflowCode?: WorkflowCode["Service"]
		readonly toolCatalog?: typeof AutomationToolCatalog.Service
	},
) =>
	Effect.gen(function* () {
		const effective: Required<ModelHandler> = {
			generate: handler?.generate ?? defaultModelHandler.generate,
			interrupt: handler?.interrupt ?? defaultModelHandler.interrupt,
			toolEvents: handler?.toolEvents ?? defaultModelHandler.toolEvents,
			unreachable: handler?.unreachable ?? defaultModelHandler.unreachable,
			asks: handler?.asks ?? defaultModelHandler.asks,
		}
		const tenantClient = makeTenantClientMemory()
		const repoClient = makeRepoClientMemory()
		const sessionClient = makeSessionClientMemory()
		const sessionEventBusLayer = SessionEventBusRemoteLive.pipe(Layer.provide(sessionClient.layer))
		const automationClient = makeAutomationClientMemory()
		const usageStore = makeUsageStoreMemory()
		const auditStore = makeAuditStoreMemory()
		const artifactStore = makeArtifactStoreMemory()
		const fileStore = makeFileStoreMemory()
		const listingStore = TenantListingStore.pipe(Layer.provide(tenantClient.layer))
		const webhooksTest = makeWebhooksTestSupport(tenantClient.layer)
		const skillReaderLayer = Layer.succeed(SkillReader, {
			read: (markdown) => Effect.promise(() => readSkill(markdown)),
		})
		const HarnessLive = boundedHarness(
			Effect.gen(function* () {
				const sessions = yield* SessionClient
				const bus = yield* SessionEventBus
				return {
					runTurn: (args: ModelTurnInput & { readonly segment: number }) =>
						Effect.gen(function* () {
							const stub = sessions.forSession(args.session_id)
							const segment = args.segment
							const asks = segment === 1 ? effective.asks(args) : []
							for (const server of segment === 1 ? effective.unreachable(args) : []) {
								const row = yield* stub.appendEvent({
									eventId: submittedSessionEventId(
										args.session_id,
										`mcp-err:${args.turn}:${server}`,
									),
									turn: args.turn,
									type: "session.error",
									payload: {
										type: "session.error",
										turn: args.turn,
										error: {
											type: "mcp_connection_failed_error",
											message: `Could not reach ${server}.`,
											retry_status: { type: "retrying" },
											mcp_server_name: server,
										},
									},
								})
								yield* bus.publish(args.session_id, row)
							}
							if (asks.length === 0) {
								for (const [index, event] of effective.toolEvents(args).entries()) {
									const isToolUse = event.type === "tool_use"
									const eventType = isToolUse
										? event.mcp_server_name !== undefined
											? "agent.mcp_tool_use"
											: "agent.tool_use"
										: event.mcp === true
											? "agent.mcp_tool_result"
											: "agent.tool_result"
									const row = yield* stub.appendEvent({
										eventId: submittedSessionEventId(
											args.session_id,
											`tool:${args.turn}:${segment}:${index}:${eventType}`,
										),
										turn: args.turn,
										type: eventType,
										payload: {
											...event,
											type: eventType,
											...(isToolUse && event.mcp_server_name !== undefined
												? { evaluated_permission: event.evaluated_permission ?? "allow" }
												: {}),
										},
									})
									yield* bus.publish(args.session_id, row)
								}
								return yield* effective.generate(args)
							}
							for (const call of asks) {
								yield* stub.putToolConfirmation({
									id: toolConfirmationId(args.session_id, call.tool_use_id),
									turn: args.turn,
									tool_use_id: call.tool_use_id,
									tool_name: call.name,
									server_name: call.mcp_server_name,
									input_json: JSON.stringify(call.input),
									kind: "confirmation",
								})
								const row = yield* stub.appendEvent({
									eventId: submittedSessionEventId(
										args.session_id,
										`action:${args.turn}:${call.tool_use_id}`,
									),
									turn: args.turn,
									type: "agent.mcp_tool_use",
									payload: {
										type: "agent.mcp_tool_use",
										tool_use_id: call.tool_use_id,
										name: call.name,
										mcp_server_name: call.mcp_server_name,
										input: call.input,
										evaluated_permission: "ask",
										display: {},
									},
								})
								yield* bus.publish(args.session_id, row)
							}
							return yield* Effect.fail({
								_tag: "TurnPaused" as const,
								model_usage: { input_tokens: 1, output_tokens: 1 },
							})
						}),
					interrupt: effective.interrupt,
					discardWorkspace: () => Effect.void,
					eraseSession: () => Effect.void,
					storeRepositoryToken: () => Effect.void,
				}
			}),
		).pipe(Layer.provide([sessionClient.layer, sessionEventBusLayer]))
		const SessionRunnerRuntimeLive = SessionRunnerLive.pipe(
			Layer.provide([
				sessionClient.layer,
				tenantClient.layer,
				repoClient.layer,
				sessionEventBusLayer,
				usageStore.layer,
				WebhookEventsNoop,
				OutputsUnsaved,
				HarnessLive,
			]),
		)
		const SessionInputsRuntimeLive = SessionInputsLive.pipe(
			Layer.provide([
				tenantClient.layer,
				sessionClient.layer,
				skillReaderLayer,
				fileStore.layer,
				artifactStore.layer,
				ResourceEventsNoop,
			]),
		)
		const AutomationResourcesRuntimeLive = AutomationResourcesLive.pipe(
			Layer.provide([
				ResourceEventsNoop,
				tenantClient.layer,
				repoClient.layer,
				sessionClient.layer,
				SessionRunnerRuntimeLive,
				fileStore.layer,
				artifactStore.layer,
				listingStore,
			]),
		)
		const WorkflowToolLayer =
			options?.workflowTool === undefined
				? Layer.empty
				: Layer.succeed(WorkflowTool, options.workflowTool)
		const AutomationRunExecutorRuntimeLive = AutomationRunExecutorLive.pipe(
			Layer.provide([
				automationClient.layer,
				tenantClient.layer,
				repoClient.layer,
				sessionClient.layer,
				SessionRunnerRuntimeLive,
				SessionInputsRuntimeLive,
				SystemOneJudgmentLive,
				AutomationResourcesRuntimeLive,
				WorkflowToolLayer,
				SecureRandom.layerWebCrypto,
			]),
		)
		const ArtifactBytesRuntimeLive = ArtifactBytesLive.pipe(Layer.provide(artifactStore.layer))
		const FileBytesRuntimeLive = FileBytesLive.pipe(Layer.provide(fileStore.layer))
		const connectionLayer = makeConnectionExecutorLayer({
			put: () => Effect.succeed({ refused: null }),
			putOAuth: () => Effect.succeed({ refused: null }),
			oauthSummary: () => Effect.succeed(null),
			oauthStatus: () => Effect.succeed({ state: "connected" }),
			erase: () => Effect.void,
			seal: () => Effect.void,
		})
		const VaultsLive = Layer.mergeAll(
			CredentialSecretsLive,
			Layer.effect(VaultCustodySettler, makeVaultCustodySettler()),
		).pipe(Layer.provideMerge(connectionLayer))
		const providerCredentials = yield* ProviderCredentialRegistry
		const ServerLayer = Layer.mergeAll(
			Layer.mock(EnvironmentLayerObjects, {}),
			listingStore,
			repoClient.layer,
			sessionEventBusLayer,
			automationClient.layer,
			AutomationRunExecutorRuntimeLive,
			usageStore.layer,
			auditStore.layer,
			webhooksTest.layer,
			WebhookEventsNoop,
			ResourceEventsNoop,
			OutputsUnsaved,
			SessionInputsRuntimeLive,
			SystemOneJudgmentLive,
			AutomationResourcesRuntimeLive,
			WorkflowToolLayer,
			ArtifactBytesRuntimeLive,
			FileBytesRuntimeLive,
			VaultsLive,
			HarnessLive,
			Layer.succeed(CustomToolFaults, (tools, taken) =>
				Effect.succeed(customToolFaults(tools, taken)),
			),
			Layer.effect(ModelImageSupport, makePiModelImageSupport),
			Layer.succeed(OpenApiImporter, importOpenApi),
			// No test may start failing on the day a provider retires the model it happens to name.
			Layer.succeed(ModelRetirements, []),
		).pipe(
			Layer.provideMerge(SessionRunnerRuntimeLive),
			Layer.provideMerge(sessionClient.layer),
			Layer.provideMerge(tenantClient.layer),
			Layer.provideMerge(artifactStore.layer),
			Layer.provideMerge(fileStore.layer),
			Layer.provideMerge(skillReaderLayer),
			Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, providerCredentials)),
			Layer.provideMerge(noCustodyRewraps),
			Layer.provideMerge(traceTestLayer),
			Layer.provide(
				Layer.effectDiscard(
					Effect.addFinalizer(() =>
						Effect.sync(() => {
							tenantClient.close()
							sessionClient.close()
							automationClient.close()
							repoClient.close()
						}),
					),
				),
			),
			Layer.provideMerge(Digest.layerWebCrypto),
			Layer.provideMerge(SecureRandom.layerWebCrypto),
			Layer.provideMerge(
				options?.workflowCode === undefined
					? Layer.empty
					: Layer.succeed(WorkflowCode, options.workflowCode),
			),
			Layer.provideMerge(
				options?.toolCatalog === undefined
					? Layer.empty
					: Layer.succeed(AutomationToolCatalog, options.toolCatalog),
			),
			Layer.provideMerge(
				options?.systemOneNetwork === undefined
					? Layer.empty
					: Layer.succeed(SystemOneNetwork, options.systemOneNetwork),
			),
			Layer.provideMerge(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						CHECKFU_API_KEY: TEST_API_KEY,
						CHECKFU_CONFIGURED_PROVIDERS: JSON.stringify(
							options?.configuredProviders ?? ["anthropic"],
						),
						...(options?.typesafeKey === undefined
							? {}
							: { TYPESAFE_API_KEY: options.typesafeKey }),
					}),
				),
			),
			Layer.provideMerge(TestRuntimeContext),
		)

		const apiContext = yield* Layer.build(ServerLayer)
		const api = yield* makeApiHandler.pipe(Effect.provide(apiContext))
		const runWithApi = Effect.runPromiseWith(apiContext)

		const dispatchWeb = (request: Request): Promise<Response> =>
			runWithApi(
				api.fetch.pipe(
					Effect.provideService(
						HttpServerRequest.HttpServerRequest,
						HttpServerRequest.fromWeb(request),
					),
					Effect.provideService(RuntimeContext, TEST_RUNTIME),
					Effect.map((response) => HttpServerResponse.toWeb(response)),
				),
			)

		const run = (
			args: ReadonlyArray<string>,
			options?: CliRunOptions,
		): Effect.Effect<CliRunResult> =>
			Effect.gen(function* () {
				const stdoutChunks: Array<string> = []
				const stderrChunks: Array<string> = []
				const decoder = new TextDecoder()

				const collectSink = (
					target: Array<string>,
					onChunk?: (chunk: string) => Effect.Effect<void>,
				): Sink.Sink<void, string | Uint8Array, never, PlatformError.PlatformError> =>
					Sink.forEach((chunk: string | Uint8Array) =>
						Effect.gen(function* () {
							const text = typeof chunk === "string" ? chunk : decoder.decode(chunk)
							target.push(text)
							if (onChunk !== undefined) {
								yield* onChunk(text)
							}
						}),
					)

				const stdinStream: Stream.Stream<Uint8Array, PlatformError.PlatformError> =
					options?.stdin === undefined
						? Stream.empty
						: typeof options.stdin === "string"
							? Stream.make(new TextEncoder().encode(options.stdin))
							: options.stdin

				const files = options?.files ?? {}
				const fileSystemLayer = FileSystem.layerNoop({
					readFileString: (filePath) => {
						const entry = files[filePath]
						return typeof entry === "string"
							? Effect.succeed(entry)
							: Effect.fail(
									entry === undefined
										? notFoundError("readFileString", filePath)
										: permissionDenied("readFileString", filePath),
								)
					},
					stream: (filePath) => {
						options?.onRead?.(filePath)
						const entry = files[filePath]
						if (entry === undefined) {
							return Stream.fail(notFoundError("stream", filePath))
						}
						return typeof entry === "string" ? Stream.make(new TextEncoder().encode(entry)) : entry
					},
					stat: (filePath) => {
						const entry = files[filePath]
						if (entry === undefined) {
							return Effect.fail(notFoundError("stat", filePath))
						}
						const size = typeof entry === "string" ? new TextEncoder().encode(entry).byteLength : 0
						return Effect.succeed({
							type: "File",
							mtime: Option.none(),
							atime: Option.none(),
							birthtime: Option.none(),
							dev: 0n,
							ino: Option.none(),
							mode: 0o644,
							nlink: Option.none(),
							uid: Option.none(),
							gid: Option.none(),
							rdev: Option.none(),
							size: ByteSize.bytes(size),
							blksize: Option.none(),
							blocks: Option.none(),
						})
					},
					exists: (filePath) => Effect.succeed(files[filePath] !== undefined),
					writeFileString: (filePath, data, options) =>
						Effect.suspend(() => {
							if (options?.flag === "wx" && files[filePath] !== undefined) {
								return Effect.fail(
									PlatformError.systemError({
										_tag: "AlreadyExists",
										module: "FileSystem",
										method: "writeFileString",
										pathOrDescriptor: filePath,
									}),
								)
							}
							files[filePath] = data
							return Effect.void
						}),
					rename: (from, to) =>
						Effect.sync(() => {
							const entry = files[from]
							if (entry !== undefined) {
								files[to] = entry
								delete files[from]
							}
						}),
					makeTempDirectoryScoped: (options) =>
						Effect.acquireRelease(
							Effect.sync(() => {
								const parent = options?.directory ?? "/tmp"
								const prefix = options?.prefix ?? ""
								let directory: string
								do {
									directory = posix.join(parent, prefix + String(++temporaryDirectorySequence))
								} while (
									Object.keys(files).some(
										(file) => file === directory || file.startsWith(directory + "/"),
									)
								)
								return directory
							}),
							(directory) =>
								Effect.sync(() => {
									for (const file of Object.keys(files)) {
										if (file.startsWith(directory + "/")) {
											delete files[file]
										}
									}
								}),
						),
					makeDirectory: () => Effect.void,
					chmod: (filePath, mode) => Effect.sync(() => options?.onChmod?.(filePath, mode)),
					remove: (filePath) => {
						if (options?.refuseRemove?.(filePath) === true) {
							return Effect.fail(permissionDenied("remove", filePath))
						}
						const entry = files[filePath]
						if (typeof entry !== "string") {
							return Effect.fail(
								entry === undefined
									? notFoundError("remove", filePath)
									: permissionDenied("remove", filePath),
							)
						}
						return Effect.sync(() => {
							delete files[filePath]
						})
					},
				})

				const spawnerLayer = Layer.succeed(
					ChildProcessSpawner.ChildProcessSpawner,
					ChildProcessSpawner.make((command) => {
						if (command._tag !== "StandardCommand") {
							return Effect.die("unused")
						}
						if (options?.spawn === undefined) {
							return Effect.die("unused")
						}
						const [program = "", ...rest] = command.args
							.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg)))
							.filter((arg) => arg !== "--no-env-file" && !arg.startsWith("--config="))
						const result = options.spawn(
							program.endsWith("alchemy-query.ts")
								? [program, "query", ...rest]
								: [program, ...rest],
							command.options.env,
						)
						const stdout =
							result.stdout === undefined || typeof result.stdout === "string"
								? Stream.make(new TextEncoder().encode(result.stdout ?? ""))
								: result.stdout
						const exitCode = ChildProcessSpawner.ExitCode(result.exitCode)
						return Effect.succeed(
							ChildProcessSpawner.makeHandle({
								pid: ChildProcessSpawner.ProcessId(1),
								exitCode: Effect.succeed(exitCode),
								exitStatus: Effect.succeed({ _tag: "Exited", code: exitCode }),
								isRunning: Effect.succeed(false),
								kill: () => Effect.void,
								stdin: Sink.drain,
								stdout,
								stderr:
									result.stderr === undefined
										? Stream.empty
										: Stream.make(new TextEncoder().encode(result.stderr)),
								all: stdout,
								getInputFd: () => Sink.drain,
								getOutputFd: () => Stream.empty,
								unref: Effect.succeed(Effect.void),
							}),
						)
					}),
				)

				const reads = [...(options?.terminalReads ?? [])]
				let readIndex = 0
				const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>()
				yield* Queue.offerAll(input, options?.terminalInputs ?? [])
				yield* Queue.end(input)
				const terminalLayer = Layer.succeed(
					Terminal.Terminal,
					Terminal.make({
						columns: Effect.succeed(80),
						rows: Effect.succeed(24),
						size: Effect.die("unused"),
						readInput: Effect.succeed(input),
						readLine: Effect.suspend(() => {
							const next = reads[readIndex++]
							return next ?? Effect.fail(new Terminal.QuitError())
						}),
						display: (text) =>
							Effect.sync(() => {
								stdoutChunks.push(text)
							}),
					}),
				)

				const customFetch = ((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
					const request = toWebRequest(input, init)
					return options?.interceptFetch
						? options.interceptFetch(dispatchWeb, request)
						: dispatchWeb(request)
				}) as typeof globalThis.fetch

				const envMap =
					options?.env !== undefined
						? options.env
						: {
								CHECKFU_API_KEY: TEST_API_KEY,
								CHECKFU_BASE_URL: "http://localhost:1337",
							}

				const cliLayer = Layer.mergeAll(
					options?.fileSystem ?? fileSystemLayer,
					Path.layer,
					Stdio.layerTest({
						args: Effect.succeed(args),
						stdin: stdinStream,
						stdinIsTerminal: Effect.succeed(options?.stdinIsTerminal ?? false),
						stdoutIsTerminal: Effect.succeed(options?.stdoutIsTerminal ?? false),
						stderrIsTerminal: Effect.succeed(options?.stderrIsTerminal ?? false),
						stdout: () => collectSink(stdoutChunks, options?.onStdoutChunk),
						stderr: () => collectSink(stderrChunks, options?.onStderrChunk),
					}),
					terminalLayer,
					spawnerLayer,
					Layer.succeed(Checkout, {
						root: "/checkout",
						runtime: "bun",
						runtimeEnv: {},
						readyWithin: options?.readyWithin ?? "300 millis",
						...options?.checkout,
					}),
					...(options?.checkoutResolver === undefined
						? []
						: [Layer.succeed(CheckoutResolver, options.checkoutResolver)]),
					FetchHttpClient.layer.pipe(
						Layer.provide(Layer.succeed(FetchHttpClient.Fetch, customFetch)),
					),
					SecureRandom.layerWebCrypto,
					Layer.succeed(SigintCoordinator, options?.sigintController ?? makeSigintController()),
					ConfigProvider.layer(ConfigProvider.fromUnknown(envMap)),
				)

				const runEffect =
					options?.clock !== undefined
						? runCli(args).pipe(
								Effect.provide(cliLayer),
								Effect.provideService(Clock.Clock, options.clock),
							)
						: runCli(args).pipe(Effect.provide(cliLayer))
				const outcome = yield* Effect.result(runEffect)
				return {
					exitCode: outcome._tag === "Success" ? 0 : outcome.failure.exitCode,
					stdout: stdoutChunks.join(""),
					stderr: stderrChunks.join(""),
					errorMessage: outcome._tag === "Failure" ? outcome.failure.message : undefined,
				}
			})

		return {
			run,
			/** Lets the hour end of every message that waits in the session for a running slot. */
			dropQueuedMessages: (sessionId: string) =>
				Effect.map(Clock.currentTimeMillis, (now) =>
					sessionClient.storeFor(sessionId).dropLateInputs(now + ADMISSION_WAIT_MS),
				),
		}
	})
