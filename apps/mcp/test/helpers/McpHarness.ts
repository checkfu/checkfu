import * as Domain from "@alchemy.run/domain"
import { ArtifactBytesKept } from "@checkfu/domain/Artifact/ArtifactBytes.external"
import { FileBytesKept } from "@checkfu/domain/File/FileBytes.external"
import { OutputsUnsaved } from "@checkfu/domain/Session/OutputsSaver.external"
import { SessionInputsUnresolved } from "@checkfu/domain/Automation/SessionInputs.external"
import { WorkflowHttp } from "@checkfu/domain/Automation/WorkflowHttp.external"
import { WorkflowTool } from "@checkfu/domain/Automation/WorkflowTool.external"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { makeArtifactStoreMemory } from "@checkfu/api/Artifacts/ArtifactStoreMemory"
import { makeArtifactDatabaseMemory } from "@checkfu/api/ArtifactData/ArtifactDatabaseMemory"
import { makeFileStoreMemory } from "@checkfu/api/Files/FileStoreMemory"
import { ArtifactLinksTest } from "@checkfu/api/Content/ArtifactLinks"
import { ProviderCredentialRegistry } from "@checkfu/api/Connection/ProviderCredentialRegistry"
import {
	CredentialSecretsLive,
	makeConnectionExecutorLayer,
} from "@checkfu/api/Connection/CredentialCustody"
import { vaultListingQueriesFrom } from "@checkfu/api/Http/Listing"
import { makeApiHandler } from "@checkfu/api/Http/Router"
import { CustomToolFaults, OpenApiImporter } from "@checkfu/api/Http/ToolSchemas"
import { SystemOneJudgmentLive, SystemOneNetwork } from "@checkfu/api/Judgment/SystemOne"
import { importOpenApi } from "@checkfu/api/OpenApi/OpenApiImport"
import { customToolFaults } from "@checkfu/harnesses/openapi"
import { SkillReader } from "@checkfu/api/Skills/SkillReader"
import { readSkill } from "@checkfu/api/Skills/ReadSkill"
import { makeWebhooksTestSupport } from "../../../api/test/helpers/WebhookTestLayer.ts"
import { makeWorkspacesTestSupport } from "@checkfu/api/Workspaces/WorkspaceTestLayer"
import { Checkfu, CheckfuHandlersLive } from "@checkfu/domain/Checkfu.model"
import { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import { MemoryIndex } from "@checkfu/domain/Memory/MemoryIndex.view"
import { WebhookEventsNoop } from "@checkfu/domain/Webhook/WebhookEvents.external"
import { boundedHarness } from "@checkfu/domain/Session/Harness.external"
import { Vaults, VaultsHandlersLive } from "@checkfu/domain/Vaults.model"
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

const toWebRequest = (input: RequestInfo | URL, init?: RequestInit): Request =>
	typeof input === "string" || "href" in input ? new Request(input, init) : input

export const MemoryIndexInTest = Context.Reference<
	(index: MemoryIndex["Service"]) => MemoryIndex["Service"]
>("MemoryIndexInTest", { defaultValue: () => (index) => index })

const CustomHarnessEnabledInTest = Context.Reference<boolean>("CustomHarnessEnabledInTest", {
	defaultValue: () => false,
})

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

export const makeTestServer = Effect.gen(function* () {
	const providerCredentials = yield* ProviderCredentialRegistry
	const memoryIndexInTest = yield* MemoryIndexInTest
	const customHarnessEnabled = yield* CustomHarnessEnabledInTest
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
	const listingStore = ListingStore.memory
	const webhooksTest = makeWebhooksTestSupport(listingStore)
	const workspacesTest = makeWorkspacesTestSupport(listingStore)
	const VaultsLive = Vaults.layer(
		VaultsHandlersLive.pipe(Layer.provide(listingStore), Layer.provide(WebhookEventsNoop)),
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
		Layer.provide(Domain.InMemory),
	)
	const ApiLayer = Layer.mergeAll(
		Layer.succeed(SkillReader, { read: (markdown) => Effect.promise(() => readSkill(markdown)) }),
		Layer.succeed(CustomToolFaults, (tools, taken) =>
			Effect.succeed(customToolFaults(tools, taken)),
		),
		Layer.succeed(OpenApiImporter, importOpenApi),
		webhooksTest.layer.pipe(Layer.provide(Domain.InMemory)),
		workspacesTest.layer.pipe(Layer.provide(Domain.InMemory)),
		VaultsLive,
		vaultListingQueriesFrom(VaultsLive),
		Checkfu.layer(
			CheckfuHandlersLive.pipe(
				Layer.provide(ArtifactBytesKept),
				Layer.provide(FileBytesKept),
				Layer.provide(OutputsUnsaved),
				Layer.provide(SessionInputsUnresolved),
				Layer.provide(listingStore),
				Layer.provide(WebhookEventsNoop),
				Layer.provide(HarnessLive),
				Layer.provide(SystemOneJudgmentLive),
				Layer.provide(
					workflowHttp === null ? Layer.empty : Layer.succeed(WorkflowHttp, workflowHttp),
				),
				Layer.provide(
					workflowTool === null ? Layer.empty : Layer.succeed(WorkflowTool, workflowTool),
				),
			),
		).pipe(Layer.provide(Domain.InMemory)),
		Layer.mergeAll(
			makeArtifactStoreMemory().layer,
			makeFileStoreMemory().layer,
			makeArtifactDatabaseMemory().layer,
			ArtifactLinksTest,
		).pipe(Layer.provide(Domain.InMemory)),
		HarnessLive,
	).pipe(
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
					...(customHarnessEnabled ? { CHECKFU_CUSTOM_HARNESS_ENABLED: "1" } : {}),
				}),
			),
		),
		Layer.provideMerge(TestRuntimeContext),
	)
	const apiContext = yield* Layer.build(ApiLayer)
	const index = yield* MemoryIndex.pipe(Effect.provide(apiContext))
	const api = yield* makeApiHandler.pipe(
		Effect.provideService(MemoryIndex, memoryIndexInTest(index)),
		Effect.provideService(ProviderCredentialRegistry, providerCredentials),
		Effect.provide(apiContext),
	)
	const runWithApi = Effect.runPromiseWith(apiContext)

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

	return { fetch, fetchWeb, connect, apiRequests, apiFetch }
})

export const makeRuntimeSelectionTestServer = makeTestServer.pipe(
	Effect.provideService(CustomHarnessEnabledInTest, true),
)
