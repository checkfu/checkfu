import { readFileSync } from "node:fs"
import { runsFromSource } from "../../src/Compatibility.ts"
import { ArtifactBytesLive } from "../../src/Artifacts/ArtifactBytesLive.ts"
import { CUSTOM_PROVIDERS_ENV, parseCustomProvidersManifest } from "@checkfu/pi/providers"
import { customToolFaults, gradeReply } from "@checkfu/pi/openapi"
import {
	AbortGrace,
	abortPiDurableTurn,
	actionsExtension,
	answerPiDurableCall,
	builtinToolOf,
	createInMemoryPiDurableBackend,
	createPiTestRegistry,
	customToolsExtension,
	changePiContext,
	exportPiContext,
	importPiContext,
	makeScriptedPiModels,
	pausePiDurableTurn,
	MODEL_RETRY_POLICY,
	answeringWithStatus,
	recordModelRequests,
	retryTransientModelFailures,
	readPiDurableToolEvents,
	recoverPiDurableTurn,
	replayAnswersExtension,
	replayGateExtension,
	replayLog,
	runPiDurableTurn,
	steerPiDurableTurn,
	withAskUser,
} from "@checkfu/pi/testing/pi"
import { makeSessionMcp, vaultsOver } from "@checkfu/pi/mcp"
import { makeModelUsageRecorder } from "@checkfu/pi/usage"
import { canonicalSessionOf, decodeAgentTools } from "@checkfu/pi/session-protocol"
import type {
	HarnessTurnRequest,
	RunVerification,
	RunVerifyStep,
} from "@checkfu/pi/session-protocol"
import type { TurnFailed } from "@checkfu/domain/Session"
import { Harness, OutputsSaver, OutputsUnsaved, FILE_MOUNT_ROOT } from "@checkfu/domain/Session"
import type { Api, AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai"
import type { JsonObject, Registry } from "@earendil-works/pi-durable"
import { expect } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import { SystemOneJudgmentLive, SystemOneNetwork } from "../../src/Judgment/SystemOne.ts"
import {
	WorkflowHttp,
	WorkflowModel,
	WorkflowTool,
	SessionInputsUnresolved,
} from "@checkfu/domain/Automation"
import { makeAutomationModelService } from "../../src/Workflow/AutomationModel.ts"
import type { WorkflowModelDispatch } from "../../src/Workflow/AutomationModel.ts"
import { AutomationHttpNetwork, makeAutomationHttp } from "../../src/Workflow/AutomationHttp.ts"
import { AutomationClient } from "../../src/Workflow/AutomationClient.ts"
import type { AutomationClientService } from "../../src/Workflow/AutomationClient.ts"
import { makeAutomationTool } from "../../src/Workflow/AutomationTool.ts"
import { makeWorkspaceCredentialCheck } from "../../src/Connection/WorkspaceCredentials.ts"
import type { SessionHostShape } from "../../src/Harness/SessionHost.ts"
import { makeAutomationClientMemory } from "../../src/Workflow/AutomationClientMemory.ts"
import { AutomationResourcesLive } from "../../src/Workflow/AutomationResources.ts"
import { AutomationRunExecutorLive } from "../../src/Workflow/AutomationRunExecutor.ts"
import { AutomationRunExecutor } from "../../src/Workflow/AutomationRunExecutorService.ts"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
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
import { WebhookEvents, WebhookEventsNoop } from "@checkfu/domain/Webhook"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import { ListingStore } from "@checkfu/domain/Listing"
import type { ListingChange } from "@checkfu/domain/Listing"
import type { AgentToolInput, CheckfuHttpApiClient } from "@checkfu/sdk/Api"
import { makeCheckfuClientWith } from "../../src/Http/Api.ts"
import { ModelRetirements, checkCatalogProviderCredentials } from "../../src/Pi/PiCatalog.ts"
import { CustomToolFaults, JsonReplyGrader, OpenApiImporter } from "../../src/Http/ToolSchemas.ts"
import { CustodyRewrapper } from "../../src/Connection/CustodyRewrapper.ts"
import { ModelImageSupport } from "../../src/Session/ModelImageSupport.ts"
import { makePiModelImageSupport } from "../../src/Pi/PiModelImageSupport.ts"
import { importOpenApi } from "../../src/OpenApi/OpenApiImport.ts"
import type { CustomTool } from "@checkfu/domain/Mcp"
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import type { Tool } from "@modelcontextprotocol/server"
import { SessionHarnessLive } from "../../src/Harness/SessionHarness.ts"
import type { SessionTeardownService } from "../../src/Session/Session.do.ts"
import { makeTurnExecutorLayer } from "./TurnExecutorLayer.ts"
import { HarnessCallFailed, HarnessLimits, harnessCall } from "../../src/HarnessCall.ts"
import { makeSessionOutputs, SESSION_OUTPUTS_PATH } from "../../src/Workspace/SessionOutputs.ts"
import { makeOutputsSaver } from "../../src/Files/OutputsSaverLive.ts"
import { PlatformEvents, ResourceEventsLive, ResourceEventsNoop } from "../../src/ResourceEvents.ts"
import { SessionInputsLive } from "../../src/Session/SessionInputs.ts"
import { makeArtifactStoreMemory } from "../../src/Artifacts/ArtifactStoreMemory.ts"
import {
	EnvironmentLayerObjects,
	environmentLayerObjectsOf,
} from "../../src/Workspace/EnvironmentLayerObjects.ts"
import { FileBytesLive } from "../../src/Files/FileBytesLive.ts"
import { makeFileStoreMemory } from "../../src/Files/FileStoreMemory.ts"
import { makeRepoClientMemory } from "../../src/Repo/RepoClientMemory.ts"
import { SessionClient } from "../../src/Session/SessionClient.ts"
import { acceptsModelRequest } from "../../src/Session/SessionState.ts"
import type { SessionClientService } from "../../src/Session/SessionClient.ts"
import { EvalSettlement, makeEvalSettlement } from "../../src/Evals/EvalSettlement.ts"
import { makeSessionClientMemory } from "../../src/Session/SessionClientMemory.ts"
import { SessionVersionMoverLive } from "../../src/Http/SessionVersionMoverLive.ts"
import { SessionEventBusRemoteLive } from "../../src/Session/SessionEventBus.ts"
import { SessionRunner, SessionRunnerLive } from "../../src/Session/SessionRunner.ts"
import type { WebhookHttpSender } from "../../src/Webhooks/WebhookDeliveryEngine.ts"
import { makeWebhooksTestSupport } from "./WebhookTestLayer.ts"
import {
	InlineWebhookFanoutContinuationLive,
	makeWebhookEventsLive,
} from "../../src/Webhooks/WebhookEventsLive.ts"
import { makeAuditStoreMemory } from "../../src/Audit/AuditStore.ts"
import { makeTenantClientMemory } from "../../src/Tenant/TenantClientMemory.ts"
import { TenantListingStore, TenantUsageStore } from "../../src/Tenant/TenantDataStores.ts"
import { makeUsageStoreMemory } from "../../src/Usage/UsageStore.ts"
import { publishBudgetAlerts } from "../../src/Webhooks/BudgetAlerts.ts"
import { measuredTurn } from "../../src/Harness/TurnExecutor.ts"
import type { TurnExecutor } from "../../src/Harness/TurnExecutor.ts"
import { Metrics } from "../../src/Metrics.ts"
import type { MetricsService } from "../../src/Metrics.ts"
import type { EnvironmentBuild, EnvironmentSetup } from "@checkfu/sdk/Schemas"
import { traceTestLayer } from "./TraceTestLayer.ts"
import type { SessionWorkspaces } from "../../src/Workspace/SessionWorkspaces.ts"
import { SessionArtifactAccess } from "../../src/SessionArtifactAccess.ts"
import { SessionArtifactSaves } from "../../src/SessionArtifactSaves.ts"
import { saveArtifact } from "../../src/Workspace/ArtifactTool.ts"
import { SessionMemoryAccess } from "../../src/SessionMemoryAccess.ts"
import { makeArtifactMount, makeFilesMount } from "../../src/Workspace/ArtifactMount.ts"
import type { SessionArtifacts } from "../../src/Workspace/SessionArtifacts.ts"
import type { PassthroughMount } from "@cloudflare/computer"
import { makeMemoryMount } from "../../src/Workspace/MemoryMount.ts"
import { makeSessionMemory } from "../../src/Workspace/SessionMemory.ts"
import type { SessionMemory, SessionMemoryCalls } from "../../src/Workspace/SessionMemory.ts"
import { REPOSITORY_TOKEN_MISSING, repositoryTokenGate } from "../../src/Workspace/Repositories.ts"
import { restoreWorkspace } from "../../src/Workspace/WorkspaceRestore.ts"
import { pinWorkspaceEnvironment } from "../../src/Workspace/WorkspaceShapes.ts"
import { WORKSPACE_COMMIT_STEP } from "../../src/Session/SessionStore.ts"
import type {
	MachineStatus,
	ProcessAnswer,
	ProcessCall,
	RepositoryMount,
	WorkspaceEnvironment,
	WorkspacePreparation,
} from "../../src/Workspace/WorkspaceShapes.ts"
import { DEFAULT_WORKSPACE_ID, WorkspaceId } from "@checkfu/sdk/Schemas"
import type * as Schema from "effect/Schema"
import { allowedHostsOf } from "../../src/Workspace/MachineEgress.ts"
import { readSkill } from "../../src/Skills/ReadSkill.ts"
import { SkillReader } from "../../src/Skills/SkillReader.ts"
import type { InMemoryPiDurableBackend } from "@checkfu/pi/testing/pi"
import type { ExecutionEnv } from "@earendil-works/pi-durable/env"
import { makeVaultsTestLayer } from "./VaultsHarness.ts"
import type { VaultsTestLive } from "./VaultsHarness.ts"

/** Setup layers by key, over the eraser the Worker has. */
const memoryLayerObjects = (keys: Set<string>) =>
	Layer.succeed(
		EnvironmentLayerObjects,
		environmentLayerObjectsOf({
			list: (prefix, limit) =>
				Effect.sync(() => [...keys].filter((key) => key.startsWith(prefix)).slice(0, limit)),
			delete: (erased) =>
				Effect.sync(() => {
					for (const key of erased) {
						keys.delete(key)
					}
				}),
		}),
	)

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

export {
	extractConversationMessageCount,
	extractLastUserText,
	extractSystemText,
	makeAssistantReply,
	makeScriptedPiModels,
} from "@checkfu/pi/testing/pi"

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
	operationId: string | null
	tools?: string | undefined
	builtins?: HarnessTurnRequest["builtins"]
	unattended?: HarnessTurnRequest["unattended"]
}

const unexpectedVault = async () => ({
	ok: false as const,
	kind: "connection" as const,
	message: "Unexpected Vault call",
})

const fixtureMcpFetch = (tools: ReadonlyArray<TestMcpTool>): typeof fetch => {
	const endpoints = new Map(
		[...new Set(tools.map((tool) => tool.server))].map((name) => [
			name.startsWith("https://") ? name : `https://${name}.mcp.example/mcp`,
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

/** Records every vault and session a custody rewrap reaches; a vault reports one updated secret. */
export const recordingCustodyRewrapper = () => {
	const rewraps: Array<{
		readonly holder: "vault" | "session"
		readonly id: string
		readonly direction: string
	}> = []
	const layer = Layer.succeed(CustodyRewrapper, {
		vault: (id, direction) =>
			Effect.sync(() => {
				rewraps.push({ holder: "vault", id, direction })
				return { updated: 1, skipped: 0, locked: 0 }
			}),
		session: (id, direction) =>
			Effect.sync(() => {
				rewraps.push({ holder: "session", id, direction })
				return { updated: 0, skipped: 1, locked: 0 }
			}),
	})
	return { layer, rewraps }
}

// Session objects stop and erase runtimes through the harness built after them; this hands it over.
const lateTeardown = (limits?: (typeof HarnessLimits)["Service"]) => {
	let harness: Harness["Service"] | undefined
	const limited = <A, E>(call: (harness: Harness["Service"]) => Effect.Effect<A, E>) =>
		Effect.suspend(() => {
			const effect = harness === undefined ? Effect.void : call(harness)
			return limits === undefined
				? effect
				: effect.pipe(Effect.provideService(HarnessLimits, limits))
		})
	const teardown: SessionTeardownService = {
		interrupt: (args) => limited((h) => h.interrupt(args)),
		eraseSession: (args) => limited((h) => h.eraseSession(args)),
		discardWorkspace: (args) => limited((h) => h.discardWorkspace(args)),
	}
	const capture = <E, R>(layer: Layer.Layer<Harness, E, R>) =>
		layer.pipe(
			Layer.tap((context) =>
				Effect.sync(() => {
					harness = Context.get(context, Harness)
				}),
			),
		)
	return { teardown, capture }
}

/** Turns run on the test's own runner, so a waiting session's admission alarm starts them there. */
const lateAdmissionRunner = () => {
	let runner: SessionRunner["Service"] | undefined
	return {
		runner: {
			admitQueued: (sessionId, workspaceId) =>
				Effect.suspend(() =>
					runner === undefined ? Effect.succeed(false) : runner.admitQueued(sessionId, workspaceId),
				),
			expireAdmission: (sessionId, workspaceId, nowMs) =>
				Effect.suspend(() =>
					runner === undefined
						? Effect.void
						: runner.expireAdmission(sessionId, workspaceId, nowMs),
				),
		} satisfies Pick<SessionRunner["Service"], "admitQueued" | "expireAdmission">,
		capture: <E, R>(layer: Layer.Layer<SessionRunner, E, R>) =>
			layer.pipe(
				Layer.tap((context) =>
					Effect.sync(() => {
						runner = Context.get(context, SessionRunner)
					}),
				),
			),
	}
}

export const checkfuWithHarness = <E, R>(
	executor: Layer.Layer<TurnExecutor | SessionWorkspaces, E, R>,
	harness = SessionHarnessLive,
) => {
	const tenantClient = makeTenantClientMemory()
	const repoClient = makeRepoClientMemory()
	const late = lateTeardown()
	const automationClient = makeAutomationClientMemory(undefined, { tenants: tenantClient.service })
	automationClient.setUsageDelivery((usage) =>
		tenantClient.service
			.forTenant(WorkspaceId.make(usage.workspace_id))
			.recordUsageSettlement(usage),
	)
	const admission = lateAdmissionRunner()
	const sessionClient = makeSessionClientMemory(undefined, {
		tenants: tenantClient.service,
		repos: repoClient.service,
		teardown: late.teardown,
		automations: automationClient.service,
		admissionRunner: admission.runner,
	})
	const fileStore = makeFileStoreMemory()
	const artifactStore = makeArtifactStoreMemory()
	const usageStore = makeUsageStoreMemory()
	const sessionEventBusLayer = SessionEventBusRemoteLive.pipe(Layer.provide(sessionClient.layer))
	const auditStore = makeAuditStoreMemory()
	const listingStore = TenantListingStore.pipe(Layer.provide(tenantClient.layer))
	const harnessLayer = late.capture(
		harness.pipe(
			Layer.provide([
				executor,
				tenantClient.layer,
				sessionClient.layer,
				fileStore.layer,
				sessionEventBusLayer,
			]),
		),
	)
	const sessionRunnerLayer = SessionRunnerLive.pipe(
		admission.capture,
		Layer.provide([
			sessionClient.layer,
			tenantClient.layer,
			repoClient.layer,
			sessionEventBusLayer,
			usageStore.layer,
			WebhookEventsNoop,
			OutputsUnsaved,
			harnessLayer,
		]),
	)
	const automationRunExecutorLayer = AutomationRunExecutorLive.pipe(
		Layer.tap((ctx) =>
			Effect.sync(() => {
				automationClient.setDriver(Context.get(ctx, AutomationRunExecutor))
			}),
		),
		Layer.provide([
			automationClient.layer,
			tenantClient.layer,
			repoClient.layer,
			sessionClient.layer,
			sessionRunnerLayer,
			SessionInputsUnresolved,
			SecureRandom.layerWebCrypto,
		]),
	)
	return Layer.mergeAll(
		tenantClient.layer,
		repoClient.layer,
		sessionClient.layer,
		sessionEventBusLayer,
		sessionRunnerLayer,
		automationClient.layer,
		automationRunExecutorLayer,
		listingStore,
		usageStore.layer,
		auditStore.layer,
		fileStore.layer,
		artifactStore.layer,
		memoryLayerObjects(new Set()),
		ArtifactBytesLive.pipe(Layer.provide(artifactStore.layer)),
		FileBytesLive.pipe(Layer.provide(fileStore.layer)),
		OutputsUnsaved,
		SessionInputsUnresolved,
		WebhookEventsNoop,
		ResourceEventsNoop,
		harnessLayer,
		executor,
		traceTestLayer,
		recordingCustodyRewrapper().layer,
	).pipe(Layer.provideMerge(Digest.layerWebCrypto), Layer.provideMerge(SecureRandom.layerWebCrypto))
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

/** Runs one turn of a session, opening the session first when the test has not. */
export const runSessionTurn = (
	harness: Harness["Service"],
	args: Parameters<Harness["Service"]["runTurn"]>[0],
) =>
	Effect.gen(function* () {
		const session = (yield* SessionClient).forSession(args.session_id)
		if ((yield* session.getSnapshot()) === null) {
			yield* session.init({
				sessionId: args.session_id,
				tenantId: DEFAULT_WORKSPACE_ID,
				agentId: args.agent_id,
				agentVersion: args.agent_version,
				environmentId: args.environment_id,
				harness: "pi",
				model: "test-model",
			})
		}
		return yield* harness.runTurn(args)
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
		registry,
		executionEnv,
		vaults,
		wrapSessionClient,
		wrapAutomationClient = (client) => client,
		beforePrepare,
		steer,
		abortGrace = AbortGrace.defaultValue(),
		interruptTimeout = "50 millis",
		mcpTools,
		sessionVault,
		builtinTools,
		webhookSender,
		webhookAutoDrain,
		webhookPublicationCompleted,
		systemOneNetwork = fetch,
		automationHttpNetwork = fetch,
		workflowModelDispatch,
		workflowHost,
		verify,
		processes,
		machineStatus,
		metered = false,
		providerStatus,
		toolLimitReached,
		sessionMetrics,
	}: {
		readonly env?: Record<string, string>
		/** Counts what the session objects report; without it, nothing is counted. */
		readonly sessionMetrics?: MetricsService
		readonly registry?: () => Registry
		readonly executionEnv?: ExecutionEnv
		readonly vaults?: typeof VaultsTestLive
		readonly wrapSessionClient?: (client: SessionClientService) => SessionClientService
		readonly wrapAutomationClient?: (client: AutomationClientService) => AutomationClientService
		readonly beforePrepare?: (turn: number) => Effect.Effect<void>
		/**
		 * Answers for the harness when a message asks to steer the running turn; it refuses when omitted. "pi" asks
		 * the engine, which leaves a message that comes after the turn's last model call to the next turn.
		 */
		readonly steer?: ((text: string) => "steered" | "idle") | "pi"
		readonly abortGrace?: Duration.Input
		readonly interruptTimeout?: Duration.Input
		readonly mcpTools?: ReadonlyArray<TestMcpTool>
		/** The vaults a session's own calls go through, over the network of `mcpTools`; without it, a call through one fails. */
		readonly sessionVault?: (network: typeof fetch) => Parameters<typeof vaultsOver>[0]
		readonly builtinTools?: Parameters<Registry["install"]>[0]
		readonly webhookSender?: WebhookHttpSender
		readonly webhookAutoDrain?: boolean
		readonly webhookPublicationCompleted?: (event: WebhookEventPublication) => void
		readonly systemOneNetwork?: typeof fetch
		readonly automationHttpNetwork?: typeof fetch
		readonly workflowModelDispatch?: WorkflowModelDispatch["dispatch"]
		/** Answers what workflow steps send with a vault credential; without it, tool steps are unavailable. */
		readonly workflowHost?: Pick<SessionHostShape, "mcpList" | "mcpCall" | "apiCall">
		/** What a run's verify step finds; without it, the step reports that there is no machine. */
		readonly verify?: (step: RunVerifyStep) => RunVerification
		/** Answers calls about the machine's background processes; without it, the machine has none. */
		readonly processes?: (call: ProcessCall, turn: number) => Promise<ProcessAnswer>
		/** What a session's machine is doing; without it, sessions use none. */
		readonly machineStatus?: () => MachineStatus
		/** Admits and settles each model call as production does, so that budgets and usage count it. */
		readonly metered?: boolean
		/**
		 * The HTTP status the provider of a model answers with. A refused request is sent again and then moves to the
		 * agent's backup models, as on the server.
		 */
		readonly providerStatus?: (model: Model<Api>) => number
		/** Whether a turn that settles now was ended by the agent's limit of tool calls; without it, none is. */
		readonly toolLimitReached?: () => boolean
	} = {},
) => {
	const fetchMcp = mcpTools === undefined ? undefined : fixtureMcpFetch(mcpTools)
	const savedTools = new Map<string, FixtureMcpState>()
	const sessionTools = (sessionId: string) => {
		if (fetchMcp === undefined) {
			return {}
		}
		const state = savedTools.get(sessionId) ?? {
			kv: new Map<string, string>(),
			turn: 0,
			operationId: null,
		}
		savedTools.set(sessionId, state)
		const declared = () => (state.tools === undefined ? [] : decodeAgentTools(state.tools))
		const mcp = makeSessionMcp({
			session: "ses_test",
			kv: { get: (key) => state.kv.get(key), put: (key, value) => state.kv.set(key, value) },
			vaults:
				sessionVault === undefined
					? { list: unexpectedVault, call: unexpectedVault, api: unexpectedVault }
					: vaultsOver(sessionVault(fetchMcp), sessionId, async () => "held"),
			admittedTurn: () => state.turn,
			agentTools: declared,
			fetch: fetchMcp,
		})
		const registry = createPiTestRegistry()
		const replayed = new Map<string, unknown>()
		const replay = {
			operationId: () => state.operationId,
			log: replayLog({
				get: <T>(key: string) => replayed.get(key) as T | undefined,
				put: (key: string, value: unknown) => void replayed.set(key, value),
			}),
		}
		registry.install(replayGateExtension(replay))
		let connected: ReturnType<typeof mcp.extensions> = []
		const install = () => {
			const extensions = mcp.extensions()
			for (const left of connected) {
				if (!extensions.some(({ name }) => name === left.name)) {
					registry.uninstall(left)
				}
			}
			connected = extensions
			for (const extension of extensions) {
				// These tests start with the connector tools already loaded.
				registry.install({
					...extension,
					tools: extension.tools?.map(({ deferred: _deferred, ...tool }) => tool) ?? [],
				})
			}
			registry.install(
				customToolsExtension(
					withAskUser(declared().filter((tool): tool is CustomTool => tool.type === "custom")),
				),
			)
		}
		install()
		if (builtinTools !== undefined) {
			registry.install(builtinTools)
		}
		const toolOf = (name: string) => builtinToolOf(state.builtins, name) ?? mcp.toolOf(name)
		registry.install(actionsExtension(toolOf, undefined, undefined, () => state.unattended))
		registry.install(replayAnswersExtension(replay))
		return {
			registry,
			mcpToolOf: toolOf,
			mcpErrors: (turn: number) => mcp.mcpErrors(turn),
			publishMcp: async (request: HarnessTurnRequest) => {
				state.turn = request.turn
				state.operationId = request.operationId
				if (request.replay !== undefined) {
					replay.log.start(request.operationId, request.replay)
				}
				state.builtins = request.builtins
				state.unattended ??= request.unattended
				state.tools = request.tools ?? state.tools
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
	/** Counts each model call against budgets and usage, as a session does on the server. */
	const meteredRecorder = (sessionId: string) => {
		const session = () => sessionClientMem.controllerFor(sessionId)
		return makeModelUsageRecorder({
			begin: (input) => Effect.runPromise(session().beginModelUsage(input)),
			settle: async (input) => {
				const settled = await Effect.runPromise(session().settleModelUsage(input))
				// No alarm fires here by itself, and the usage row waits three seconds for one.
				await session().fireAlarm(Date.now() + 3000)
				return settled
			},
		})
	}
	const open = async (
		sessionId: string,
		storage?: InMemoryPiDurableBackend["storage"],
	): Promise<SessionObject> => {
		const gone = Deferred.makeUnsafe<never, HarnessCallFailed>()
		const tools = sessionTools(sessionId)
		const scripted = makeScriptedPiModels(
			(model, context, signal) => Promise.race([handler(model, context, signal), closing.promise]),
			customProviders,
		)
		const models =
			providerStatus === undefined ? scripted : answeringWithStatus(scripted, providerStatus)
		// As on the server, a model is asked only for what the session admits. Only `metered` records it. A test
		// may hand turns to the executor itself, past the session: that one never started a turn and is not asked.
		const session = canonicalSessionOf(sessionId) ?? sessionId
		const admitted = recordModelRequests(
			models,
			session,
			() => sessionClientMem.storeFor(session).getSnapshot()?.state.turn ?? 1,
			() =>
				metered
					? { type: "catalog", source: "test", explicitlyFree: false }
					: { type: "unknown", reason: "price_unavailable" },
			metered
				? meteredRecorder(session)
				: {
						begin: async (request) => {
							const state = sessionClientMem.storeFor(session).getSnapshot()?.state
							if (state !== undefined && state.turn > 0 && !acceptsModelRequest(state, request)) {
								throw new Error("The session does not admit this model request.")
							}
							return undefined
						},
						settle: async () => undefined,
					},
		)
		const backend = await createInMemoryPiDurableBackend(
			providerStatus === undefined
				? admitted
				: retryTransientModelFailures(
						admitted,
						session,
						{ ...MODEL_RETRY_POLICY, baseDelayMs: 1 },
						{
							current: (model) => model,
							after: (model) => {
								const request = requests.at(-1)
								const chain = [
									...(request === undefined ? [] : [request]),
									...(request?.fallbacks ?? []),
								]
								const next =
									chain[
										chain.findIndex(
											({ provider, modelId }) =>
												provider === model.provider && modelId === model.id,
										) + 1
									]
								return next === undefined ? undefined : models.getModel(next.provider, next.modelId)
							},
							moved: () => undefined,
						},
					),
			undefined,
			tools.registry ?? registry?.() ?? createPiTestRegistry(sessionId),
			(provider) =>
				checkCatalogProviderCredentials(provider, { env: envOverrides }, customProviders).ok,
			{
				model: (provider, modelId) => models.getModel(provider, modelId),
				...(storage === undefined ? {} : { storage }),
				...(executionEnv === undefined ? {} : { env: executionEnv }),
				...(tools.publishMcp === undefined ? {} : { publishMcp: tools.publishMcp }),
				...(tools.mcpToolOf === undefined ? {} : { mcpToolOf: tools.mcpToolOf }),
				...(tools.mcpErrors === undefined ? {} : { mcpErrors: tools.mcpErrors }),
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
			backend: {
				...backend,
				...(tools.discoverMcp === undefined ? {} : { discoverMcp: tools.discoverMcp }),
				...(toolLimitReached === undefined ? {} : { toolLimitReached }),
			},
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
		}).pipe(Effect.provideService(AbortGrace, abortGrace))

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
	const binaryWorkspaces = new Map<string, Map<string, Uint8Array<ArrayBuffer>>>()
	const workspaceBinaryFiles = (sessionId: string) => {
		const existing = binaryWorkspaces.get(sessionId)
		if (existing !== undefined) {
			return existing
		}
		const files = new Map<string, Uint8Array<ArrayBuffer>>()
		binaryWorkspaces.set(sessionId, files)
		return files
	}
	const encoder = new TextEncoder()
	const toBytes = (content: string | Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> =>
		typeof content === "string" ? encoder.encode(content) : content
	const outputWalks: Array<{ readonly limit: number; readonly found: number }> = []
	const failingOutputReads = new Set<string>()
	const sessionOutputs = (sessionId: string, onRead?: (file: string) => void) => {
		const files = workspaceFiles(sessionId)
		const binaryFiles = workspaceBinaryFiles(sessionId)
		const bytesOf = (file: string) => {
			const binary = binaryFiles.get(file)
			if (binary !== undefined) {
				return Promise.resolve(binary)
			}
			const content = files.get(file)
			return content === undefined
				? Promise.reject(Object.assign(new Error(`no such file: ${file}`), { code: "ENOENT" }))
				: Promise.resolve(toBytes(content))
		}
		return makeSessionOutputs({
			list: (limit) => {
				const directory = SESSION_OUTPUTS_PATH
				if (files.has(directory) || binaryFiles.has(directory)) {
					outputWalks.push({ limit, found: 0 })
					return Promise.reject(
						Object.assign(new Error(`not a directory: ${directory}`), { code: "ENOTDIR" }),
					)
				}
				const found = new Map<string, "file" | "dir">()
				for (const file of [...files.keys(), ...binaryFiles.keys()]) {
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
			hash: async (path, limit) => {
				const file = `${SESSION_OUTPUTS_PATH}/${path}`
				onRead?.(file)
				if (failingOutputReads.has(file)) {
					throw Object.assign(new Error(`cannot read ${file}`), { code: "EIO" })
				}
				const bytes = await bytesOf(file)
				if (bytes.byteLength > limit) {
					return "too_large"
				}
				const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
				const sha256 = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
				return { size: bytes.byteLength, sha256 }
			},
			readRange: (path, offset, length) => {
				const file = `${SESSION_OUTPUTS_PATH}/${path}`
				onRead?.(file)
				return failingOutputReads.has(file)
					? Promise.reject(Object.assign(new Error(`cannot read ${file}`), { code: "EIO" }))
					: bytesOf(file).then((bytes) => bytes.subarray(offset, offset + length))
			},
		})
	}
	const outputListReads: Array<string> = []
	const outputReads: Array<{
		readonly sessionId: string
		readonly paths: ReadonlyArray<string>
	}> = []
	let beforeOutputsList: ((sessionId: string) => void | Promise<void>) | undefined
	let beforeOutputsRead: ((sessionId: string) => void | Promise<void>) | undefined
	let beforeDiscard: ((sessionId: string) => Promise<void>) | undefined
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
	const savedWorkspaces: Array<string> = []
	const builds = new Map<string, EnvironmentBuild>()
	const workspaceEnvironments = new Map<string, WorkspaceEnvironment>()
	const refusedWorkspaces = new Set<string>()
	const busyWorkspaces = new Set<string>()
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
	const callSaveArtifact = (sessionId: string, turn: number, args: unknown) => {
		const files = workspaceFiles(sessionId)
		const binaryFiles = workspaceBinaryFiles(sessionId)
		const bytesOf = (path: string) => binaryFiles.get(path) ?? toBytes(files.get(path) ?? "")
		return saveArtifact(args, {
			capture: (root) => ({
				list: async () => {
					const inside = [...files.keys(), ...binaryFiles.keys()].filter((path) =>
						path.startsWith(`${root}/`),
					)
					if (inside.length === 0) {
						throw Object.assign(new Error("Directory is missing."), { code: "ENOENT" })
					}
					return inside.map((path) => ({
						path: path.slice(root.length + 1),
						type: "file",
						size: bytesOf(path).byteLength,
					}))
				},
				read: async (path, limit) => bytesOf(`${root}/${path}`).subarray(0, limit),
			}),
			checkSource: (mount, paths) =>
				built().run(built().saves.sessionArtifactSourceCheck(sessionId, turn, mount, paths)),
			saveFile: (capturePath, bytes) =>
				built().run(built().saves.sessionFileSave(sessionId, turn, capturePath, bytes)),
			saveArtifact: (artifactName, entries, source) =>
				built().run(
					built().saves.sessionArtifactSave(sessionId, turn, artifactName, entries, source),
				),
			checkUpdate: (saveTo, entries, remove) =>
				built().run(
					built().saves.sessionArtifactUpdateCheck(sessionId, turn, saveTo, entries, remove),
				),
			updateArtifact: (saveTo, entries, remove) =>
				built().run(built().saves.sessionArtifactUpdate(sessionId, turn, saveTo, entries, remove)),
		})
	}
	const saveSessionArtifact = (
		sessionId: string,
		turn: number,
		name: string,
		directory: string,
		madeFrom?: string,
	) =>
		callSaveArtifact(
			sessionId,
			turn,
			madeFrom === undefined ? { name, directory } : { name, directory, made_from: madeFrom },
		)
	const uploadedFiles = (sessionId: string) =>
		filesIn(makeFilesMount(FILE_MOUNT_ROOT, sessionArtifacts(sessionId), 100_000), FILE_MOUNT_ROOT)
	const sessionMemoryCalls = (sessionId: string): SessionMemoryCalls => ({
		mounts: () => run((access) => access.memoryMounts(sessionId)),
		list: (name) => run((access) => access.memoryList(sessionId, name)),
		stat: (name, path) => run((access) => access.memoryStat(sessionId, name, path)),
		read: (name, path) => run((access) => access.memoryRead(sessionId, name, path)),
		readRange: (name, path, range) =>
			run((access) => access.memoryReadRange(sessionId, name, path, range)),
		write: (name, path, content, exclusive, storeId) =>
			run((access) => access.memoryWrite(sessionId, name, path, content, exclusive, storeId)),
		replace: (name, path, content, expected, storeId) =>
			run((access) => access.memoryReplace(sessionId, name, path, content, expected, storeId)),
		remove: (name, path, expected, storeId) =>
			run((access) => access.memoryRemove(sessionId, name, path, expected, storeId)),
	})
	const sessionMemoryOf = (sessionId: string): SessionMemory =>
		makeSessionMemory(sessionMemoryCalls(sessionId))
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
					return Metrics.use((metrics) =>
						measuredTurn(
							metrics,
							"pi",
							onObject(conversation, (backend) => runPiDurableTurn(backend, request)),
						),
					)
				}),
			pauseUsage: (conversation, operationId, pause, _route, segment) =>
				onObject(conversation, (backend) =>
					pausePiDurableTurn(backend, operationId, pause, segment),
				).pipe(Effect.tap(() => pausing.before?.(conversation) ?? Effect.void)),
			toolEvents: (conversation, operationId, segment) =>
				onObject(conversation, (backend) => readPiDurableToolEvents(backend, operationId, segment)),
			answerCall: (conversation, toolUseId, answer) =>
				Effect.suspend(() =>
					unreachable.has(conversation)
						? Effect.fail(new HarnessCallFailed({ cause: "unreachable in test" }))
						: (() => {
								const deliver = (actionDelivery.onAnswer ?? Effect.void).pipe(
									Effect.andThen(
										onObject(conversation, (backend) =>
											Effect.orDie(answerPiDurableCall(backend, toolUseId, answer)),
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
			forkConversation: (source, target, cut) =>
				Effect.gen(function* () {
					if (!objects.has(source)) {
						return false
					}
					const messages = yield* onObject(source, (backend) => exportPiContext(backend, cut))
					if (messages === null) {
						return false
					}
					yield* onObject(target, (backend) => importPiContext(backend, cut.turn, messages))
					return true
				}),
			changeContext: (conversation, change) =>
				objects.has(conversation)
					? onObject(conversation, (backend) => changePiContext(backend, change))
					: Effect.succeed("no_context" as const),
			steerTurn: (conversation, operationId, steerOperationId, text) =>
				steer === "pi"
					? onObject(conversation, (backend) =>
							steerPiDurableTurn(backend, operationId, steerOperationId, text),
						)
					: Effect.sync(() => steer?.(text) ?? "idle"),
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
			environmentBuild: (id, config, action) =>
				Effect.sync(() => {
					const key = JSON.stringify([id, config])
					if (action === "rebuild" && config.setup?.script === "sleep 60") {
						return {
							state: "pending" as const,
							started_at: "2026-01-01T00:00:00.000Z",
							finished_at: null,
						}
					}
					if (action === "rebuild") {
						const now = "2026-01-01T00:00:00.000Z"
						builds.set(
							key,
							config.setup?.script === "exit 1"
								? {
										state: "failed",
										started_at: now,
										finished_at: now,
										error_code: "script",
										log_tail: "Exit code 1.",
									}
								: { state: "ready", started_at: now, finished_at: now },
						)
					}
					return (
						builds.get(key) ?? {
							state: "never_built" as const,
							started_at: null,
							finished_at: null,
						}
					)
				}),
			prepareWorkspace: (sessionId, token, repositories, config, environmentId) =>
				Effect.gen(function* (): Effect.fn.Return<WorkspacePreparation> {
					workspaceCalls.push(
						`prepare ${sessionId} ${token.turn}${token.first === true ? " first" : ""}`,
					)
					yield* beforePrepare?.(token.turn) ?? Effect.void
					if (refusedWorkspaces.has(sessionId)) {
						return { ok: false, interrupted: true }
					}
					const environment = pinWorkspaceEnvironment(
						workspaceEnvironments.get(sessionId),
						token,
						config,
						environmentId,
					)
					workspaceEnvironments.set(sessionId, environment)
					for (const repository of repositories) {
						if (
							repository.requires_token &&
							!(repository.token_not_copied
								? repositoryTokens.has(repositoryKey(sessionId, repository.id))
								: yield* tokens.awaitToken(repositoryKey(sessionId, repository.id)))
						) {
							return {
								ok: false,
								resource_id: repository.id,
								message: REPOSITORY_TOKEN_MISSING,
							}
						}
					}
					preparedWorkspaces.push({
						sessionId,
						repositories,
						allowedHosts: allowedHostsOf(environment.config),
						setup: environment.config?.setup ?? null,
					})
					return (
						preparations.shift() ?? {
							ok: true,
							machine_credentials: [],
							environment_config: environment.config,
						}
					)
				}),
			interruptWorkspace: (sessionId, token) =>
				Effect.sync(() => {
					workspaceCalls.push(`interrupt ${sessionId} ${token.turn}`)
				}),
			checkpointWorkspace: (sessionId, token) =>
				Effect.sync(() => {
					savedWorkspaces.push(`${sessionId} ${token.turn}`)
				}),
			verifyWorkspace: (_sessionId, _token, step) =>
				Effect.sync(
					() =>
						verify?.(step) ?? {
							status: "error" as const,
							exit_code: null,
							duration_ms: 0,
							output_excerpt: "This test has no machine.",
						},
				),
			...(machineStatus === undefined
				? {}
				: { machineStatus: () => harnessCall(Effect.sync(machineStatus)) }),
			workspaceProcess: (_sessionId, token, call) =>
				processes === undefined
					? Effect.succeed({ type: "missing" as const })
					: harnessCall(Effect.promise(() => processes(call, token.turn))),
			editWorkspaceFile: (sessionId, token, edit) =>
				Effect.sync(() => {
					const what =
						edit.type === "write"
							? ` ${edit.content.byteLength}`
							: edit.type === "move"
								? ` ${edit.to}`
								: ""
					const expected =
						edit.expectedSha256 === undefined ? "" : ` expecting ${edit.expectedSha256}`
					workspaceCalls.push(
						`${edit.type} ${sessionId} ${token.turn} ${edit.path}${what}${expected}`,
					)
					return undefined
				}),
			restoreWorkspace: (sessionId, commitId, turn) =>
				Effect.promise(async () => {
					const session = sessionClientMem.storeFor(sessionId)
					const meta = session.getMeta()
					return restoreWorkspace({
						saves: async () => true,
						turnWorkEnded: async () => {},
						busy: () => busyWorkspaces.has(sessionId),
						sleep: async (then) => {
							workspaceCalls.push(`sleep ${sessionId}`)
							await then()
						},
						uncommitted: () => undefined,
						restore: () =>
							repoClient.storeFor(meta.lineageId).restoreCommit({
								refName: meta.refName,
								targetCommitId: commitId,
								author: "restore",
							}),
						adopt: () => undefined,
						record: async (restored) => {
							await session.recordStep({
								runId: "",
								turn,
								kind: WORKSPACE_COMMIT_STEP,
								commitId: restored,
								payload: {},
							})
						},
					})
				}),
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
				Effect.promise(async () => {
					await beforeDiscard?.(sessionId)
					discardedWorkspaces.push(sessionId)
					workspaces.get(sessionId)?.clear()
				}),
			listOutputs: (sessionId, turn) =>
				Effect.tryPromise({
					try: async () => {
						await beforeOutputsList?.(sessionId)
						return superseded(sessionId, turn)
							? null
							: sessionOutputs(sessionId, (file) => outputListReads.push(file)).list()
					},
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

	// A conversation closes only after its reply. A test that fails while it holds one would run into
	// its time limit, and its own error would not be shown.
	const closing = Promise.withResolvers<never>()
	closing.promise.catch(() => undefined)
	const layerObjects = new Set<string>()
	const artifactStore = makeArtifactStoreMemory()
	const fileStore = makeFileStoreMemory()
	const tenantClient = makeTenantClientMemory()
	const repoClient = makeRepoClientMemory()
	const late = lateTeardown({
		attempts: 2,
		baseDelay: "1 millis",
		interruptTimeout,
		settleMargin: "50 millis",
	})
	const automationMemory = makeAutomationClientMemory(undefined, { tenants: tenantClient.service })
	const automationService = wrapAutomationClient(automationMemory.service)
	const automationClient = {
		...automationMemory,
		service: automationService,
		layer: Layer.succeed(AutomationClient, automationService),
	}
	const admission = lateAdmissionRunner()
	let liveWebhookEvents: WebhookEvents["Service"] | undefined
	const evalSettlement = makeEvalSettlement()
	const sessionClientMem = makeSessionClientMemory(undefined, {
		...(sessionMetrics === undefined ? {} : { metrics: sessionMetrics }),
		evalSettlement,
		tenants: tenantClient.service,
		repos: repoClient.service,
		teardown: late.teardown,
		automations: automationClient.service,
		admissionRunner: admission.runner,
		webhookEvents: {
			publish: (event) => Effect.suspend(() => liveWebhookEvents?.publish(event) ?? Effect.void),
		},
	})
	const usageStore = makeUsageStoreMemory()
	const usageLayer = metered
		? TenantUsageStore.pipe(Layer.provide(tenantClient.layer))
		: usageStore.layer
	const auditStore = makeAuditStoreMemory()
	const listingStore = TenantListingStore.pipe(Layer.provide(tenantClient.layer))
	const webhookSupport = makeWebhooksTestSupport(
		tenantClient.layer,
		{
			...(webhookSender === undefined ? {} : { sender: webhookSender }),
			...(webhookAutoDrain === undefined ? {} : { autoDrain: webhookAutoDrain }),
		},
		auditStore.layer,
	)
	const WebhookFanoutRuntimeLive = InlineWebhookFanoutContinuationLive.pipe(
		Layer.provide(tenantClient.layer),
		Layer.provide(webhookSupport.deliveriesLayer),
		Layer.provide(Digest.layerWebCrypto),
	)
	const webhookEvents = makeWebhookEventsLive().pipe(
		Layer.provide(tenantClient.layer),
		Layer.provide(webhookSupport.deliveriesLayer),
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
						...(events.publishCustom === undefined ? {} : { publishCustom: events.publishCustom }),
					})),
				).pipe(Layer.provide(webhookEvents))
	let runs: AutomationRunExecutor["Service"] | undefined
	const ResourceEventsRuntimeLive = ResourceEventsLive.pipe(
		Layer.provide([
			WebhookEventsRuntimeLive,
			Layer.succeed(PlatformEvents, (event) =>
				Effect.suspend(() => runs?.dispatchPlatformEvent(event) ?? Effect.void),
			),
		]),
	)
	// The run object delivers its usage to the workspace and publishes the alerts the debit raised.
	const RunUsageDeliveryLive = Layer.effectDiscard(
		Effect.map(WebhookEvents, (events) => {
			liveWebhookEvents = events
			automationClient.setUsageDelivery((usage) => {
				const workspaceId = WorkspaceId.make(usage.workspace_id)
				return tenantClient.service
					.forTenant(workspaceId)
					.recordUsageSettlement(usage)
					.pipe(Effect.flatMap((alerts) => publishBudgetAlerts(events, workspaceId, alerts)))
			})
		}),
	).pipe(Layer.provide(WebhookEventsRuntimeLive))
	const wrappedSessionService: SessionClientService = (() => {
		const baseService: SessionClientService = {
			forSession: (sessionId) => {
				const inner = sessionClientMem.service.forSession(sessionId)
				return {
					...inner,
					getToolConfirmation: (id) =>
						Effect.suspend(() =>
							Effect.andThen(
								actionDelivery.beforeRead ?? Effect.void,
								inner.getToolConfirmation(id),
							),
						),
				}
			},
		}
		return wrapSessionClient === undefined ? baseService : wrapSessionClient(baseService)
	})()
	const sessionClientLayer = Layer.succeed(SessionClient, wrappedSessionService)
	const sessionEventBusLayer = SessionEventBusRemoteLive.pipe(Layer.provide(sessionClientLayer))
	const skillReaderLayer = Layer.succeed(SkillReader, {
		read: (markdown) => Effect.promise(() => readSkill(markdown)),
	})
	const OutputsSaverLayer = OutputsSaverRecorded.pipe(
		Layer.provide([
			fileStore.layer,
			tenantClient.layer,
			sessionClientLayer,
			ResourceEventsRuntimeLive,
		]),
	)
	const HarnessLive = late.capture(
		SessionHarnessLive.pipe(
			Layer.provide([
				executorLayer,
				tenantClient.layer,
				sessionClientLayer,
				fileStore.layer,
				WebhookEventsRuntimeLive,
				sessionEventBusLayer,
			]),
		),
	)
	const SessionRunnerRuntimeLive = SessionRunnerLive.pipe(
		admission.capture,
		Layer.provide([
			sessionClientLayer,
			tenantClient.layer,
			repoClient.layer,
			sessionEventBusLayer,
			usageLayer,
			WebhookEventsRuntimeLive,
			OutputsSaverLayer,
			HarnessLive,
		]),
	)
	const SessionInputsRuntimeLive = SessionInputsLive.pipe(
		Layer.provide([
			tenantClient.layer,
			sessionClientLayer,
			skillReaderLayer,
			fileStore.layer,
			artifactStore.layer,
			ResourceEventsRuntimeLive,
		]),
	)
	const WorkflowHttpRuntimeLive = WorkflowHttp.toLayer(
		workflowHost === undefined
			? makeAutomationHttp()
			: Effect.flatMap(makeWorkspaceCredentialCheck, (hasCredential) =>
					makeAutomationHttp({
						hasCredential,
						send: (vault, id, request, callId, limit) =>
							workflowHost.apiCall(vault, id, request, callId, undefined, limit),
					}),
				),
	).pipe(Layer.provide(tenantClient.layer))
	const AutomationResourcesRuntimeLive = AutomationResourcesLive.pipe(
		Layer.provide([
			ResourceEventsRuntimeLive,
			tenantClient.layer,
			sessionClientLayer,
			SessionRunnerRuntimeLive,
			repoClient.layer,
			fileStore.layer,
			artifactStore.layer,
			listingStore,
		]),
	)
	const AutomationRunExecutorRuntimeLive = AutomationRunExecutorLive.pipe(
		Layer.tap((ctx) =>
			Effect.sync(() => {
				runs = Context.get(ctx, AutomationRunExecutor)
				automationClient.setDriver(runs)
			}),
		),
		Layer.provide([
			automationClient.layer,
			tenantClient.layer,
			repoClient.layer,
			sessionClientLayer,
			SessionRunnerRuntimeLive,
			SessionInputsRuntimeLive,
			SystemOneJudgmentLive,
			WorkflowHttpRuntimeLive,
			AutomationResourcesRuntimeLive,
			WebhookEventsRuntimeLive,
			SecureRandom.layerWebCrypto,
			...(workflowHost === undefined
				? []
				: [
						WorkflowTool.toLayer(
							Effect.map(makeWorkspaceCredentialCheck, (hasCredential) =>
								makeAutomationTool(workflowHost, hasCredential),
							),
						).pipe(Layer.provide(tenantClient.layer)),
					]),
			...(workflowModelDispatch === undefined
				? []
				: [
						WorkflowModel.toLayer(
							Effect.succeed(makeAutomationModelService({ dispatch: workflowModelDispatch })),
						),
					]),
		]),
	)
	const ArtifactBytesRuntimeLive = ArtifactBytesLive.pipe(Layer.provide(artifactStore.layer))
	const FileBytesRuntimeLive = FileBytesLive.pipe(Layer.provide(fileStore.layer))

	const closeAll = async () => {
		closing.reject(new Error("The test ended before this reply."))
		tenantClient.close()
		sessionClientMem.close()
		automationClient.close()
		repoClient.close()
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

	const vaultsLayer = vaults ?? makeVaultsTestLayer().layer
	const CustomToolFaultsLive = Layer.succeed(CustomToolFaults, (tools, taken) =>
		Effect.succeed(customToolFaults(tools, taken)),
	)
	const OpenApiImporterLive = Layer.succeed(OpenApiImporter, importOpenApi)
	const JsonReplyGraderLive = Layer.succeed(JsonReplyGrader, (reply, schema) => {
		const grade = gradeReply(reply, schema)
		return Effect.succeed(
			grade.status === "valid"
				? { status: "valid" as const }
				: { status: "invalid" as const, errors: grade.errors },
		)
	})
	const { layer: CustodyRewrapperLive, rewraps: custodyRewraps } = recordingCustodyRewrapper()
	const base = Layer.mergeAll(
		traceTestLayer,
		listingStore,
		repoClient.layer,
		sessionEventBusLayer,
		automationClient.layer,
		AutomationRunExecutorRuntimeLive,
		usageLayer,
		auditStore.layer,
		webhookSupport.layer,
		WebhookEventsRuntimeLive,
		ResourceEventsRuntimeLive,
		RunUsageDeliveryLive,
		OutputsSaverLayer,
		SessionInputsRuntimeLive,
		SystemOneJudgmentLive,
		WorkflowHttpRuntimeLive,
		AutomationResourcesRuntimeLive,
		ArtifactBytesRuntimeLive,
		FileBytesRuntimeLive,
		HarnessLive,
		CustomToolFaultsLive,
		JsonReplyGraderLive,
		CustodyRewrapperLive,
		Layer.effect(ModelImageSupport, makePiModelImageSupport),
		OpenApiImporterLive,
	).pipe(
		Layer.provideMerge(SessionRunnerRuntimeLive),
		Layer.provideMerge(sessionClientLayer),
		Layer.provideMerge(executorLayer),
		Layer.provideMerge(tenantClient.layer),
		Layer.provideMerge(artifactStore.layer),
		Layer.provideMerge(memoryLayerObjects(layerObjects)),
		Layer.provideMerge(fileStore.layer),
		Layer.provideMerge(skillReaderLayer),
		Layer.provideMerge(
			Layer.succeed(HarnessLimits, {
				attempts: 2,
				baseDelay: "1 millis",
				interruptTimeout,
				settleMargin: "50 millis",
			}),
		),
		Layer.provide(Layer.effectDiscard(Effect.addFinalizer(() => Effect.promise(closeAll)))),
		Layer.provideMerge(vaultsLayer),
		Layer.provideMerge(Digest.layerWebCrypto),
		Layer.provideMerge(SecureRandom.layerWebCrypto),
		Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromUnknown(envOverrides))),
		Layer.provideMerge(Layer.succeed(SystemOneNetwork, systemOneNetwork)),
		Layer.provideMerge(Layer.succeed(AutomationHttpNetwork, automationHttpNetwork)),
		Layer.provideMerge(TestRuntimeContext),
	)
	const layer = Layer.mergeAll(
		Layer.succeed(EvalSettlement, evalSettlement),
		// No test may start failing on the day a provider retires the model it happens to name.
		Layer.succeed(ModelRetirements, []),
		Layer.merge(memoryCallsLive, SessionVersionMoverLive).pipe(Layer.provideMerge(base)),
	)

	const recordListing = (changes: ReadonlyArray<ListingChange>) =>
		Effect.flatMap(ListingStore, (store) => store.record(changes)).pipe(
			Effect.provide(listingStore),
		)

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
		layerObjects,
		artifactStore,
		fileStore,
		webhookDeliveries: webhookSupport.deliveries,
		tenantClient,
		sessionClient: sessionClientMem,
		automationClient,
		repoClient,
		usageStore,
		auditStore,
		recordListing,
		discardedWorkspaces,
		custodyRewraps,
		workspaceFiles,
		workspaceBinaryFiles,
		outputReads,
		outputListReads,
		outputWalks,
		failingOutputReads,
		savedTurns,
		saveOutputs,
		setBeforeOutputsList: (run: (sessionId: string) => void | Promise<void>) => {
			beforeOutputsList = run
		},
		setBeforeOutputsRead: (run: (sessionId: string) => void | Promise<void>) => {
			beforeOutputsRead = run
		},
		/** Holds each workspace discard until `run` settles, as a machine no runner removes would. */
		setBeforeDiscard: (run: (sessionId: string) => Promise<void>) => {
			beforeDiscard = run
		},
		preparedWorkspaces,
		workspaceCalls,
		savedWorkspaces,
		refusedWorkspaces,
		busyWorkspaces,
		repositoryTokens,
		preparations,
		beforeTokenStored,
		tokenDeliveries,
		memoryFiles,
		sessionMemoryCalls,
		artifactFiles,
		uploadedFiles,
		callSaveArtifact,
		saveSessionArtifact,
		sessionArtifactSaves: () => built().saves,
		runInWorld: <A>(effect: Effect.Effect<A>) => built().run(effect),
	}
}

const openApiJsonPath = runsFromSource(import.meta.url)
	? "../../public/openapi.json"
	: "../../../public/openapi.json"

const isJsonList = (value: Schema.Json): value is ReadonlyArray<Schema.Json> => Array.isArray(value)

/** The published document, whose paths have every reference written out except to a `kept` schema or into itself. */
export const openApiDocument = <Document>(kept: ReadonlyArray<string> = []): Document => {
	const document = JSON.parse(readFileSync(new URL(openApiJsonPath, import.meta.url), "utf8")) as {
		readonly paths: Schema.JsonObject
		readonly components: Readonly<Record<string, Schema.JsonObject>>
	}
	const expand = (value: Schema.Json, within: ReadonlyArray<string>): Schema.Json => {
		if (isJsonList(value)) {
			return value.map((entry) => expand(entry, within))
		}
		if (typeof value !== "object" || value === null) {
			return value
		}
		const reference = value["$ref"]
		if (typeof reference !== "string") {
			return Object.fromEntries(
				Object.entries(value).map(([key, entry]) => [key, expand(entry, within)]),
			)
		}
		const [kind = "", name = ""] = reference.split("/").slice(-2)
		const found = document.components[kind]?.[name]
		return found === undefined || kept.includes(name) || within.includes(name)
			? value
			: expand(found, [...within, name])
	}
	const paths = Object.defineProperties(
		{},
		Object.fromEntries(
			Object.entries(document.paths).map(([path, item]) => [
				path,
				{ enumerable: true, get: () => expand(item, []) },
			]),
		),
	)
	return { ...document, paths } as Document
}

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

export const createIdleSession = (
	apiFetch: Effect.Effect<
		HttpServerResponse.HttpServerResponse,
		never,
		HttpServerRequest.HttpServerRequest | RuntimeContext
	>,
	system?: string,
	agentFields: {
		readonly tools?: ReadonlyArray<AgentToolInput>
		readonly model?: string
	} = {},
) =>
	Effect.gen(function* () {
		const agentRes = yield* sendRequest(apiFetch, {
			method: "POST",
			path: "/v1/agents",
			headers: AUTH_HEADERS,
			body: {
				name: "Agent",
				model: "gpt-4o-mini",
				...(system === undefined ? {} : { system }),
				...agentFields,
			},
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

export const EXPECTED_REFUSAL_TEXT = "The model refused to complete the request."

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
