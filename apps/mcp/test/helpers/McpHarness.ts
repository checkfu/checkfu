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
import { dashboardSession } from "@checkfu/api/Http/ApiKeyAuth"
import { TokenSigningTest } from "@checkfu/api/Session/TokenSigning"
import { makeApiHandler } from "@checkfu/api/Http/Router"
import { SessionInputsLive } from "@checkfu/api/Http/SessionInputs"
import { ResourceEventsNoop } from "@checkfu/api/ResourceEvents"
import { CustomToolFaults, OpenApiImporter } from "@checkfu/api/Http/ToolSchemas"
import { SystemOneJudgmentLive, SystemOneNetwork } from "@checkfu/api/Judgment/SystemOne"
import { importOpenApi } from "@checkfu/api/OpenApi/OpenApiImport"
import { ModelRetirements } from "@checkfu/api/Pi/PiCatalog"
import { makePiModelImageSupport } from "@checkfu/api/Pi/PiModelImageSupport"
import { makeRepoClientMemory } from "@checkfu/api/Repo/RepoClientMemory"
import { makeSessionClientMemory } from "@checkfu/api/Session/SessionClientMemory"
import { SessionEventBusRemoteLive } from "@checkfu/api/Session/SessionEventBus"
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
import { WorkflowHttp, WorkflowTool } from "@checkfu/domain/Automation"
import { OutputsUnsaved, boundedHarness } from "@checkfu/domain/Session"
import { WebhookEventsNoop } from "@checkfu/domain/Webhook"
import { customToolFaults } from "@checkfu/pi/openapi"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as McpClient from "effect/ai/McpClient"
import * as McpProtocol from "effect/ai/McpProtocol"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
import { traceTestLayer } from "../../../api/test/helpers/TraceTestLayer.ts"
import { makeWebhooksTestSupport } from "../../../api/test/helpers/WebhookTestLayer.ts"
import { ApiBinding } from "../../src/GeneratedRuntime.ts"
import { CREDENTIAL_CHECK_PATH, MCP_PATH, makeMcpWebHandler } from "../../src/Server.ts"

const TEST_RUNTIME = {
	Type: "Test",
	id: "test",
	env: {},
	get: () => Effect.undefined,
	set: (id: string) => Effect.succeed(id),
}
const TestRuntimeContext = Layer.succeed(RuntimeContext, TEST_RUNTIME)

export const TEST_API_KEY = "ck_mcp_test_secret"
export const MCP_ORIGIN = "http://mcp.test"
export const MCP_URL = `${MCP_ORIGIN}${MCP_PATH}`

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

export const JudgmentNetworkInTest = Context.Reference<typeof fetch | null>(
	"JudgmentNetworkInTest",
	{
		defaultValue: () => null,
	},
)

export const WorkflowHttpInTest = Context.Reference<WorkflowHttp["Service"] | null>(
	"WorkflowHttpInTest",
	{ defaultValue: () => null },
)

export const WorkflowToolInTest = Context.Reference<WorkflowTool["Service"] | null>(
	"WorkflowToolInTest",
	{ defaultValue: () => null },
)

// Every stored secret here is already sealed under the only key.
const sealedCustody = Layer.succeed(CustodyRewrapper, {
	vault: () => Effect.succeed({ updated: 0, skipped: 1, locked: 0 }),
	session: () => Effect.succeed({ updated: 0, skipped: 1, locked: 0 }),
})
const dashboardBindings = new Set<
	(
		command: Parameters<typeof dashboardSession>[0],
	) => Promise<Effect.Success<ReturnType<typeof dashboardSession>>>
>()
// Browser fixtures often wrap apiFetch to delay one request. Keep the private binding out of HTTP.
export const currentDashboardBinding = () => {
	if (dashboardBindings.size > 1) {
		throw new Error("More than one dashboard API in this test scope.")
	}
	return dashboardBindings.values().next().value
}
export const makeTestServer = Effect.gen(function* () {
	const providerCredentials = yield* ProviderCredentialRegistry
	const judgmentNetwork = yield* JudgmentNetworkInTest
	const workflowHttp = yield* WorkflowHttpInTest
	const workflowTool = yield* WorkflowToolInTest
	const HarnessLive = boundedHarness(
		Effect.succeed({
			runTurn: (args: { readonly input: ReadonlyArray<string> }) =>
				Effect.succeed({
					thinking: null,
					text: `Echo: ${args.input.join(" | ")}`,
					input_tokens: 10,
					output_tokens: 5,
					stop_reason: { type: "end_turn" as const },
				}),
			interrupt: () => Effect.void,
			discardWorkspace: () => Effect.void,
			eraseSession: () => Effect.void,
			storeRepositoryToken: () => Effect.void,
		}),
	)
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
	const skillReaderLayer = Layer.succeed(SkillReader, {
		read: (markdown) => Effect.promise(() => readSkill(markdown)),
	})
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
	const WorkflowHttpLayer =
		workflowHttp === null ? Layer.empty : Layer.succeed(WorkflowHttp, workflowHttp)
	const WorkflowToolLayer =
		workflowTool === null ? Layer.empty : Layer.succeed(WorkflowTool, workflowTool)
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
			WorkflowHttpLayer,
			WorkflowToolLayer,
			SecureRandom.layerWebCrypto,
		]),
	)
	const ArtifactBytesRuntimeLive = ArtifactBytesLive.pipe(Layer.provide(artifactStore.layer))
	const FileBytesRuntimeLive = FileBytesLive.pipe(Layer.provide(fileStore.layer))

	const ApiLayer = Layer.mergeAll(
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
		WorkflowHttpLayer,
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
		Layer.provideMerge(sealedCustody),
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
		Layer.provideMerge(Layer.succeed(SystemOneNetwork, judgmentNetwork ?? globalThis.fetch)),
		Layer.provideMerge(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					CHECKFU_API_KEY: TEST_API_KEY,
					OPENAI_API_KEY: "sk-fixture-openai",
					ANTHROPIC_API_KEY: "sk-fixture-anthropic",
					...(judgmentNetwork === null ? {} : { TYPESAFE_API_KEY: "fixture-key" }),
				}),
			),
		),
		Layer.provideMerge(TestRuntimeContext),
	)
	const apiContext = yield* Layer.build(ApiLayer)
	const api = yield* makeApiHandler.pipe(
		Effect.provide(TokenSigningTest),
		Effect.provideService(ProviderCredentialRegistry, providerCredentials),
		Effect.provide(apiContext),
	)
	const runWithApi = Effect.runPromiseWith(apiContext)
	const dashboard = (command: Parameters<typeof dashboardSession>[0]) =>
		runWithApi(dashboardSession(command))
	dashboardBindings.add(dashboard)
	yield* Effect.addFinalizer(() =>
		Effect.sync(() => {
			dashboardBindings.delete(dashboard)
		}),
	)

	const apiRequests: Array<Request> = []
	const apiFetch: typeof globalThis.fetch = (input, init) => {
		const request = toWebRequest(input, init)
		if (new URL(request.url).pathname !== CREDENTIAL_CHECK_PATH) {
			apiRequests.push(request.clone())
		}
		return runWithApi(
			api.fetch.pipe(
				Effect.provideService(
					HttpServerRequest.HttpServerRequest,
					HttpServerRequest.fromWeb(request),
				),
				Effect.provideService(RuntimeContext, TEST_RUNTIME),
				Effect.map((response) => HttpServerResponse.toWeb(response)),
			),
		)
	}

	const mcp = makeMcpWebHandler()
	yield* Effect.addFinalizer(() => Effect.promise(() => mcp.dispose()))
	const fetchWeb: typeof globalThis.fetch = (input, init) =>
		mcp.handler(toWebRequest(input, init), Context.make(ApiBinding, { fetch: apiFetch }))

	const fetch = (request: Request, api: ApiBinding["Service"] = { fetch: apiFetch }) =>
		Effect.promise(() => mcp.handler(request, Context.make(ApiBinding, api)))

	const connect = (options?: {
		readonly apiKey?: string
		readonly protocol?: McpProtocol.ProtocolAdapter<McpClient.ProtocolVersion>
	}) =>
		McpClient.make({ name: "checkfu-mcp-test", version: "0.0.0" }).pipe(
			Effect.provideServiceEffect(
				McpClient.Transport,
				McpClient.http({
					url: MCP_URL,
					protocol: options?.protocol ?? McpProtocol.v2026_07_28,
					headers: { authorization: `Bearer ${options?.apiKey ?? TEST_API_KEY}` },
				}),
			),
			Effect.provide(
				FetchHttpClient.layer.pipe(
					Layer.provide(
						Layer.succeed(FetchHttpClient.Fetch, (input, init) =>
							mcp.handler(toWebRequest(input, init), Context.make(ApiBinding, { fetch: apiFetch })),
						),
					),
				),
			),
		)

	return { fetch, fetchWeb, connect, apiRequests, apiFetch, runWithApi }
})
