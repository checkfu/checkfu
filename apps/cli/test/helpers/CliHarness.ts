import { ProviderCredentialRegistry } from "@checkfu/api/Connection/ProviderCredentialRegistry"
import { posix } from "node:path"
import { CustomToolFaults, OpenApiImporter } from "@checkfu/api/Http/ToolSchemas"
import { importOpenApi } from "@checkfu/api/OpenApi/OpenApiImport"
import { customToolFaults } from "@checkfu/harnesses/openapi"
import * as Domain from "@alchemy.run/domain"
import { ArtifactBytesKept } from "@checkfu/domain/Artifact/ArtifactBytes.external"
import { FileBytesKept } from "@checkfu/domain/File/FileBytes.external"
import { OutputsUnsaved } from "@checkfu/domain/Session/OutputsSaver.external"
import { SessionInputsUnresolved } from "@checkfu/domain/Automation/SessionInputs.external"
import { WorkflowTool } from "@checkfu/domain/Automation/WorkflowTool.external"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { makeArtifactStoreMemory } from "@checkfu/api/Artifacts/ArtifactStoreMemory"
import { makeArtifactDatabaseMemory } from "@checkfu/api/ArtifactData/ArtifactDatabaseMemory"
import { makeFileStoreMemory } from "@checkfu/api/Files/FileStoreMemory"
import { ArtifactLinksTest } from "@checkfu/api/Content/ArtifactLinks"
import {
	CredentialSecretsLive,
	makeConnectionExecutorLayer,
} from "@checkfu/api/Connection/CredentialCustody"
import { vaultListingQueriesFrom } from "@checkfu/api/Http/Listing"
import { makeApiHandler } from "@checkfu/api/Http/Router"
import { SystemOneNetwork } from "@checkfu/api/Judgment/SystemOne"
import { makeWebhooksTestSupport } from "../../../api/test/helpers/WebhookTestLayer.ts"
import { makeWorkspacesTestSupport } from "@checkfu/api/Workspaces/WorkspaceTestLayer"
import { Checkfu, CheckfuHandlersLive } from "@checkfu/domain/Checkfu.model"
import { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import { MemoryStoreView } from "@checkfu/domain/Memory/MemoryStoreView.view"
import { VaultView } from "@checkfu/domain/Vault/VaultView.view"
import { WebhookEventsNoop } from "@checkfu/domain/Webhook/WebhookEvents.external"
import { boundedHarness } from "@checkfu/domain/Session/Harness.external"
import type {
	HarnessReply,
	HarnessUnavailable,
	TurnFailed,
	TurnInterrupted,
} from "@checkfu/domain/Session/Harness.external"
import { PublishMcpToolResultDecision } from "@checkfu/domain/Session/PublishMcpToolResult.decision"
import { recordToolEvents } from "@checkfu/domain/Session/RecordToolEvents"
import { RequestToolAction } from "@checkfu/domain/Session/RequestToolAction.command"
import { RequestToolActionDecision } from "@checkfu/domain/Session/RequestToolAction.decision"
import { segmentKey } from "@checkfu/domain/Session/RunTurn.saga"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import type { SessionId } from "@checkfu/domain/Session/Session.id"
import type { ToolEvent } from "@checkfu/domain/Session/SessionTypes"
import { ToolConfirmation } from "@checkfu/domain/Session/ToolConfirmation.aggregate"
import * as ByteSize from "effect/ByteSize"
import { toolConfirmationId } from "@checkfu/domain/Session/ToolConfirmation.id"
import { Vaults, VaultsHandlersLive } from "@checkfu/domain/Vaults.model"
import type * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Context from "effect/Context"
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
import * as Queue from "effect/Queue"
import * as Path from "effect/Path"
import * as Predicate from "effect/Predicate"
import * as PlatformError from "effect/PlatformError"
import type * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Sink from "effect/Sink"
import * as Stdio from "effect/Stdio"
import * as Stream from "effect/Stream"
import * as Terminal from "effect/Terminal"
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
	asks: () => [],
}

let temporaryDirectorySequence = 0

export const makeTestServer = (
	handler?: ModelHandler,
	options?: {
		readonly pendingProjectWrites?: boolean
		readonly typesafeKey?: string
		readonly systemOneNetwork?: typeof fetch
		readonly workflowTool?: WorkflowTool["Service"]
	},
) =>
	Effect.gen(function* () {
		const effective: Required<ModelHandler> = {
			generate: handler?.generate ?? defaultModelHandler.generate,
			interrupt: handler?.interrupt ?? defaultModelHandler.interrupt,
			toolEvents: handler?.toolEvents ?? defaultModelHandler.toolEvents,
			asks: handler?.asks ?? defaultModelHandler.asks,
		}
		const HarnessLive = boundedHarness(
			Effect.gen(function* () {
				const sessions = yield* Session
				const requestAction = yield* RequestToolActionDecision
				const confirmations = yield* ToolConfirmation
				const publishResult = yield* PublishMcpToolResultDecision
				return {
					runTurn: (args: ModelTurnInput & { readonly segment: number }) =>
						Effect.gen(function* () {
							const segment = args.segment
							const asks = segment === 1 ? effective.asks(args) : []
							if (asks.length === 0) {
								yield* recordToolEvents({
									segment,
									session_id: args.session_id,
									turn: args.turn,
									events: effective.toolEvents(args),
								}).pipe(
									Effect.provideService(Session, sessions),
									Effect.provideService(ToolConfirmation, confirmations),
									Effect.provideService(PublishMcpToolResultDecision, publishResult),
								)
								return yield* effective.generate(args)
							}
							for (const call of asks) {
								yield* requestAction
									.send(
										new RequestToolAction({
											session_id: args.session_id,
											confirmation_id: toolConfirmationId(args.session_id, call.tool_use_id),
											turn: args.turn,
											model_request_start_id: `${segmentKey(args.session_id, args.turn, segment)}:req:${segment}`,
											tool_use_id: call.tool_use_id,
											name: call.name,
											input: call.input,
											awaits: "confirmation",
											mcp_server_name: call.mcp_server_name,
											display: {},
										}),
										{ commandId: `action:${args.session_id}:${call.tool_use_id}` },
									)
									.pipe(Effect.orDie)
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
		)
		const listingStore = ListingStore.memory
		const webhooksTest = makeWebhooksTestSupport(listingStore)
		const workspacesTest = makeWorkspacesTestSupport(listingStore)
		const CheckfuLive = Checkfu.layer(
			CheckfuHandlersLive.pipe(
				Layer.provide(ArtifactBytesKept),
				Layer.provide(FileBytesKept),
				Layer.provide(OutputsUnsaved),
				Layer.provide(SessionInputsUnresolved),
				Layer.provide(listingStore),
				Layer.provide(WebhookEventsNoop),
				Layer.provide(HarnessLive),
				Layer.provide(
					options?.workflowTool === undefined
						? Layer.empty
						: Layer.succeed(WorkflowTool, options.workflowTool),
				),
			),
		)
		const VaultsLive = Vaults.layer(
			VaultsHandlersLive.pipe(Layer.provide(ListingStore.memory), Layer.provide(WebhookEventsNoop)),
		).pipe(
			Layer.provideMerge(CredentialSecretsLive),
			Layer.provideMerge(
				makeConnectionExecutorLayer({
					put: () => Effect.succeed({ refused: null }),
					putOAuth: () => Effect.succeed({ refused: null }),
					oauthSummary: () => Effect.succeed(null),
					erase: () => Effect.void,
					seal: () => Effect.void,
				}),
			),
		)
		const ServerLayer = Layer.mergeAll(
			webhooksTest.layer,
			workspacesTest.layer,
			VaultsLive,
			vaultListingQueriesFrom(VaultsLive),
			HarnessLive.pipe(Layer.provideMerge(CheckfuLive)),
			makeArtifactStoreMemory().layer,
			makeFileStoreMemory().layer,
			makeArtifactDatabaseMemory().layer,
			ArtifactLinksTest,
			Layer.succeed(CustomToolFaults, (tools, taken) =>
				Effect.succeed(customToolFaults(tools, taken)),
			),
			Layer.succeed(OpenApiImporter, importOpenApi),
			options?.systemOneNetwork === undefined
				? Layer.empty
				: Layer.succeed(SystemOneNetwork, options.systemOneNetwork),
		).pipe(
			Layer.provide(Domain.InMemory),
			Layer.provideMerge(Digest.layerWebCrypto),
			Layer.provideMerge(SecureRandom.layerWebCrypto),
			Layer.provideMerge(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						CHECKFU_API_KEY: TEST_API_KEY,
						...(options?.typesafeKey === undefined
							? {}
							: { TYPESAFE_API_KEY: options.typesafeKey }),
					}),
				),
			),
			Layer.provideMerge(TestRuntimeContext),
		)

		const providerCredentials = yield* ProviderCredentialRegistry
		const apiContext = yield* Layer.build(
			ServerLayer.pipe(
				Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, providerCredentials)),
			),
		)
		const memoryStores = Context.get(apiContext, MemoryStoreView)
		const vaults = Context.get(apiContext, VaultView)
		const api = yield* (
			options?.pendingProjectWrites === true
				? makeApiHandler.pipe(
						Effect.provideService(MemoryStoreView, {
							...memoryStores,
							get: (ref, query) =>
								query?.atLeast === undefined
									? memoryStores.get(ref, query)
									: Effect.fail(new Domain.WaitTimeout({ view: "MemoryStoreView", key: ref.id })),
						}),
						Effect.provideService(VaultView, {
							...vaults,
							get: (ref, query) =>
								query?.atLeast === undefined
									? vaults.get(ref, query)
									: Effect.fail(new Domain.WaitTimeout({ view: "VaultView", key: ref.id })),
						}),
					)
				: makeApiHandler
		).pipe(Effect.provide(apiContext))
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
							.map(String)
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
								stderr: Stream.empty,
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

		return { run }
	})
