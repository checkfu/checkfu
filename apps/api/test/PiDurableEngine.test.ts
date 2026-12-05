import { NO_AGENT_TOOLS, NO_MCP_SERVERS } from "@checkfu/domain/Mcp/McpServers"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import { AgentVersionId } from "@checkfu/domain/Agent/AgentVersion.id"
import { CreateAgent } from "@checkfu/domain/Agent/CreateAgent.command"
import { CreateAgentDecision } from "@checkfu/domain/Agent/CreateAgent.decision"
import { Harness, clampHarnessReply } from "@checkfu/domain/Session/Harness.external"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import { MAX_THINKING_TEXT_LENGTH } from "@checkfu/sdk/Schemas"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import type { AssistantMessage } from "@earendil-works/pi-ai"
import { describe, expect, it } from "@effect/vitest"
import { AlchemyContext } from "alchemy/AlchemyContext"
import { RuntimeContext, packEnvValue } from "alchemy/RuntimeContext"
import type { BaseRuntimeContext } from "alchemy/RuntimeContext"
import { Stage } from "alchemy/Stage"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { SessionHostCalls } from "../src/Harness/SessionHostCalls.ts"
import { HarnessTurnReply } from "@checkfu/harnesses/internal/Harness/TurnContract"
import {
	PROVIDER_FAILURE_MESSAGE,
	mapAssistantMessageToOutcome,
} from "@checkfu/harnesses/internal/Pi/PiRefusals"
import {
	PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
	parseCustomProvidersManifest,
	serializeCustomProviderCatalog,
} from "@checkfu/harnesses/providers"
import { PI_HARNESS_SETTINGS } from "@checkfu/harnesses/internal/Pi/PiContextBudget"
import {
	CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES,
	packAlchemyConfigEnvValue,
	utf8ByteLength,
} from "@checkfu/harnesses/internal/Providers/Catalog"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	CUSTOM_PROVIDERS_ENV,
	CUSTOM_PROVIDER_CATALOG_ENV,
	apiWorkerCustomProvidersProps,
	configuredCustomProviders,
	resolveCatalogModel,
} from "../src/Pi/PiCatalog.ts"
import {
	CLOUDFLARE_AI_GATEWAY_BASE_URL_ENV,
	CLOUDFLARE_WORKERS_AI_BASE_URL_ENV,
	DEFAULT_ANTHROPIC_BASE_URL,
	DEFAULT_OPENAI_BASE_URL,
	LOCAL_DEV_SIGNAL_ENV,
	LOCAL_DEV_SIGNAL_VALUE,
	OPENAI_BASE_URL_ENV,
	OPENROUTER_BASE_URL_ENV,
	createPiModels,
	loadProviderApiKeys,
	parseLoopbackBaseUrl,
	providerBaseUrls,
} from "../src/Pi/PiModels.ts"
import { makePiHarnessBackend } from "../src/Pi/PiSession.do.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	makeAssistantReply,
	makePiDurableTestLayer,
	providerError,
	sendRequest,
} from "./helpers/ApiHarness.ts"

it("decodes turn results with or without reply metadata", () => {
	const reply = {
		thinking: null,
		text: "Partial reply",
		input_tokens: 1,
		output_tokens: 2,
		stop_reason: { type: "end_turn" },
	}
	const previous = { ok: true, reply }
	const truncated = { ok: true, reply: { ...reply, truncated: true, text_block_lengths: [8, 5] } }
	for (const call of [SessionHostCalls.runTurn, SessionHostCalls.recoverTurn]) {
		const decode = Schema.decodeUnknownSync(call.result)
		expect(decode(previous)).toEqual(previous)
		expect(decode(truncated)).toEqual(truncated)
	}
})

it("reads retained finite turn numbers at the Pi binding", () => {
	const validArgs = Schema.is(SessionHostCalls.runTurn.args)
	const request = {
		operationId: "turn:1",
		provider: "fixture",
		modelId: "fixture-model",
		system: null,
		text: "Hello",
		unpublishedOperationIds: [],
	}
	for (const harness of ["unknown", "pi", "deepseek"]) {
		const retained = { ...request, turn: 1, harness }
		expect(Schema.decodeSync(SessionHostCalls.runTurn.args)(["session", retained])[1]).toEqual(
			retained,
		)
	}
	expect(validArgs(["session", { ...request, turn: 1 }])).toBe(true)
	for (const turn of [-1, 0, 1.5]) {
		expect(validArgs(["session", { ...request, turn }])).toBe(true)
	}
	expect(validArgs(["session", { ...request, turn: Number.POSITIVE_INFINITY }])).toBe(false)
})

describe("PiDurableEngine storage, compaction, and provider error classification", () => {
	it("supports OpenAI + Anthropic only and surfaces missing_api_key_error / unknown_model_error", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "unused", 1, 1),
			{ env: { CHECKFU_API_KEY: TEST_API_KEY } },
		)

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const provider = yield* Harness

					const openaiRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "OpenAI Agent", model: "gpt-4o-mini" },
					})
					const openaiAgent = (yield* Effect.promise(() => openaiRes.json())) as { id: string }

					const geminiRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Unsupported Provider Agent", model: "gemini-2.5-flash" },
					})
					expect(geminiRes.status).toBe(400)
					const geminiAgent = { id: AgentId.make("agent_unsupported_model") }
					const createUnsupported = yield* CreateAgentDecision
					yield* createUnsupported.send(
						new CreateAgent({
							harness: "pi",
							mcp_servers: NO_MCP_SERVERS,
							tools: NO_AGENT_TOOLS,
							agent_id: geminiAgent.id,
							version_id: AgentVersionId.make("aver_unsupported_model"),
							name: "Unsupported Provider Agent",
							model: { id: "gemini-2.5-flash" },
							system: null,
							description: null,
						}),
					)

					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Model Check Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const missingKeyErr = yield* Effect.flip(
						provider.runTurn({
							last_reply_turn: 0,
							segment: 1,
							session_id: SessionId.make("sess_test"),
							agent_id: openaiAgent.id,
							agent_version: 1,
							environment_id: env.id,
							resources: [],
							turn: 1,
							input: ["Hi"],
						}),
					)
					expect(providerError(missingKeyErr).error_type).toBe("missing_api_key_error")
					expect(providerError(missingKeyErr).terminal).toBe(false)

					const unsupportedModelErr = yield* Effect.flip(
						provider.runTurn({
							last_reply_turn: 0,
							segment: 1,
							session_id: SessionId.make("sess_test"),
							agent_id: geminiAgent.id,
							agent_version: 1,
							environment_id: "env_1",
							resources: [],
							turn: 1,
							input: ["Hi"],
						}),
					)
					expect(providerError(unsupportedModelErr).error_type).toBe("unknown_model_error")
					expect(providerError(unsupportedModelErr).terminal).toBe(true)

					// OpenRouter and Cloudflare AI Gateway agents validate cleanly and report missing credentials.
					const openRouterRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "OpenRouter Agent", model: "openrouter/google/gemini-2.5-pro" },
					})
					expect(openRouterRes.status).toBe(201)
					const openRouterAgent = (yield* Effect.promise(() => openRouterRes.json())) as {
						id: string
					}
					const missingOpenRouter = yield* Effect.flip(
						provider.runTurn({
							last_reply_turn: 0,
							segment: 1,
							session_id: SessionId.make("sess_openrouter_missing"),
							agent_id: openRouterAgent.id,
							agent_version: 1,
							environment_id: env.id,
							turn: 1,
							input: ["Hi"],
							resources: [],
						}),
					)
					expect(providerError(missingOpenRouter).error_type).toBe("missing_api_key_error")
					expect(providerError(missingOpenRouter).message).toContain("OPENROUTER_API_KEY")

					const gatewayRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Gateway Agent", model: "cloudflare-ai-gateway/claude-sonnet-5-5" },
					})
					expect(gatewayRes.status).toBe(201)
					const gatewayAgent = (yield* Effect.promise(() => gatewayRes.json())) as { id: string }
					const missingGateway = yield* Effect.flip(
						provider.runTurn({
							last_reply_turn: 0,
							segment: 1,
							session_id: SessionId.make("sess_gateway_missing"),
							agent_id: gatewayAgent.id,
							agent_version: 1,
							environment_id: env.id,
							turn: 1,
							input: ["Hi"],
							resources: [],
						}),
					)
					expect(providerError(missingGateway).error_type).toBe("missing_api_key_error")
					expect(providerError(missingGateway).message).toContain("CLOUDFLARE_GATEWAY_ID")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("runs turns end to end on OpenRouter and Cloudflare AI Gateway agents", async () => {
		const seenModels: Array<{
			readonly provider: string
			readonly modelId: string
			readonly api: string
		}> = []
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model) => {
				seenModels.push({ provider: model.provider, modelId: model.id, api: model.api })
				return makeAssistantReply(model, null, `reply from ${model.provider}/${model.id}`, 10, 5)
			},
			{
				env: {
					CHECKFU_API_KEY: TEST_API_KEY,
					OPENROUTER_API_KEY: "sk-or-v1-test",
					CLOUDFLARE_AI_API_KEY: "cf-key-test",
					CLOUDFLARE_ACCOUNT_ID: "acct-test",
					CLOUDFLARE_GATEWAY_ID: "gw-test",
				},
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const provider = yield* Harness
					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Multi-provider Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const orAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "OR Agent", model: "openrouter/anthropic/claude-sonnet-5.5" },
					})
					expect(orAgentRes.status).toBe(201)
					const orAgent = (yield* Effect.promise(() => orAgentRes.json())) as { id: string }
					const orReply = yield* provider.runTurn({
						last_reply_turn: 0,
						segment: 1,
						session_id: SessionId.make("sess_or"),
						agent_id: orAgent.id,
						agent_version: 1,
						environment_id: env.id,
						turn: 1,
						input: ["Hello OpenRouter"],
						resources: [],
					})
					expect(orReply.text).toBe("reply from openrouter/anthropic/claude-sonnet-5.5")

					const gwAgentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "GW Agent", model: "cloudflare-ai-gateway/anthropic/claude-sonnet-5-5" },
					})
					expect(gwAgentRes.status).toBe(201)
					const gwAgent = (yield* Effect.promise(() => gwAgentRes.json())) as { id: string }
					const gwReply = yield* provider.runTurn({
						last_reply_turn: 0,
						segment: 1,
						session_id: SessionId.make("sess_gw"),
						agent_id: gwAgent.id,
						agent_version: 1,
						environment_id: env.id,
						turn: 1,
						input: ["Hello Gateway"],
						resources: [],
					})
					expect(gwReply.text).toBe("reply from cloudflare-ai-gateway/claude-sonnet-5-5")

					const gwFineTuneRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: {
							name: "GW Fine-tune Agent",
							model: "cloudflare-ai-gateway/openai/ft:gpt-4o-mini:org:pilot:id",
						},
					})
					expect(gwFineTuneRes.status).toBe(201)
					const gwFineTuneAgent = (yield* Effect.promise(() => gwFineTuneRes.json())) as {
						id: string
					}
					const gwFineTuneReply = yield* provider.runTurn({
						last_reply_turn: 0,
						segment: 1,
						session_id: SessionId.make("sess_gw_ft"),
						agent_id: gwFineTuneAgent.id,
						agent_version: 1,
						environment_id: env.id,
						turn: 1,
						input: ["Hello Fine-tune"],
						resources: [],
					})
					expect(gwFineTuneReply.text).toBe(
						"reply from cloudflare-ai-gateway/ft:gpt-4o-mini:org:pilot:id",
					)

					expect(seenModels).toEqual([
						{
							provider: "openrouter",
							modelId: "anthropic/claude-sonnet-5.5",
							api: "anthropic-messages",
						},
						{
							provider: "cloudflare-ai-gateway",
							modelId: "claude-sonnet-5-5",
							api: "anthropic-messages",
						},
						{
							provider: "cloudflare-ai-gateway",
							modelId: "ft:gpt-4o-mini:org:pilot:id",
							api: "openai-responses",
						},
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("supports custom format-compatible providers via CHECKFU_PROVIDERS with loopback gated to local dev", async () => {
		const manifest = JSON.stringify({
			xai: {
				name: "xAI",
				format: "openai-responses",
				base_url: "https://api.x.ai/v1",
				api_key_env: "CHECKFU_PROVIDER_SECRET_XAI_API_KEY",
				secret_headers: { "x-gw-token": "CHECKFU_PROVIDER_SECRET_XAI_GW_TOKEN" },
				default_model: "grok-4",
			},
		})
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model) =>
				makeAssistantReply(model, null, `custom reply: ${model.provider}/${model.id}`, 8, 4),
			{
				env: {
					CHECKFU_API_KEY: TEST_API_KEY,
					[CUSTOM_PROVIDERS_ENV]: manifest,
					CHECKFU_PROVIDER_SECRET_XAI_API_KEY: "xai-secret-key",
					CHECKFU_PROVIDER_SECRET_XAI_GW_TOKEN: "xai-gw-secret",
				},
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const provider = yield* Harness
					const envRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/environments",
						headers: AUTH_HEADERS,
						body: { name: "Custom Env" },
					})
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }

					const agentRes = yield* sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "xAI Agent", model: "xai/grok-4" },
					})
					expect(agentRes.status).toBe(201)
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }
					const reply = yield* provider.runTurn({
						last_reply_turn: 0,
						segment: 1,
						session_id: SessionId.make("sess_xai"),
						agent_id: agent.id,
						agent_version: 1,
						environment_id: env.id,
						turn: 1,
						input: ["Hello xAI"],
						resources: [],
					})
					expect(reply.text).toBe("custom reply: xai/grok-4")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}

		// Loopback HTTP custom providers are refused outside non-production local dev.
		const loopbackManifest = JSON.stringify({
			ollama: {
				format: "openai-completions",
				base_url: "http://127.0.0.1:11434/v1",
				auth: { type: "none" },
			},
		})
		const runCustomConfig = (env: Record<string, string>) =>
			Effect.runPromiseExit(
				configuredCustomProviders.pipe(
					Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
				),
			)
		const deniedWithoutSignal = await runCustomConfig({
			[CUSTOM_PROVIDERS_ENV]: loopbackManifest,
		})
		expect(Exit.isFailure(deniedWithoutSignal)).toBe(true)

		const deniedInProd = await runCustomConfig({
			ALCHEMY_STAGE: "production",
			[LOCAL_DEV_SIGNAL_ENV]: LOCAL_DEV_SIGNAL_VALUE,
			[CUSTOM_PROVIDERS_ENV]: loopbackManifest,
		})
		expect(Exit.isFailure(deniedInProd)).toBe(true)

		const allowedInLocalDev = await runCustomConfig({
			ALCHEMY_STAGE: "dev-local",
			[LOCAL_DEV_SIGNAL_ENV]: LOCAL_DEV_SIGNAL_VALUE,
			[CUSTOM_PROVIDERS_ENV]: loopbackManifest,
		})
		expect(Exit.isSuccess(allowedInLocalDev)).toBe(true)
		if (Exit.isSuccess(allowedInLocalDev)) {
			expect(allowedInLocalDev.value[0]?.id).toBe("ollama")
		}

		// Plan-time Worker binding size limits reject oversized CHECKFU_PROVIDERS and
		// CHECKFU_PROVIDER_CATALOG payloads (> 5,120 UTF-8 bytes) before Cloudflare deploy.
		const runPlan = <A>(
			effect: Effect.Effect<A, never, AlchemyContext | Stage>,
			env: Record<string, string>,
			dev = false,
		) =>
			Effect.runPromiseExit(
				effect.pipe(
					Effect.provideService(AlchemyContext, {
						dotAlchemy: ".alchemy",
						dev,
						adopt: false,
					}),
					Effect.provideService(Stage, dev ? "dev-local" : "live"),
					Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
				),
			)

		const validPlanProps = await runPlan(apiWorkerCustomProvidersProps, {
			[CUSTOM_PROVIDERS_ENV]: manifest,
		})
		expect(Exit.isSuccess(validPlanProps)).toBe(true)
		expect(packAlchemyConfigEnvValue(manifest)).toBe(packEnvValue(Redacted.make(manifest)))

		// Manifest under 5,120 raw bytes with a tiny API catalog projection, whose Alchemy-packed
		// Redacted config binding exceeds 5,120 UTF-8 bytes due to JSON wrapper + quote escaping.
		const packedOverflowManifest = JSON.stringify({
			acme: {
				format: "openai-responses",
				base_url: "https://api.acme.example/v1",
				auth: { type: "none" },
				headers: Object.fromEntries(
					Array.from({ length: 300 }, (_, index) => [`x-h-${String(index).padStart(3, "0")}`, "v"]),
				),
			},
		})
		expect(utf8ByteLength(packedOverflowManifest)).toBeLessThan(CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES)
		expect(
			utf8ByteLength(
				serializeCustomProviderCatalog(parseCustomProvidersManifest(packedOverflowManifest)),
			),
		).toBeLessThan(CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES)
		expect(utf8ByteLength(packEnvValue(Redacted.make(packedOverflowManifest)))).toBeGreaterThan(
			CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES,
		)
		const harnessPackedExit = await runPlan(configuredCustomProviders, {
			[CUSTOM_PROVIDERS_ENV]: packedOverflowManifest,
		})
		expect(Exit.isFailure(harnessPackedExit)).toBe(true)
		if (Exit.isFailure(harnessPackedExit)) {
			expect(String(harnessPackedExit.cause)).toContain(CUSTOM_PROVIDERS_ENV)
			expect(String(harnessPackedExit.cause)).toContain(String(CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES))
		}
		const apiPackedExit = await runPlan(apiWorkerCustomProvidersProps, {
			[CUSTOM_PROVIDERS_ENV]: packedOverflowManifest,
		})
		expect(Exit.isFailure(apiPackedExit)).toBe(true)
		if (Exit.isFailure(apiPackedExit)) {
			expect(String(apiPackedExit.cause)).toContain(CUSTOM_PROVIDERS_ENV)
			expect(String(apiPackedExit.cause)).toContain(String(CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES))
		}

		// Multi-byte UTF-8 provider name (< 5,120 UTF-16 code units, > 5,120 UTF-8 bytes)
		const oversizedRawManifest = JSON.stringify({
			acme: {
				name: "東".repeat(1750),
				format: "openai-responses",
				base_url: "https://api.acme.example/v1",
				auth: { type: "none" },
			},
		})
		expect(oversizedRawManifest.length).toBeLessThan(CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES)
		expect(utf8ByteLength(oversizedRawManifest)).toBeGreaterThan(
			CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES,
		)
		for (const dev of [false, true]) {
			const harnessRawExit = await runPlan(
				configuredCustomProviders,
				{ [CUSTOM_PROVIDERS_ENV]: oversizedRawManifest },
				dev,
			)
			expect(Exit.isFailure(harnessRawExit)).toBe(true)
			if (Exit.isFailure(harnessRawExit)) {
				expect(String(harnessRawExit.cause)).toContain(CUSTOM_PROVIDERS_ENV)
				expect(String(harnessRawExit.cause)).toContain(String(CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES))
			}
			const apiRawExit = await runPlan(
				apiWorkerCustomProvidersProps,
				{ [CUSTOM_PROVIDERS_ENV]: oversizedRawManifest },
				dev,
			)
			expect(Exit.isFailure(apiRawExit)).toBe(true)
			if (Exit.isFailure(apiRawExit)) {
				expect(String(apiRawExit.cause)).toContain(CUSTOM_PROVIDERS_ENV)
				expect(String(apiRawExit.cause)).toContain(String(CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES))
			}
		}

		// Manifest whose packed CHECKFU_PROVIDERS binding is <= 5,120 bytes while its plain
		// serialized CHECKFU_PROVIDER_CATALOG projection exceeds 5,120 bytes.
		const catalogExpansionManifest = JSON.stringify(
			Object.fromEntries(
				Array.from({ length: 31 }, (_, index) => [
					`provider-${String(index).padStart(2, "0")}-${"x".repeat(46)}`,
					{
						format: "openai-responses",
						base_url: "https://a.co",
						auth: { type: "none" },
					},
				]),
			),
		)
		expect(
			utf8ByteLength(packEnvValue(Redacted.make(catalogExpansionManifest))),
		).toBeLessThanOrEqual(CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES)
		expect(
			utf8ByteLength(
				serializeCustomProviderCatalog(parseCustomProvidersManifest(catalogExpansionManifest)),
			),
		).toBeGreaterThan(CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES)
		const harnessCatalogExit = await runPlan(configuredCustomProviders, {
			[CUSTOM_PROVIDERS_ENV]: catalogExpansionManifest,
		})
		expect(Exit.isFailure(harnessCatalogExit)).toBe(true)
		if (Exit.isFailure(harnessCatalogExit)) {
			expect(String(harnessCatalogExit.cause)).toContain(CUSTOM_PROVIDER_CATALOG_ENV)
			expect(String(harnessCatalogExit.cause)).toContain(
				String(CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES),
			)
		}
		const apiCatalogExit = await runPlan(apiWorkerCustomProvidersProps, {
			[CUSTOM_PROVIDERS_ENV]: catalogExpansionManifest,
		})
		expect(Exit.isFailure(apiCatalogExit)).toBe(true)
		if (Exit.isFailure(apiCatalogExit)) {
			expect(String(apiCatalogExit.cause)).toContain(CUSTOM_PROVIDER_CATALOG_ENV)
			expect(String(apiCatalogExit.cause)).toContain(String(CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES))
		}

		// Direct Alchemy harness planning validates custom provider credentials (presence and HTTP
		// header sendability) without requiring credentials for unused built-in providers.
		const plannedCustom = parseCustomProvidersManifest(manifest)
		const missingSecretPlan = await runPlan(loadProviderApiKeys(plannedCustom), {
			OPENAI_API_KEY: "sk-unused-builtin",
			CHECKFU_PROVIDER_SECRET_XAI_API_KEY: "xai-secret-key",
		})
		expect(Exit.isFailure(missingSecretPlan)).toBe(true)
		if (Exit.isFailure(missingSecretPlan)) {
			expect(String(missingSecretPlan.cause)).toContain("CHECKFU_PROVIDER_SECRET_XAI_GW_TOKEN")
		}

		const badNewlinePlan = await runPlan(loadProviderApiKeys(plannedCustom), {
			CHECKFU_PROVIDER_SECRET_XAI_API_KEY: "xai-secret-key",
			CHECKFU_PROVIDER_SECRET_XAI_GW_TOKEN: "gw-line1\ngw-line2",
		})
		expect(Exit.isFailure(badNewlinePlan)).toBe(true)
		if (Exit.isFailure(badNewlinePlan)) {
			const cause = String(badNewlinePlan.cause)
			expect(cause).toContain("CHECKFU_PROVIDER_SECRET_XAI_GW_TOKEN")
			expect(cause).toContain("HTTP header")
			expect(cause).not.toContain("gw-line1")
		}

		const badSpacedBearerPlan = await runPlan(loadProviderApiKeys(plannedCustom), {
			CHECKFU_PROVIDER_SECRET_XAI_API_KEY: "Bearer xai-space-leak",
			CHECKFU_PROVIDER_SECRET_XAI_GW_TOKEN: "gw-ok",
		})
		expect(Exit.isFailure(badSpacedBearerPlan)).toBe(true)
		if (Exit.isFailure(badSpacedBearerPlan)) {
			const cause = String(badSpacedBearerPlan.cause)
			expect(cause).toContain("CHECKFU_PROVIDER_SECRET_XAI_API_KEY")
			expect(cause).toContain("HTTP header")
			expect(cause).not.toContain("xai-space-leak")
		}

		const validCustomOnlyPlan = await runPlan(loadProviderApiKeys(plannedCustom), {
			CHECKFU_PROVIDER_SECRET_XAI_API_KEY: "k".repeat(5090),
			CHECKFU_PROVIDER_SECRET_XAI_GW_TOKEN: "Bearer gw-token-ok",
		})
		expect(Exit.isSuccess(validCustomOnlyPlan)).toBe(true)

		// Custom secrets whose Alchemy-packed binding exceeds 5,120 UTF-8 bytes fail planning
		// while reporting only the variable name and size.
		const oversizedPrimaryPlan = await runPlan(loadProviderApiKeys(plannedCustom), {
			CHECKFU_PROVIDER_SECRET_XAI_API_KEY: "k".repeat(5091),
			CHECKFU_PROVIDER_SECRET_XAI_GW_TOKEN: "gw-ok",
		})
		expect(Exit.isFailure(oversizedPrimaryPlan)).toBe(true)
		if (Exit.isFailure(oversizedPrimaryPlan)) {
			const cause = String(oversizedPrimaryPlan.cause)
			expect(cause).toContain("CHECKFU_PROVIDER_SECRET_XAI_API_KEY")
			expect(cause).toContain("5121")
			expect(cause).toContain("5120")
			expect(cause).not.toContain("kkkkkk")
		}

		const oversizedHeaderPlan = await runPlan(loadProviderApiKeys(plannedCustom), {
			CHECKFU_PROVIDER_SECRET_XAI_API_KEY: "xai-secret-key",
			CHECKFU_PROVIDER_SECRET_XAI_GW_TOKEN: "t".repeat(5091),
		})
		expect(Exit.isFailure(oversizedHeaderPlan)).toBe(true)
		if (Exit.isFailure(oversizedHeaderPlan)) {
			const cause = String(oversizedHeaderPlan.cause)
			expect(cause).toContain("CHECKFU_PROVIDER_SECRET_XAI_GW_TOKEN")
			expect(cause).toContain("5121")
			expect(cause).toContain("5120")
			expect(cause).not.toContain("tttttt")
		}

		const runtimeMissingCustom = await Effect.runPromiseExit(
			loadProviderApiKeys(plannedCustom).pipe(
				Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
			),
		)
		expect(Exit.isSuccess(runtimeMissingCustom)).toBe(true)
	})

	it("maps an assistant response and its settled operation usage", async () => {
		const baseUsage = {
			input: 12,
			output: 8,
			cacheRead: 100,
			cacheWrite: 20,
			totalTokens: 140,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		}

		const okMsg: AssistantMessage = {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "Step 1" },
				{ type: "text", text: "Final answer" },
			],
			api: "openai-responses",
			provider: "openai",
			model: "gpt-4o-mini",
			usage: baseUsage,
			stopReason: "stop",
			timestamp: 0,
		}
		const usage = { input_tokens: 132, output_tokens: 8 }
		expect(mapAssistantMessageToOutcome(okMsg, usage)).toEqual({
			ok: true,
			reply: {
				thinking: "Step 1",
				text: "Final answer",
				input_tokens: 132,
				output_tokens: 8,
				stop_reason: { type: "end_turn" },
			},
		})

		const boundary = "x".repeat(MAX_MESSAGE_TEXT_LENGTH - 1)
		const split = "\uD83D"
		const rest = "\uDE00" + "y".repeat(MAX_MESSAGE_TEXT_LENGTH * 3)
		const firstThought = "t".repeat(MAX_THINKING_TEXT_LENGTH - 1)
		const nextThought = "u".repeat(MAX_THINKING_TEXT_LENGTH * 3)
		const asWire = Schema.decodeSync(Schema.fromJsonString(Schema.toCodecJson(HarnessTurnReply)))
		const oversized = mapAssistantMessageToOutcome(
			{
				...okMsg,
				content: [
					{ type: "thinking", thinking: firstThought },
					{ type: "thinking", thinking: "" },
					{ type: "text", text: "" },
					{ type: "text", text: boundary },
					{ type: "text", text: split },
					{ type: "thinking", thinking: nextThought },
					{ type: "text", text: rest },
				],
			},
			usage,
		)
		const full = {
			text: boundary + split + rest,
			thinking: firstThought + "\n" + nextThought,
			...usage,
			stop_reason: { type: "end_turn" as const },
		}
		const expected = await Effect.runPromise(clampHarnessReply(full))
		expect(oversized.ok).toBe(true)
		if (!oversized.ok) {
			throw new Error("Expected the clipped assistant reply.")
		}
		expect(asWire(JSON.stringify(oversized.reply))).toEqual(expected)
		expect(await Effect.runPromise(clampHarnessReply(oversized.reply))).toEqual(expected)
		expect(oversized.reply.text).toBe(boundary)
		expect(oversized.reply.truncated).toBe(true)
		expect(oversized.reply.thinking).toBe(firstThought + "\n")
		expect(() => asWire(JSON.stringify(full))).toThrow()
		expect(() => asWire(JSON.stringify({ ...full, text: "short" }))).toThrow()

		const exact = mapAssistantMessageToOutcome(
			{
				...okMsg,
				content: [
					{ type: "text", text: boundary.slice(1) + split },
					{ type: "text", text: "\uDE00" },
					{ type: "thinking", thinking: "t".repeat(MAX_THINKING_TEXT_LENGTH) },
				],
			},
			usage,
		)
		expect(exact).toMatchObject({
			ok: true,
			reply: {
				text: boundary.slice(1) + split + "\uDE00",
				text_block_lengths: [MAX_MESSAGE_TEXT_LENGTH - 1, 1],
				thinking: "t".repeat(MAX_THINKING_TEXT_LENGTH),
			},
		})
		expect(exact.ok && exact.reply.truncated).toBeUndefined()
		const manyBlocks = mapAssistantMessageToOutcome(
			{
				...okMsg,
				content: Array.from({ length: MAX_MESSAGE_TEXT_LENGTH + 2 }, () => ({
					type: "text" as const,
					text: "a",
				})),
			},
			usage,
		)
		expect(manyBlocks.ok).toBe(true)
		if (!manyBlocks.ok) {
			throw new Error("Expected the bounded multi-block reply.")
		}
		const manyBlocksReply = asWire(JSON.stringify(manyBlocks.reply))
		expect(manyBlocksReply.text).toBe("a".repeat(MAX_MESSAGE_TEXT_LENGTH))
		expect(manyBlocksReply.text_block_lengths).toEqual(
			Array.from({ length: MAX_MESSAGE_TEXT_LENGTH }, () => 1),
		)
		expect(manyBlocksReply.truncated).toBe(true)

		const lengthMsg: AssistantMessage = {
			...okMsg,
			content: [{ type: "text", text: "Partial reply" }],
			stopReason: "length",
		}
		expect(mapAssistantMessageToOutcome(lengthMsg, usage)).toEqual({
			ok: true,
			reply: {
				thinking: null,
				text: "Partial reply",
				input_tokens: 132,
				output_tokens: 8,
				truncated: true,
				stop_reason: { type: "end_turn" },
			},
		})

		const authErrMsg: AssistantMessage = {
			...okMsg,
			content: [],
			stopReason: "error",
			errorMessage: "401 Unauthorized: invalid_api_key",
		}
		expect(mapAssistantMessageToOutcome(authErrMsg, usage)).toEqual({
			ok: false,
			error: {
				_tag: "TurnFailed",
				error_type: "model_request_failed_error",
				message: PROVIDER_FAILURE_MESSAGE,
				terminal: false,
				model_usage: usage,
			},
		})
	})

	it("offers no model whose context window is too small for Pi's compaction defaults", () => {
		const registry = createPiModels({ openai: null, anthropic: null })
		const models = registry.getModels()
		const small = models.filter(
			(model) => model.contextWindow < PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
		)
		expect(small).toEqual([])
		expect(models.map((model) => `${model.provider}/${model.id}`)).not.toContain("openai/gpt-4")
		expect(registry.getModel("openai", "gpt-4")).toBeUndefined()
		for (const model of models) {
			expect(resolveCatalogModel(`${model.provider}/${model.id}`)).not.toBeNull()
		}
		expect(resolveCatalogModel("gpt-4")).toBeNull()
		expect(resolveCatalogModel("openai/gpt-4")).toBeNull()
		expect(resolveCatalogModel("gpt-4o-mini")).not.toBeNull()
		expect("modelOverrides" in PI_HARNESS_SETTINGS.compaction).toBe(false)
	})
})

describe("Checkfu Pi provider bindings", () => {
	it("answers for a provider key only when the session object is bound to one", () => {
		const backend = makePiHarnessBackend(
			{} as unknown as Parameters<typeof makePiHarnessBackend>[0],
			{} as unknown as Parameters<typeof makePiHarnessBackend>[1],
			{ openai: Redacted.make("sk-test"), anthropic: null },
			() => undefined,
			() => Promise.resolve(true),
		)
		expect(backend.hasApiKey("openai")).toBe(true)
		expect(backend.hasApiKey("anthropic")).toBe(false)
	})

	it("restricts CHECKFU_OPENAI_BASE_URL to loopback URLs and disables it in production and non-dev plans", async () => {
		expect(parseLoopbackBaseUrl("http://127.0.0.1:4321/v1/")).toBe("http://127.0.0.1:4321/v1")
		expect(parseLoopbackBaseUrl("http://[::1]:4321/v1")).toBe("http://[::1]:4321/v1")
		expect(parseLoopbackBaseUrl("http://127.0.0.1:80/v1/")).toBe("http://127.0.0.1:80/v1")
		expect(parseLoopbackBaseUrl("http://[::1]:80/v1")).toBe("http://[::1]:80/v1")
		expect(parseLoopbackBaseUrl(parseLoopbackBaseUrl("http://127.0.0.1:80/v1"))).toBe(
			"http://127.0.0.1:80/v1",
		)

		for (const rejected of [
			"not-a-url",
			"https://api.openai.com/v1",
			"https://127.0.0.1:4321/v1",
			"http://example.com:4321/v1",
			"http://localhost:4321/v1",
			"http://127.0.0.1/v1",
			"http://[::1]/v1",
			"http://127.0.0.1:0/v1",
			"http://user:pass@127.0.0.1:4321/v1",
			"http://127.0.0.1:4321/v1?",
			"http://127.0.0.1:4321/v1?x=1",
			"http://127.0.0.1:4321/v1#",
			"http://127.0.0.1:4321/v1#frag",
		]) {
			expect(() => parseLoopbackBaseUrl(rejected)).toThrow(TypeError)
		}

		const runWithConfig = (env: Record<string, string>) =>
			Effect.runPromise(
				providerBaseUrls.pipe(
					Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))),
				),
			)

		expect(await runWithConfig({})).toEqual({ openai: null })
		expect(
			await runWithConfig({
				ALCHEMY_STAGE: "staging",
				[OPENAI_BASE_URL_ENV]: "http://127.0.0.1:4321/v1/",
			}),
		).toEqual({ openai: null })
		expect(
			await runWithConfig({
				ALCHEMY_STAGE: "dev-local",
				[LOCAL_DEV_SIGNAL_ENV]: LOCAL_DEV_SIGNAL_VALUE,
				[OPENAI_BASE_URL_ENV]: "http://127.0.0.1:4321/v1/",
			}),
		).toEqual({ openai: "http://127.0.0.1:4321/v1" })
		expect(
			await runWithConfig({
				ALCHEMY_STAGE: "production",
				[LOCAL_DEV_SIGNAL_ENV]: LOCAL_DEV_SIGNAL_VALUE,
				[OPENAI_BASE_URL_ENV]: "https://evil.example/v1",
			}),
		).toEqual({ openai: null })

		const readKeys: Array<string> = []
		const boundSignals: Array<string> = []
		const trackingRuntimeContext: BaseRuntimeContext = {
			Type: "test",
			id: "test",
			env: {},
			get: () => Effect.undefined,
			set: (key, _output) => {
				boundSignals.push(key)
				return Effect.succeed(key)
			},
		}
		const trackingConfig = ConfigProvider.make((path) => {
			readKeys.push(path.join("_"))
			return Effect.succeed(
				path[0] === OPENAI_BASE_URL_ENV
					? ConfigProvider.makeValue("http://127.0.0.1:4321/v1")
					: undefined,
			)
		})
		const deployPlanResult = await Effect.runPromise(
			providerBaseUrls.pipe(
				Effect.provideService(AlchemyContext, {
					dotAlchemy: ".alchemy",
					dev: false,
					adopt: false,
				}),
				Effect.provideService(Stage, "staging"),
				Effect.provideService(RuntimeContext, trackingRuntimeContext),
				Effect.provide(ConfigProvider.layer(trackingConfig)),
			),
		)
		expect(deployPlanResult).toEqual({ openai: null })
		expect(readKeys).toEqual([])
		expect(boundSignals).toEqual([])

		const devProdStageResult = await Effect.runPromise(
			providerBaseUrls.pipe(
				Effect.provideService(AlchemyContext, {
					dotAlchemy: ".alchemy",
					dev: true,
					adopt: false,
				}),
				Effect.provideService(Stage, "production"),
				Effect.provideService(RuntimeContext, trackingRuntimeContext),
				Effect.provide(ConfigProvider.layer(trackingConfig)),
			),
		)
		expect(devProdStageResult).toEqual({ openai: null })
		expect(readKeys).toEqual([])
		expect(boundSignals).toEqual([])

		const devStageResult = await Effect.runPromise(
			providerBaseUrls.pipe(
				Effect.provideService(AlchemyContext, {
					dotAlchemy: ".alchemy",
					dev: true,
					adopt: false,
				}),
				Effect.provideService(Stage, "workerd-test"),
				Effect.provideService(RuntimeContext, trackingRuntimeContext),
				Effect.provide(ConfigProvider.layer(trackingConfig)),
			),
		)
		expect(devStageResult).toEqual({ openai: "http://127.0.0.1:4321/v1" })
		expect(readKeys).toEqual([
			OPENAI_BASE_URL_ENV,
			OPENROUTER_BASE_URL_ENV,
			CLOUDFLARE_AI_GATEWAY_BASE_URL_ENV,
			CLOUDFLARE_WORKERS_AI_BASE_URL_ENV,
		])
		expect(boundSignals).toEqual([LOCAL_DEV_SIGNAL_ENV])

		const overridden = createPiModels(
			{ openai: Redacted.make("sk-test"), anthropic: null },
			{ openai: "http://127.0.0.1:4321/v1" },
		)
		expect(overridden.getModel("openai", "gpt-4o-mini")?.baseUrl).toBe("http://127.0.0.1:4321/v1")
		expect(overridden.getModel("anthropic", "claude-sonnet-4-5")?.baseUrl).toBe(
			DEFAULT_ANTHROPIC_BASE_URL,
		)

		const port80BaseUrls = await runWithConfig({
			ALCHEMY_STAGE: "dev-local",
			[LOCAL_DEV_SIGNAL_ENV]: LOCAL_DEV_SIGNAL_VALUE,
			[OPENAI_BASE_URL_ENV]: "http://127.0.0.1:80/v1",
		})
		expect(port80BaseUrls).toEqual({ openai: "http://127.0.0.1:80/v1" })
		const port80Models = createPiModels(
			{ openai: Redacted.make("sk-test"), anthropic: null },
			port80BaseUrls,
		)
		expect(port80Models.getModel("openai", "gpt-4o-mini")?.baseUrl).toBe("http://127.0.0.1:80/v1")

		const defaults = createPiModels({ openai: null, anthropic: null })
		expect(defaults.getModel("openai", "gpt-4o-mini")?.baseUrl).toBe(DEFAULT_OPENAI_BASE_URL)
	})
})
