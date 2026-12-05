import { readFileSync } from "node:fs"
import { makeArtifactDatabaseMemory } from "../../src/ArtifactData/ArtifactDatabaseMemory.ts"
import { makeDataThrottleMemory } from "../../src/ArtifactData/DataThrottle.ts"
import { ArtifactBytesLive } from "../../src/Artifacts/ArtifactBytesLive.ts"
import * as Domain from "@alchemy.run/domain"
import {
	allProviders,
	CUSTOM_PROVIDERS_ENV,
	parseCustomProvidersManifest,
} from "@checkfu/harnesses/providers"
import type { ProviderSpec } from "@checkfu/harnesses/providers"
import { buildPiProvider } from "@checkfu/harnesses/provider-runtime"
import { withDynamicModelLookup } from "@checkfu/harnesses/internal/Providers/Runtime"
import { customToolFaults } from "@checkfu/harnesses/openapi"
import { actionsExtension, customToolsExtension } from "@checkfu/harnesses/internal/Pi/PiActions"
import { makeSessionMcp } from "@checkfu/harnesses/mcp"
import { createCheckfuRegistry } from "@checkfu/harnesses/internal/Pi/PiRefusals"
import {
	AbortGrace,
	abortPiDurableTurn,
	answerPiDurableCall,
	pausePiDurableTurn,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "@checkfu/harnesses/internal/Pi/PiDurableEngine"
import { decodeAgentTools } from "@checkfu/harnesses/session-protocol"
import { builtinToolOf } from "@checkfu/harnesses/internal/Protocol/BuiltinTools"
import type { HarnessTurnRequest } from "@checkfu/harnesses/session-protocol"
import type { TurnFailed } from "@checkfu/domain/Session/Harness.external"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import { ToolConfirmation } from "@checkfu/domain/Session/ToolConfirmation.aggregate"
import type { Api, AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai"
import { createModels } from "@earendil-works/pi-ai/models"
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream"
import type { JsonObject, Registry } from "@earendil-works/pi-durable"
import { expect } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import { SystemOneJudgmentLive, SystemOneNetwork } from "../../src/Judgment/SystemOne.ts"
import { WorkflowHttp } from "@checkfu/domain/Automation/WorkflowHttp.external"
import { AutomationHttpNetwork, makeAutomationHttp } from "../../src/Workflow/AutomationHttp.ts"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Deferred from "effect/Deferred"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Sse from "effect/encoding/Sse"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Schedule from "effect/Schedule"
import { Checkfu, CheckfuHandlersLive } from "@checkfu/domain/Checkfu.model"
import { Webhooks, WebhooksHandlersLive } from "@checkfu/domain/Webhooks.model"
import { WebhookEvents } from "@checkfu/domain/Webhook/WebhookEvents.external"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook/WebhookEvents.external"
import { ArtifactBytesKept } from "@checkfu/domain/Artifact/ArtifactBytes.external"
import { FileBytesKept } from "@checkfu/domain/File/FileBytes.external"
import { ListingStore, makeListingStoreMemory } from "@checkfu/domain/Listing/ListingStore"
import type { CheckfuHttpApiClient } from "@checkfu/sdk/Api"
import { makeCheckfuClientWith } from "../../src/Http/Api.ts"
import { checkCatalogProviderCredentials } from "../../src/Pi/PiCatalog.ts"
import { CustomToolFaults, OpenApiImporter } from "../../src/Http/ToolSchemas.ts"
import { importOpenApi } from "../../src/OpenApi/OpenApiImport.ts"
import type { CustomTool } from "@checkfu/domain/Mcp/McpServers"
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import type { Tool } from "@modelcontextprotocol/server"
import { SessionHarnessLive } from "../../src/Harness/SessionHarness.ts"
import { makeTurnExecutorLayer } from "./TurnExecutorLayer.ts"
import { HarnessCallFailed, HarnessLimits, harnessCall } from "../../src/HarnessCall.ts"
import { makeSessionOutputs, SESSION_OUTPUTS_PATH } from "../../src/Workspace/SessionOutputs.ts"
import { makeOutputsSaver } from "../../src/Files/OutputsSaverLive.ts"
import { SessionInputsLive } from "../../src/Http/SessionInputs.ts"
import { OutputsSaver, OutputsUnsaved } from "@checkfu/domain/Session/OutputsSaver.external"
import { SessionInputsUnresolved } from "@checkfu/domain/Automation/SessionInputs.external"
import { makeArtifactStoreMemory } from "../../src/Artifacts/ArtifactStoreMemory.ts"
import { FileBytesLive } from "../../src/Files/FileBytesLive.ts"
import { makeFileStoreMemory } from "../../src/Files/FileStoreMemory.ts"
import { ArtifactLinksTest } from "../../src/Content/ArtifactLinks.ts"
import type { WebhookHttpSender } from "../../src/Webhooks/WebhookDeliveryEngine.ts"
import { makeWebhookDeliveryStoreMemory } from "../../src/Webhooks/WebhookDeliveryStoreMemory.ts"
import {
	makeInlineWebhookFanoutContinuation,
	makeWebhookEventsLive,
} from "../../src/Webhooks/WebhookEventsLive.ts"
import { WebhookListingQueryLive } from "../../src/Http/Listing.ts"
import { WebhookSigningMasterKeyTest } from "../../src/Webhooks/WebhookSigning.ts"
import type { TurnExecutor } from "../../src/Harness/TurnExecutor.ts"
import type { SessionWorkspaces } from "../../src/Workspace/SessionWorkspaces.ts"
import { SessionArtifactAccess } from "../../src/SessionArtifactAccess.ts"
import { SessionArtifactSaves } from "../../src/SessionArtifactSaves.ts"
import { artifactData } from "../../src/Workspace/ArtifactDataTool.ts"
import { saveArtifact } from "../../src/Workspace/ArtifactTool.ts"
import { SessionMemoryAccess } from "../../src/SessionMemoryAccess.ts"
import { makeArtifactMount, makeFilesMount } from "../../src/Workspace/ArtifactMount.ts"
import type { SessionArtifacts } from "../../src/Workspace/SessionArtifacts.ts"
import { FILE_MOUNT_ROOT } from "@checkfu/domain/Session/SessionResource"
import type { PassthroughMount } from "@cloudflare/computer"
import { makeMemoryMount } from "../../src/Workspace/MemoryMount.ts"
import { makeSessionMemory } from "../../src/Workspace/SessionMemory.ts"
import type {
	PendingReceiptStore,
	PendingReceipts,
	SessionMemory,
	SessionMemoryCalls,
} from "../../src/Workspace/SessionMemory.ts"
import { repositoryTokenGate } from "../../src/Workspace/Repositories.ts"
import { pinWorkspaceEnvironment } from "../../src/Workspace/WorkspaceShapes.ts"
import type {
	RepositoryMount,
	WorkspaceEnvironment,
	WorkspacePreparation,
} from "../../src/Workspace/WorkspaceShapes.ts"
import type { EnvironmentSetup } from "@checkfu/sdk/Schemas"
import { allowedHostsOf } from "../../src/Workspace/MachineEgress.ts"
import { readSkill } from "../../src/Skills/ReadSkill.ts"
import { SkillReader } from "../../src/Skills/SkillReader.ts"
import { createInMemoryPiDurableBackend } from "./InMemoryPiBackend.ts"
import type { InMemoryPiDurableBackend } from "./InMemoryPiBackend.ts"
import type { ExecutionEnv } from "@earendil-works/pi-durable/env"
import { makeVaultsTestLayer } from "./VaultsHarness.ts"
import type { VaultsTestLive } from "./VaultsHarness.ts"

export const TEST_API_KEY = "ck_test_secret_token"

export const TEST_RUNTIME = {
	Type: "Test",
	id: "test",
	env: {},
	get: () => Effect.undefined,
	set: (id: string) => Effect.succeed(id),
}

export const TestRuntimeContext = Layer.succeed(RuntimeContext, TEST_RUNTIME)

export const AUTH_HEADERS = {
	authorization: `Bearer ${TEST_API_KEY}`,
}

export interface RecordedModelCall {
	readonly provider: string
	readonly modelId: string
	readonly systemPrompt: string | undefined
	readonly messageCount: number
	readonly lastUserText: string
}

export const extractSystemText = (context: TranscriptContext): string =>
	context.messages
		.filter((msg) => msg.role === "system")
		.map((msg) => {
			const base = typeof msg.content === "string" ? msg.content : ""
			const sections =
				"sections" in msg && typeof msg.sections === "object" && msg.sections !== null
					? Object.values(msg.sections as Record<string, string>).join("\n")
					: ""
			return [base, sections].filter((s) => s.length > 0).join("\n")
		})
		.join("\n")

export const extractConversationMessageCount = (context: TranscriptContext): number =>
	context.messages.filter((msg) => msg.role === "user" || msg.role === "assistant").length

export const extractLastUserText = (context: TranscriptContext): string => {
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const msg = context.messages[i]
		if (msg?.role === "user") {
			if (typeof msg.content === "string") {
				return msg.content
			}
			return msg.content.map((part) => (part.type === "text" ? part.text : "")).join("")
		}
	}
	return ""
}

export const makeScriptedPiModels = (
	handler: (
		model: Model<Api>,
		context: TranscriptContext,
		signal?: AbortSignal,
	) => Promise<AssistantMessage>,
	customProviders?: ReadonlyArray<ProviderSpec>,
) => {
	const models = createModels({
		authContext: {
			env: () => Promise.resolve("sk-scripted-test"),
			fileExists: () => Promise.resolve(false),
		},
	})

	const streamImpl = (
		model: Model<Api>,
		context: TranscriptContext,
		options?: { readonly signal?: AbortSignal },
	) => {
		const stream = createAssistantMessageEventStream()
		void handler(model, context, options?.signal)
			.then((message) => {
				stream.push({ type: "start", partial: message })
				if (message.stopReason === "error" || message.stopReason === "aborted") {
					stream.push({ type: "error", reason: message.stopReason, error: message })
				} else {
					stream.push({
						type: "done",
						reason: message.stopReason === "length" ? "length" : "stop",
						message,
					})
				}
			})
			.catch((error: unknown) => {
				const errorMsg: AssistantMessage = {
					role: "assistant",
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "error",
					errorMessage: error instanceof Error ? error.message : String(error),
					timestamp: 0,
				}
				stream.push({ type: "error", reason: "error", error: errorMsg })
			})
		return stream
	}

	const testAuth = {
		apiKey: {
			name: "Test API key",
			login: () => Promise.reject(new Error("unused")),
			resolve: () => Promise.resolve({ auth: { apiKey: "sk-test" }, source: "test" }),
		},
	}

	const scriptedStreams = { stream: streamImpl, streamSimple: streamImpl }
	for (const spec of allProviders(customProviders)) {
		models.setProvider(
			buildPiProvider(spec, { env: {} }, { streams: scriptedStreams, auth: testAuth }),
		)
	}
	return withDynamicModelLookup(models, {
		env: {},
		...(customProviders === undefined ? {} : { customProviders }),
	})
}

interface ActionDeliveryHooks {
	beforeRead?: Effect.Effect<void>
	beforeAbort?: Effect.Effect<void>
	onAnswer?: Effect.Effect<void>
}

interface PauseHook {
	before?: (conversation: string) => Effect.Effect<void, HarnessCallFailed>
}

export interface AnswerHook {
	override?: (
		deliver: Effect.Effect<"delivered" | "gone", HarnessCallFailed>,
	) => Effect.Effect<"delivered" | "gone", HarnessCallFailed>
}

export interface TestMcpTool {
	readonly server: string
	readonly name: string
	readonly readOnly?: boolean
	readonly parameters?: Tool["inputSchema"]
	readonly run: (args: unknown) => string | Promise<string>
}

interface FixtureMcpState {
	readonly kv: Map<string, string>
	turn: number
	tools?: string | undefined
	builtins?: HarnessTurnRequest["builtins"]
}

const unexpectedVault = async () => ({ ok: false as const, message: "Unexpected Vault call" })

const fixtureMcpFetch = (tools: ReadonlyArray<TestMcpTool>): typeof fetch => {
	const endpoints = new Map(
		[...new Set(tools.map((tool) => tool.server))].map((name) => [
			`https://${name}.mcp.example/mcp`,
			createMcpHandler(
				() => {
					const server = new McpServer({ name, version: "1.0.0" })
					const inventory = tools.filter((tool) => tool.server === name)
					server.server.registerCapabilities({ tools: {} })
					server.server.setRequestHandler("tools/list", () => ({
						tools: inventory.map((tool) => ({
							name: tool.name,
							description: `${tool.name} on ${tool.server}`,
							inputSchema: tool.parameters ?? { type: "object" },
							...(tool.readOnly === undefined
								? {}
								: { annotations: { readOnlyHint: tool.readOnly } }),
						})),
					}))
					server.server.setRequestHandler("tools/call", async ({ params }) => {
						const tool = inventory.find((candidate) => candidate.name === params.name)
						if (tool === undefined) {
							throw new Error(`Unexpected fixture MCP tool ${params.name}`)
						}
						return { content: [{ type: "text", text: await tool.run(params.arguments) }] }
					})
					return server
				},
				{ legacy: "reject" },
			),
		]),
	)
	return async (input, init) => {
		const request = new Request(input, init)
		const endpoint = endpoints.get(request.url)
		if (endpoint === undefined) {
			throw new Error(`Unexpected fixture MCP endpoint ${request.url}`)
		}
		return endpoint.fetch(request)
	}
}

export const checkfuWithHarness = <E, R>(
	executor: Layer.Layer<TurnExecutor | SessionWorkspaces, E, R>,
	harness = SessionHarnessLive,
) => {
	const hosted = Checkfu.layer(
		CheckfuHandlersLive.pipe(
			Layer.provide(ArtifactBytesKept),
			Layer.provide(FileBytesKept),
			Layer.provide(OutputsUnsaved),
			Layer.provide(SessionInputsUnresolved),
			Layer.provide(ListingStore.memory),
			Layer.provide(harness),
		),
	).pipe(Layer.provide(executor))
	return Layer.mergeAll(
		hosted,
		SessionHarnessLive.pipe(Layer.provide(executor), Layer.provide(hosted)),
	)
}

const memoryRel = (path: string) => path.slice("/mnt/memory/".length)
const repositoryKey = (sessionId: string, resourceId: string) => `${sessionId}/${resourceId}`

const filesIn = (mount: PassthroughMount, root: string) => ({
	list: async () =>
		((await mount.readdir("", { recursive: true })) ?? [])
			.filter((entry) => entry.type === "file")
			.map((entry) => `${root}/${entry.name}`)
			.toSorted(),
	read: async (path: string, range?: { readonly offset: number; readonly length: number }) => {
		const read = await mount.readFile(
			path.slice(root.length + 1),
			range === undefined ? undefined : { range },
		)
		return read === null ? null : await new Response(read.body).text()
	},
})

export const makePiDurableTestLayer = (
	handler: (
		model: Model<Api>,
		context: TranscriptContext,
		signal?: AbortSignal,
	) => Promise<AssistantMessage>,
	{
		env: envOverrides = {
			CHECKFU_API_KEY: TEST_API_KEY,
			OPENAI_API_KEY: "sk-openai-test",
			ANTHROPIC_API_KEY: "sk-anthropic-test",
		},
		platform = Domain.InMemory,
		registry,
		executionEnv,
		vaults,
		harnessSessions = (sessions) => sessions,
		artifactDatabase = makeArtifactDatabaseMemory(),
		dataThrottleNow,
		beforePrepare,
		interruptTimeout = "50 millis",
		mcpTools,
		builtinTools,
		webhookSender,
		webhookAutoDrain,
		webhookPublicationCompleted,
		systemOneNetwork = fetch,
		automationHttpNetwork = fetch,
	}: {
		readonly env?: Record<string, string>
		readonly platform?: typeof Domain.InMemory
		readonly registry?: () => Registry
		readonly executionEnv?: ExecutionEnv
		readonly vaults?: typeof VaultsTestLive
		readonly artifactDatabase?: ReturnType<typeof makeArtifactDatabaseMemory>
		readonly dataThrottleNow?: Effect.Effect<number>
		readonly harnessSessions?: (sessions: Session["Service"]) => Session["Service"]
		readonly beforePrepare?: (turn: number) => Effect.Effect<void>
		readonly interruptTimeout?: Duration.Input
		readonly mcpTools?: ReadonlyArray<TestMcpTool>
		readonly builtinTools?: Parameters<Registry["install"]>[0]
		readonly webhookSender?: WebhookHttpSender
		readonly webhookAutoDrain?: boolean
		readonly webhookPublicationCompleted?: (event: WebhookEventPublication) => void
		readonly systemOneNetwork?: typeof fetch
		readonly automationHttpNetwork?: typeof fetch
	} = {},
) => {
	const fetchMcp = mcpTools === undefined ? undefined : fixtureMcpFetch(mcpTools)
	const savedTools = new Map<string, FixtureMcpState>()
	const sessionTools = (sessionId: string) => {
		if (fetchMcp === undefined) {
			return {}
		}
		const state = savedTools.get(sessionId) ?? { kv: new Map<string, string>(), turn: 0 }
		savedTools.set(sessionId, state)
		const declared = () => (state.tools === undefined ? [] : decodeAgentTools(state.tools))
		const mcp = makeSessionMcp({
			kv: { get: (key) => state.kv.get(key), put: (key, value) => state.kv.set(key, value) },
			vaults: { list: unexpectedVault, call: unexpectedVault, api: unexpectedVault },
			admittedTurn: () => state.turn,
			agentTools: declared,
			fetch: fetchMcp,
		})
		const registry = createCheckfuRegistry()
		const install = () => {
			for (const extension of mcp.extensions()) {
				// These tests start with the connector tools already loaded.
				registry.install({
					...extension,
					tools: extension.tools?.map(({ deferred: _deferred, ...tool }) => tool) ?? [],
				})
			}
			registry.install(
				customToolsExtension(
					declared().filter((tool): tool is CustomTool => tool.type === "custom"),
				),
			)
		}
		install()
		if (builtinTools !== undefined) {
			registry.install(builtinTools)
		}
		const toolOf = (name: string) => builtinToolOf(state.builtins, name) ?? mcp.toolOf(name)
		registry.install(actionsExtension(toolOf))
		return {
			registry,
			mcpToolOf: toolOf,
			publishMcp: async (request: HarnessTurnRequest) => {
				state.turn = request.turn
				state.tools ??= request.tools
				state.builtins = request.builtins
				const published = request.mcp !== undefined && mcp.publish(request.turn, request.mcp)
				install()
				return published && mcp.undiscovered()
			},
			discoverMcp: async (request: HarnessTurnRequest, signal?: AbortSignal) => {
				await mcp.discover(request.turn, signal)
				install()
			},
		}
	}
	interface SessionObject {
		readonly backend: InMemoryPiDurableBackend
		readonly gone: Deferred.Deferred<never, HarnessCallFailed>
	}
	const objects = new Map<string, Promise<SessionObject>>()
	const resets: Array<string> = []
	const customProviders =
		envOverrides[CUSTOM_PROVIDERS_ENV] === undefined
			? []
			: parseCustomProvidersManifest(envOverrides[CUSTOM_PROVIDERS_ENV], {
					allowLoopbackHttp: envOverrides.CHECKFU_LOCAL_DEV === "local-dev",
				})
	const open = async (
		sessionId: string,
		storage?: InMemoryPiDurableBackend["storage"],
	): Promise<SessionObject> => {
		const gone = Deferred.makeUnsafe<never, HarnessCallFailed>()
		const tools = sessionTools(sessionId)
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(handler, customProviders),
			undefined,
			tools.registry ?? registry?.(),
			(provider) =>
				checkCatalogProviderCredentials(provider, { env: envOverrides }, customProviders).ok,
			{
				...(storage === undefined ? {} : { storage }),
				...(executionEnv === undefined ? {} : { env: executionEnv }),
				...(tools.publishMcp === undefined ? {} : { publishMcp: tools.publishMcp }),
				...(tools.mcpToolOf === undefined ? {} : { mcpToolOf: tools.mcpToolOf }),
				reset: Effect.andThen(
					Effect.promise(async () => {
						const serving = await objects.get(sessionId)
						if (serving?.gone === gone) {
							resets.push(sessionId)
							serving.backend.retire()
							objects.set(sessionId, open(sessionId, serving.backend.storage))
						}
					}),
					Effect.andThen(
						Deferred.fail(gone, new HarnessCallFailed({ cause: "object reset in test" })),
						Effect.never,
					),
				),
			},
		)
		return {
			backend:
				tools.discoverMcp === undefined ? backend : { ...backend, discoverMcp: tools.discoverMcp },
			gone,
		}
	}
	const getObject = (sessionId: string) => {
		let existing = objects.get(sessionId)
		if (existing === undefined) {
			existing = open(sessionId)
			objects.set(sessionId, existing)
		}
		return existing
	}
	const onObject = <A>(
		sessionId: string,
		call: (backend: InMemoryPiDurableBackend) => Effect.Effect<A>,
	): Effect.Effect<A, HarnessCallFailed> =>
		Effect.gen(function* () {
			const { backend, gone } = yield* Effect.promise(() => getObject(sessionId))
			const running = yield* Effect.forkDetach(harnessCall(call(backend)))
			return yield* Effect.raceFirst(Fiber.join(running), Deferred.await(gone))
		}).pipe(Effect.provideService(AbortGrace, "30 millis"))

	const requests: Array<HarnessTurnRequest> = []
	const forgetPiState = async (sessionId: string) => {
		const existing = objects.get(sessionId)
		objects.delete(sessionId)
		await (await existing)?.backend.close()
	}

	const unreachable = new Set<string>()
	const erasedConversations: Array<string> = []
	const pausing: PauseHook = {}
	const actionDelivery: ActionDeliveryHooks = {}
	const answering: AnswerHook = {}
	const conversations: Array<string> = []
	const discardedWorkspaces: Array<string> = []
	const workspaces = new Map<string, Map<string, string>>()
	const workspaceFiles = (sessionId: string) => {
		const existing = workspaces.get(sessionId)
		if (existing !== undefined) {
			return existing
		}
		const files = new Map<string, string>()
		workspaces.set(sessionId, files)
		return files
	}
	const encoder = new TextEncoder()
	const outputWalks: Array<{ readonly limit: number; readonly found: number }> = []
	const failingOutputReads = new Set<string>()
	const sessionOutputs = (sessionId: string, onRead?: (file: string) => void) => {
		const files = workspaceFiles(sessionId)
		const bytesOf = (file: string) => {
			const content = files.get(file)
			return content === undefined
				? Promise.reject(Object.assign(new Error(`no such file: ${file}`), { code: "ENOENT" }))
				: Promise.resolve(encoder.encode(content))
		}
		return makeSessionOutputs({
			list: (limit) => {
				const directory = SESSION_OUTPUTS_PATH
				if (files.has(directory)) {
					outputWalks.push({ limit, found: 0 })
					return Promise.reject(
						Object.assign(new Error(`not a directory: ${directory}`), { code: "ENOTDIR" }),
					)
				}
				const found = new Map<string, "file" | "dir">()
				for (const file of files.keys()) {
					if (file.startsWith(`${directory}/`)) {
						found.set(file, "file")
						for (
							let parent = file.slice(0, file.lastIndexOf("/"));
							parent !== directory;
							parent = parent.slice(0, parent.lastIndexOf("/"))
						) {
							if (!found.has(parent)) {
								found.set(parent, "dir")
							}
						}
					}
				}
				const entries = [...found]
					.toSorted(([a], [b]) => (a < b ? -1 : 1))
					.slice(0, limit)
					.map(([path, type]) => ({ path: path.slice(directory.length + 1), type }))
				outputWalks.push({ limit, found: entries.length })
				return Promise.resolve(entries)
			},
			read: (path, limit) => {
				const file = `${SESSION_OUTPUTS_PATH}/${path}`
				onRead?.(file)
				return failingOutputReads.has(file)
					? Promise.reject(Object.assign(new Error(`cannot read ${file}`), { code: "EIO" }))
					: bytesOf(file).then((bytes) => bytes.subarray(0, limit))
			},
		})
	}
	const outputListReads: Array<string> = []
	const outputReads: Array<{
		readonly sessionId: string
		readonly paths: ReadonlyArray<string>
	}> = []
	let beforeOutputsRead: ((sessionId: string) => void | Promise<void>) | undefined
	const enteredTurns = new Map<string, number>()
	const superseded = (sessionId: string, turn: number) => (enteredTurns.get(sessionId) ?? 0) > turn
	const savedTurns: Array<string> = []
	type SaveArgs = Parameters<OutputsSaver["Service"]["save"]>[0]
	let save: ((args: SaveArgs) => Effect.Effect<void>) | undefined
	const saveOutputs = (args: SaveArgs) =>
		Effect.suspend(() => save?.(args) ?? Effect.die(new Error("no saver yet")))
	const OutputsSaverRecorded = OutputsSaver.toLayer(
		Effect.map(makeOutputsSaver, (saver) => {
			save = (args) =>
				saver
					.save(args)
					.pipe(
						Effect.ensuring(Effect.sync(() => savedTurns.push(`${args.session_id}:${args.turn}`))),
					)
			return { save: (args: SaveArgs) => saveOutputs(args) }
		}),
	)
	const preparedWorkspaces: Array<{
		readonly sessionId: string
		readonly repositories: ReadonlyArray<RepositoryMount>
		readonly allowedHosts: ReadonlyArray<string> | null
		readonly setup: EnvironmentSetup | null
	}> = []
	const workspaceCalls: Array<string> = []
	const workspaceEnvironments = new Map<string, WorkspaceEnvironment>()
	const refusedWorkspaces = new Set<string>()
	const repositoryTokens = new Map<string, string>()
	const tokens = Effect.runSync(repositoryTokenGate((key) => repositoryTokens.has(key)))
	const preparations: Array<WorkspacePreparation> = []
	const beforeTokenStored: Array<() => Promise<Response>> = []
	const tokenDeliveries: Array<string> = []
	let memoryCalls:
		| {
				readonly access: Effect.Success<typeof SessionMemoryAccess>
				readonly artifacts: Effect.Success<typeof SessionArtifactAccess>
				readonly saves: Effect.Success<typeof SessionArtifactSaves>
				readonly run: <A>(effect: Effect.Effect<A>) => Promise<A>
		  }
		| undefined
	const memoryCallsLive = Layer.effectDiscard(
		Effect.gen(function* () {
			const access = yield* SessionMemoryAccess
			const artifacts = yield* SessionArtifactAccess
			const saves = yield* SessionArtifactSaves
			const services = yield* Effect.context<never>()
			memoryCalls = {
				access,
				artifacts,
				saves,
				run: (effect) => Effect.runPromiseWith(services)(effect),
			}
		}),
	)
	const built = () => {
		if (memoryCalls === undefined) {
			throw new Error("The test layer is not built yet.")
		}
		return memoryCalls
	}
	const run = <A, E>(
		effect: (access: Effect.Success<typeof SessionMemoryAccess>) => Effect.Effect<A, E>,
	) => built().run(Effect.orDie(effect(built().access)))
	const sessionArtifacts = (sessionId: string): SessionArtifacts => ({
		mounts: () => built().run(Effect.orDie(built().artifacts.artifactMounts(sessionId))),
		files: (mountPath, path) =>
			built().run(Effect.orDie(built().artifacts.artifactFiles(sessionId, mountPath, path))),
		read: (mountPath, path, offset, length) =>
			built().run(
				Effect.orDie(built().artifacts.artifactRead(sessionId, mountPath, path, offset, length)),
			),
	})
	const artifactFiles = (sessionId: string, root = "/mnt/artifacts") =>
		filesIn(makeArtifactMount(root, sessionArtifacts(sessionId), 100_000), root)
	const sessionArtifactData = (sessionId: string, turn: number, args: unknown) =>
		artifactData(args, {
			ask: (name, request) =>
				built().run(built().saves.sessionArtifactData(sessionId, turn, name, request)),
			defaultKey: crypto.randomUUID(),
			writeResult: async (text) => {
				const path = `/mnt/artifact-data-results/${crypto.randomUUID()}.json`
				workspaceFiles(sessionId).set(path, text)
				return path
			},
		})
	const saveSessionArtifact = (
		sessionId: string,
		turn: number,
		name: string,
		directory: string,
		madeFrom?: string,
	) => {
		const files = workspaceFiles(sessionId)
		const encoder = new TextEncoder()
		return saveArtifact(
			madeFrom === undefined ? { name, directory } : { name, directory, made_from: madeFrom },
			{
				capture: (root) => ({
					list: async () => {
						const inside = [...files.keys()].filter((path) => path.startsWith(`${root}/`))
						if (inside.length === 0) {
							throw Object.assign(new Error("Directory is missing."), { code: "ENOENT" })
						}
						return inside.map((path) => ({
							path: path.slice(root.length + 1),
							type: "file",
							size: encoder.encode(files.get(path) ?? "").byteLength,
						}))
					},
					read: async (path, limit) =>
						encoder.encode(files.get(`${root}/${path}`) ?? "").subarray(0, limit),
				}),
				checkSource: (mount, paths) =>
					built().run(built().saves.sessionArtifactSourceCheck(sessionId, turn, mount, paths)),
				saveFile: (capturePath, bytes) =>
					built().run(built().saves.sessionFileSave(sessionId, turn, capturePath, bytes)),
				saveArtifact: (artifactName, entries, source) =>
					built().run(
						built().saves.sessionArtifactSave(sessionId, turn, artifactName, entries, source),
					),
			},
		)
	}
	const uploadedFiles = (sessionId: string) =>
		filesIn(makeFilesMount(FILE_MOUNT_ROOT, sessionArtifacts(sessionId), 100_000), FILE_MOUNT_ROOT)
	const heldReceipts = new Map<string, PendingReceipts>()
	const receiptsOf = (sessionId: string): PendingReceiptStore => ({
		get: () => heldReceipts.get(sessionId),
		put: (pending) => {
			heldReceipts.set(sessionId, pending)
		},
	})
	const sessionMemoryCalls = (sessionId: string): SessionMemoryCalls => ({
		mounts: () => run((access) => access.memoryMounts(sessionId)),
		list: (name, after) => run((access) => access.memoryList(sessionId, name, after)),
		stat: (name, path) => run((access) => access.memoryStat(sessionId, name, path)),
		read: (name, path) => run((access) => access.memoryRead(sessionId, name, path)),
		readRange: (name, path, range) =>
			run((access) => access.memoryReadRange(sessionId, name, path, range)),
		write: (name, path, content, exclusive) =>
			run((access) => access.memoryWrite(sessionId, name, path, content, exclusive)),
		remove: (name, path, expected) =>
			run((access) => access.memoryRemove(sessionId, name, path, expected)),
	})
	const sessionMemoryOf = (sessionId: string): SessionMemory =>
		makeSessionMemory(sessionMemoryCalls(sessionId), receiptsOf(sessionId))
	const memoryMounts = new Map<string, ReturnType<typeof makeMemoryMount>>()
	const memoryFiles = (sessionId: string) => {
		let mount = memoryMounts.get(sessionId)
		if (mount === undefined) {
			mount = makeMemoryMount(sessionMemoryOf(sessionId))
			memoryMounts.set(sessionId, mount)
		}
		const served = mount
		return {
			write: async (path: string, content: string) => {
				await served.writeFile?.(memoryRel(path), new Blob([content]).stream(), {})
			},
			mkdir: async (path: string, recursive = false) => {
				await served.mkdir?.(memoryRel(path), { recursive })
			},
			remove: async (path: string, recursive = false) => {
				await served.rm?.(memoryRel(path), { recursive })
			},
			rename: async (from: string, to: string) => {
				await served.rename?.(memoryRel(from), memoryRel(to), {})
			},
			read: async (path: string) => {
				const read = await served.readFile(memoryRel(path))
				return read === null ? null : await new Response(read.body).text()
			},
			list: async () =>
				((await served.readdir("", { recursive: true })) ?? [])
					.filter((entry) => entry.type === "file")
					.map((entry) => `/mnt/memory/${entry.name}`)
					.toSorted(),
		}
	}
	const executorLayer = makeTurnExecutorLayer(
		{
			recoverTurn: (conversation, operationId, _route, segment) =>
				Effect.suspend(() =>
					unreachable.has(conversation)
						? Effect.fail(new HarnessCallFailed({ cause: "unreachable in test" }))
						: !objects.has(conversation)
							? Effect.succeed(null)
							: onObject(conversation, (backend) =>
									recoverPiDurableTurn(backend, operationId, segment),
								),
				),
			runTurn: (conversation, request) =>
				Effect.suspend(() => {
					if (unreachable.has(conversation)) {
						return Effect.fail(new HarnessCallFailed({ cause: "unreachable in test" }))
					}
					requests.push(request)
					conversations.push(conversation)
					enteredTurns.set(
						conversation,
						Math.max(enteredTurns.get(conversation) ?? 0, request.turn),
					)
					return onObject(conversation, (backend) => runPiDurableTurn(backend, request))
				}),
			pauseUsage: (conversation, operationId, pause, _route, segment) =>
				onObject(conversation, (backend) =>
					pausePiDurableTurn(backend, operationId, pause, segment),
				).pipe(Effect.tap(() => pausing.before?.(conversation) ?? Effect.void)),
			answerCall: (conversation, toolUseId, answer) =>
				Effect.suspend(() =>
					unreachable.has(conversation)
						? Effect.fail(new HarnessCallFailed({ cause: "unreachable in test" }))
						: (() => {
								const deliver = (actionDelivery.onAnswer ?? Effect.void).pipe(
									Effect.andThen(
										onObject(conversation, (backend) =>
											answerPiDurableCall(backend, toolUseId, answer),
										),
									),
								)
								return answering.override?.(deliver) ?? deliver
							})(),
				),
			eraseConversation: (conversation) =>
				Effect.suspend(() =>
					unreachable.has(conversation)
						? Effect.fail(new HarnessCallFailed({ cause: "unreachable in test" }))
						: Effect.promise(async () => {
								erasedConversations.push(conversation)
								await forgetPiState(conversation)
							}),
				),
			abortTurn: (conversation, operationId) =>
				Effect.suspend(() =>
					unreachable.has(conversation)
						? Effect.never
						: (actionDelivery.beforeAbort ?? Effect.void).pipe(
								Effect.andThen(
									onObject(conversation, (backend) =>
										Effect.asVoid(abortPiDurableTurn(backend, operationId)),
									),
								),
							),
				),
		},
		{
			prepareWorkspace: (sessionId, token, repositories, hosts, config) =>
				Effect.gen(function* (): Effect.fn.Return<WorkspacePreparation> {
					workspaceCalls.push(`prepare ${sessionId} ${token.turn}`)
					yield* beforePrepare?.(token.turn) ?? Effect.void
					if (refusedWorkspaces.has(sessionId)) {
						return { ok: false, interrupted: true }
					}
					const environment = pinWorkspaceEnvironment(
						workspaceEnvironments.get(sessionId),
						token,
						hosts,
						config,
					)
					workspaceEnvironments.set(sessionId, environment)
					for (const repository of repositories) {
						if (
							repository.requires_token &&
							!(yield* tokens.awaitToken(repositoryKey(sessionId, repository.id)))
						) {
							return {
								ok: false,
								resource_id: repository.id,
								message: "Repository token was not stored.",
							}
						}
					}
					preparedWorkspaces.push({
						sessionId,
						repositories,
						allowedHosts:
							environment.config === undefined
								? environment.hosts
								: allowedHostsOf(environment.config),
						setup: environment.config?.setup ?? null,
					})
					return (
						preparations.shift() ?? {
							ok: true,
							machine_credentials: [],
							...(environment.config === undefined
								? {}
								: { environment_config: environment.config }),
						}
					)
				}),
			interruptWorkspace: (sessionId, token) =>
				Effect.sync(() => {
					workspaceCalls.push(`interrupt ${sessionId} ${token.turn}`)
				}),
			checkpointWorkspace: () => Effect.void,
			storeRepositoryToken: (sessionId, resourceId, token, replace) =>
				Effect.suspend(() => {
					tokenDeliveries.push(token)
					return unreachable.has(sessionId) || unreachable.has("*")
						? Effect.fail(new HarnessCallFailed({ cause: "unreachable in test" }))
						: Effect.void
				}).pipe(
					Effect.andThen(
						Effect.gen(function* () {
							yield* Effect.promise(async () => beforeTokenStored.shift()?.())
							const key = repositoryKey(sessionId, resourceId)
							if (replace || !repositoryTokens.has(key)) {
								repositoryTokens.set(key, token)
								yield* tokens.stored(key)
							}
						}),
					),
				),
			discardWorkspace: (sessionId) =>
				Effect.sync(() => {
					discardedWorkspaces.push(sessionId)
					workspaces.get(sessionId)?.clear()
				}),
			listOutputs: (sessionId, turn) =>
				Effect.tryPromise({
					try: async () =>
						superseded(sessionId, turn)
							? null
							: sessionOutputs(sessionId, (file) => outputListReads.push(file)).list(),
					catch: (cause) => new HarnessCallFailed({ cause }),
				}),
			readOutputs: (sessionId, turn, files) =>
				Effect.tryPromise({
					try: async () => {
						outputReads.push({ sessionId, paths: files.map(({ path }) => path) })
						await beforeOutputsRead?.(sessionId)
						return superseded(sessionId, turn) ? null : sessionOutputs(sessionId).read(files)
					},
					catch: (cause) => new HarnessCallFailed({ cause }),
				}),
		},
	)

	const artifactStore = makeArtifactStoreMemory()
	const fileStore = makeFileStoreMemory()
	const dataThrottle = makeDataThrottleMemory(dataThrottleNow)
	const listingMemory = makeListingStoreMemory()
	const listingStore = listingMemory.layer
	const WebhooksLive = Webhooks.layer(WebhooksHandlersLive.pipe(Layer.provide(listingStore)))
	const WebhookListingLive = WebhookListingQueryLive.pipe(Layer.provide(WebhooksLive))
	const webhookDeliveries = makeWebhookDeliveryStoreMemory({
		...(webhookSender === undefined ? {} : { sender: webhookSender }),
		...(webhookAutoDrain === undefined ? {} : { autoDrain: webhookAutoDrain }),
	})
	const WebhookDeliveriesLive = webhookDeliveries.layer.pipe(
		Layer.provide(WebhooksLive),
		Layer.provide(WebhookSigningMasterKeyTest),
		Layer.provide(Mac.layerWebCrypto),
	)
	const WebhookFanoutRuntimeLive = makeInlineWebhookFanoutContinuation(listingMemory.page).pipe(
		Layer.provide(WebhooksLive),
		Layer.provide(WebhookDeliveriesLive),
		Layer.provide(Digest.layerWebCrypto),
	)
	const webhookEvents = makeWebhookEventsLive(listingMemory.page).pipe(
		Layer.provide(WebhooksLive),
		Layer.provide(WebhookDeliveriesLive),
		Layer.provide(WebhookFanoutRuntimeLive),
		Layer.provide(Digest.layerWebCrypto),
	)
	const WebhookEventsRuntimeLive =
		webhookPublicationCompleted === undefined
			? webhookEvents
			: Layer.effect(
					WebhookEvents,
					Effect.map(WebhookEvents, (events) => ({
						publish: (event) =>
							events
								.publish(event)
								.pipe(Effect.tap(() => Effect.sync(() => webhookPublicationCompleted(event)))),
					})),
				).pipe(Layer.provide(webhookEvents))
	const HarnessLive = SessionHarnessLive.pipe(
		Layer.provide(
			Layer.effect(
				ToolConfirmation,
				Effect.map(ToolConfirmation, (confirmations) => ({
					...confirmations,
					get: (id) =>
						Effect.suspend(() =>
							Effect.andThen(actionDelivery.beforeRead ?? Effect.void, confirmations.get(id)),
						),
				})),
			),
		),
		Layer.provide(
			Layer.effect(
				Session,
				Effect.gen(function* () {
					return harnessSessions(yield* Session)
				}),
			),
		),
	)
	const CheckfuLive = Checkfu.layer(
		CheckfuHandlersLive.pipe(
			Layer.provide(listingStore),
			Layer.provide(HarnessLive),
			Layer.provide(
				ArtifactBytesLive.pipe(
					Layer.provide(artifactStore.layer),
					Layer.provide(artifactDatabase.layer),
				),
			),
			Layer.provide(FileBytesLive.pipe(Layer.provide(fileStore.layer))),
			Layer.provide(OutputsSaverRecorded.pipe(Layer.provide(fileStore.layer))),
			Layer.provide(SessionInputsLive),
			Layer.provide(SystemOneJudgmentLive),
			Layer.provide(WorkflowHttp.toLayer(makeAutomationHttp())),
			Layer.provide(WebhookEventsRuntimeLive),
		),
	).pipe(Layer.provide(executorLayer))
	const PiProviderLive = SessionHarnessLive.pipe(
		Layer.provide(executorLayer),
		Layer.provide(CheckfuLive),
	)

	const closeAll = async () => {
		const pending = [...objects.values()]
		objects.clear()
		const results = await Promise.allSettled(
			pending.map(async (object) => {
				await (await object).backend.close()
			}),
		)
		const firstFailure = results.find(
			(result): result is PromiseRejectedResult => result.status === "rejected",
		)
		if (firstFailure !== undefined) {
			throw firstFailure.reason
		}
	}

	const vaultsLayer =
		vaults ??
		makeVaultsTestLayer({
			webhookEvents: WebhookEventsRuntimeLive.pipe(Layer.provide(platform)),
		}).layer
	const CustomToolFaultsLive = Layer.succeed(CustomToolFaults, (tools, taken) =>
		Effect.succeed(customToolFaults(tools, taken)),
	)
	const OpenApiImporterLive = Layer.succeed(OpenApiImporter, importOpenApi)
	const base = Layer.mergeAll(
		WebhooksLive,
		WebhookListingLive,
		WebhookDeliveriesLive,
		WebhookSigningMasterKeyTest,
		Mac.layerWebCrypto,
		CheckfuLive,
		PiProviderLive,
		CustomToolFaultsLive,
		OpenApiImporterLive,
		ArtifactLinksTest,
	).pipe(
		Layer.provideMerge(artifactStore.layer),
		Layer.provideMerge(fileStore.layer),
		Layer.provideMerge(artifactDatabase.layer),
		Layer.provideMerge(dataThrottle.layer),
		Layer.provideMerge(
			Layer.succeed(SkillReader, { read: (markdown) => Effect.promise(() => readSkill(markdown)) }),
		),
		Layer.provideMerge(
			Layer.succeed(HarnessLimits, {
				attempts: 2,
				baseDelay: "1 millis",
				interruptTimeout,
				settleMargin: "50 millis",
			}),
		),
		Layer.provide(platform),
		Layer.provide(Layer.effectDiscard(Effect.addFinalizer(() => Effect.promise(closeAll)))),
		Layer.provideMerge(vaultsLayer),
		Layer.provideMerge(Digest.layerWebCrypto),
		Layer.provideMerge(SecureRandom.layerWebCrypto),
		Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromUnknown(envOverrides))),
		Layer.provideMerge(Layer.succeed(SystemOneNetwork, systemOneNetwork)),
		Layer.provideMerge(Layer.succeed(AutomationHttpNetwork, automationHttpNetwork)),
		Layer.provideMerge(TestRuntimeContext),
	)
	const layer = memoryCallsLive.pipe(Layer.provideMerge(base))

	const restartPi = async (sessionId: string) => {
		const serving = await objects.get(sessionId)
		if (serving === undefined) {
			return
		}
		serving.backend.retire()
		const reopened = open(sessionId, serving.backend.storage)
		objects.set(sessionId, reopened)
		await reopened
	}

	return {
		layer,
		executorLayer,
		closeAll,
		restartPi,
		requests,
		forgetPiState,
		unreachable,
		erasedConversations,
		pausing,
		actionDelivery,
		answering,
		conversations,
		resets,
		artifactStore,
		fileStore,
		artifactDatabase,
		dataThrottle,
		webhookDeliveries,
		recordListing: listingMemory.record,
		discardedWorkspaces,
		workspaceFiles,
		outputReads,
		outputListReads,
		outputWalks,
		failingOutputReads,
		savedTurns,
		saveOutputs,
		setBeforeOutputsRead: (run: (sessionId: string) => void | Promise<void>) => {
			beforeOutputsRead = run
		},
		preparedWorkspaces,
		workspaceCalls,
		refusedWorkspaces,
		repositoryTokens,
		preparations,
		beforeTokenStored,
		tokenDeliveries,
		memoryFiles,
		sessionMemoryCalls,
		artifactFiles,
		uploadedFiles,
		saveSessionArtifact,
		sessionArtifactData,
		sessionArtifactSaves: () => built().saves,
		runInWorld: <A>(effect: Effect.Effect<A>) => built().run(effect),
	}
}

const openApiJsonPath = import.meta.url.endsWith(".ts")
	? "../../public/openapi.json"
	: "../../../public/openapi.json"

export const openApiDocument = <Document>(): Document =>
	JSON.parse(readFileSync(new URL(openApiJsonPath, import.meta.url), "utf8")) as Document

export const sendRequest = (
	fetchEffect: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		never,
		HttpServerRequest.HttpServerRequest | RuntimeContext
	>,
	input: {
		readonly method: string
		readonly path: string
		readonly body?: unknown
		readonly rawBody?: string | ReadableStream<Uint8Array>
		readonly headers?: Record<string, string>
	},
) =>
	Effect.gen(function* () {
		const body =
			input.rawBody ?? (input.body === undefined ? undefined : JSON.stringify(input.body))
		const init: RequestInit = {
			method: input.method,
			headers: {
				...(body === undefined ? {} : { "content-type": "application/json" }),
				...input.headers,
			},
			...(body === undefined ? {} : { body, duplex: "half" }),
		}
		const webRequest = new Request(`http://localhost${input.path}`, init)
		const response = yield* fetchEffect.pipe(
			Effect.provideService(
				HttpServerRequest.HttpServerRequest,
				HttpServerRequest.fromWeb(webRequest),
			),
			Effect.provideService(RuntimeContext, TEST_RUNTIME),
		)
		return HttpServerResponse.toWeb(response)
	})

export const makeApiTestClient = (
	fetchEffect: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		never,
		HttpServerRequest.HttpServerRequest | RuntimeContext
	>,
): Effect.Effect<CheckfuHttpApiClient<never, never>> =>
	makeCheckfuClientWith({
		baseUrl: "http://localhost",
		httpClient: makeApiTestHttpClient(fetchEffect),
	})

export const makeApiTestHttpClient = (
	fetchEffect: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		never,
		HttpServerRequest.HttpServerRequest | RuntimeContext
	>,
) =>
	HttpClient.make((request, url) =>
		Effect.gen(function* () {
			const headers = new Headers(request.headers)
			if (!headers.has("authorization") && !headers.has("x-api-key")) {
				headers.set("authorization", `Bearer ${TEST_API_KEY}`)
			}
			const body =
				request.body._tag === "Uint8Array" ? new Uint8Array(request.body.body) : undefined
			const webRequest = new Request(url.toString(), {
				method: request.method,
				headers,
				...(body === undefined ? {} : { body }),
			})
			const response = yield* fetchEffect.pipe(
				Effect.provideService(
					HttpServerRequest.HttpServerRequest,
					HttpServerRequest.fromWeb(webRequest),
				),
				Effect.provideService(RuntimeContext, TEST_RUNTIME),
			)
			return HttpClientResponse.fromWeb(request, HttpServerResponse.toWeb(response))
		}),
	)

export type SseEventData = JsonObject & { readonly type: string }

export interface SseFrame {
	readonly id: string
	readonly event: string
	readonly data: SseEventData
}

export const readSseUntil = async (
	response: Response,
	predicate: (event: SseEventData) => boolean,
): Promise<Array<SseFrame>> => {
	const reader = response.body?.getReader()
	if (!reader) {
		throw new Error("Expected SSE response body stream")
	}
	const decoder = new TextDecoder()
	const collected: Array<SseFrame> = []
	let done = false
	const parser = Sse.makeParser((parsed) => {
		if (done || parsed._tag !== "Event") {
			return
		}
		const data = JSON.parse(parsed.data) as SseEventData
		collected.push({ id: parsed.id ?? "", event: parsed.event, data })
		if (predicate(data)) {
			done = true
			parser.reset()
		}
	})

	try {
		while (!done) {
			const chunk = await reader.read()
			if (chunk.done) {
				break
			}
			const error = parser.feed(decoder.decode(chunk.value, { stream: true }))
			if (error !== undefined) {
				throw error
			}
		}
		if (done) {
			await reader.cancel()
		} else {
			const tailError = parser.feed(decoder.decode())
			if (tailError !== undefined) {
				throw tailError
			}
		}
	} finally {
		reader.releaseLock()
	}
	return collected
}

export const makeAssistantReply = (
	model: Model<Api>,
	thinking: string | null,
	text: string,
	inputTokens: number,
	outputTokens: number,
): AssistantMessage => ({
	role: "assistant",
	content: [
		...(thinking === null ? [] : [{ type: "thinking" as const, thinking }]),
		{ type: "text" as const, text },
	],
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: inputTokens,
		output: outputTokens,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: inputTokens + outputTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 0,
})

export const createIdleSession = (
	apiFetch: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		never,
		HttpServerRequest.HttpServerRequest | RuntimeContext
	>,
	system?: string,
) =>
	Effect.gen(function* () {
		const agentRes = yield* sendRequest(apiFetch, {
			method: "POST",
			path: "/v1/agents",
			headers: AUTH_HEADERS,
			body: { name: "Agent", model: "gpt-4o-mini", ...(system === undefined ? {} : { system }) },
		})
		const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }
		const envRes = yield* sendRequest(apiFetch, {
			method: "POST",
			path: "/v1/environments",
			headers: AUTH_HEADERS,
			body: { name: "Env" },
		})
		const env = (yield* Effect.promise(() => envRes.json())) as { id: string }
		const sessionRes = yield* sendRequest(apiFetch, {
			method: "POST",
			path: "/v1/sessions",
			headers: AUTH_HEADERS,
			body: { agent: agent.id, environment_id: env.id },
		})
		return (yield* Effect.promise(() => sessionRes.json())) as {
			id: string
			environment_id: string
		}
	})

export const providerError = (error: { readonly _tag: string }): TurnFailed => {
	if (error._tag !== "TurnFailed") {
		throw new Error(`expected a provider error, got ${error._tag}`)
	}
	return error as TurnFailed
}

export const waitForSession = (
	apiFetch: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		never,
		HttpServerRequest.HttpServerRequest | RuntimeContext
	>,
	sessionId: string,
	predicate: (session: { readonly status: string; readonly turn: number }) => boolean,
	description = "session did not reach expected state",
) =>
	Effect.gen(function* () {
		const poll = Effect.gen(function* () {
			const res = yield* sendRequest(apiFetch, {
				method: "GET",
				path: `/v1/sessions/${sessionId}`,
				headers: AUTH_HEADERS,
			})
			return (yield* Effect.promise(() => res.json())) as {
				readonly status: string
				readonly turn: number
			}
		})
		const current = yield* poll.pipe(
			Effect.repeat({
				schedule: Schedule.spaced("5 millis"),
				times: 400,
				until: predicate,
			}),
		)
		if (!predicate(current)) {
			return yield* Effect.die(new Error(description))
		}
		return current
	})

export const sendAndSettle = (
	apiFetch: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		never,
		HttpServerRequest.HttpServerRequest | RuntimeContext
	>,
	sessionId: string,
	texts: ReadonlyArray<string>,
	turn: number,
) =>
	Effect.gen(function* () {
		const sent = yield* sendRequest(apiFetch, {
			method: "POST",
			path: `/v1/sessions/${sessionId}/events`,
			headers: AUTH_HEADERS,
			body: {
				events: texts.map((text) => ({
					type: "user.message",
					content: [{ type: "text", text }],
				})),
			},
		})
		expect(sent.status).toBe(200)
		yield* waitForSession(
			apiFetch,
			sessionId,
			(current) => current.status === "idle" && current.turn === turn,
			`turn ${turn} did not settle`,
		)
	})
