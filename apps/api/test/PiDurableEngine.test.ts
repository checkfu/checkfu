import { NO_AGENT_TOOLS, NO_MCP_SERVERS } from "@checkfu/domain/Mcp/McpServers"
import { createServer } from "node:http"
import { PassThrough } from "node:stream"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import { AgentVersionId } from "@checkfu/domain/Agent/AgentVersion.id"
import { CreateAgent } from "@checkfu/domain/Agent/CreateAgent.command"
import { CreateAgentDecision } from "@checkfu/domain/Agent/CreateAgent.decision"
import { Harness, clampHarnessReply } from "@checkfu/domain/Session/Harness.external"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/sdk/Limits"
import { MAX_THINKING_TEXT_LENGTH, ProviderCredentialId } from "@checkfu/sdk/Schemas"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable"
import { describe, expect, it, vi } from "@effect/vitest"
import { AlchemyContext } from "alchemy/AlchemyContext"
import { RuntimeContext, packEnvValue } from "alchemy/RuntimeContext"
import type { BaseRuntimeContext } from "alchemy/RuntimeContext"
import { Stage } from "alchemy/Stage"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Logger from "effect/Logger"
import * as Redacted from "effect/Redacted"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { SessionHostCalls } from "../src/Harness/SessionHostCalls.ts"
import { HarnessTurnReply } from "@checkfu/cloudflare-harnesses/internal/Harness/TurnContract"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	PI_DEFAULT_COMPACTION_MIN_CONTEXT_WINDOW,
	PI_HARNESS_SETTINGS,
} from "@checkfu/cloudflare-harnesses/internal/Pi/PiContextBudget"
import {
	CLOUDFLARE_WORKER_ENV_VAR_MAX_BYTES,
	packAlchemyConfigEnvValue,
	parseCustomProvidersManifest,
	serializeCustomProviderCatalog,
	utf8ByteLength,
} from "@checkfu/cloudflare-harnesses/internal/Providers/Catalog"
import {
	CUSTOM_PROVIDERS_ENV,
	CUSTOM_PROVIDER_CATALOG_ENV,
	apiWorkerCustomProvidersProps,
	configuredCustomProviders,
	resolveCatalogModel,
} from "../src/Pi/PiCatalog.ts"
import {
	AbortGrace,
	RestoredHistoryLimit,
	abortPiDurableTurn,
	closeUnsubmittedPiDurableTurn,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "@checkfu/cloudflare-harnesses/internal/Pi/PiDurableEngine"
import type { PiDurableBackend } from "@checkfu/cloudflare-harnesses/internal/Pi/PiDurableEngine"
import type {
	HarnessTurnOutcome,
	HarnessTurnRequest,
} from "@checkfu/cloudflare-harnesses/internal/Harness/TurnContract"
import {
	CLOUDFLARE_AI_GATEWAY_BASE_URL_ENV,
	CLOUDFLARE_WORKERS_AI_BASE_URL_ENV,
	DEFAULT_ANTHROPIC_BASE_URL,
	DEFAULT_OPENAI_BASE_URL,
	LOCAL_DEV_SIGNAL_ENV,
	LOCAL_DEV_SIGNAL_VALUE,
	OPENAI_BASE_URL_ENV,
	OPENROUTER_BASE_URL_ENV,
	createNoRedirectProviderFetch,
	createPiModels,
	loadProviderApiKeys,
	parseLoopbackBaseUrl,
	providerBaseUrls,
} from "../src/Pi/PiModels.ts"
import {
	PROVIDER_FAILURE_MESSAGE,
	createCheckfuRegistry,
	isProviderRefusalStopReason,
	isRefusalAssistantMessage,
	mapAssistantMessageToOutcome,
} from "@checkfu/cloudflare-harnesses/internal/Pi/PiRefusals"
import { makePiHarnessBackend, runPiSessionTurn } from "../src/Pi/PiSession.do.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	extractLastUserText,
	extractSystemText,
	makeAssistantReply,
	makePiDurableTestLayer,
	makeScriptedPiModels,
	providerError,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { ActiveUsage, SettledUsage } from "@checkfu/cloudflare-harnesses/internal/Pi/PiTurnUsage"
import { createInMemoryPiDurableBackend, storedWrites } from "./helpers/InMemoryPiBackend.ts"
import type { InMemoryPiDurableBackend, InMemoryStorage } from "./helpers/InMemoryPiBackend.ts"
import {
	measurePause,
	observePauseWait,
	reportPauseMeasurement,
	waitForPauseProbe,
} from "./helpers/PiPauseProbe.ts"

it("rejects invalid token counts on the harness reply wire", () => {
	const reply = {
		thinking: null,
		text: "done",
		input_tokens: 1,
		output_tokens: 2,
		stop_reason: { type: "end_turn" },
	}
	const validReply = Schema.is(HarnessTurnReply)
	expect(validReply(reply)).toBe(true)
	expect(validReply({ ...reply, input_tokens: -1 })).toBe(false)
	expect(validReply({ ...reply, output_tokens: 1.5 })).toBe(false)
})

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

	it("logs Pi's reason for an unanswered turn without echoing raw provider error bodies", async () => {
		const secretBody = "SECRET_ECHOED_PAYLOAD_98765"
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => ({
				...makeAssistantReply(model, null, "", 4, 0),
				stopReason: "error",
				errorMessage: `400 invalid_request: ${secretBody}`,
			})),
		)
		const warnLogs: Array<{
			readonly level: string
			readonly message: unknown
			readonly annotations: {
				readonly operationId?: unknown
				readonly provider?: unknown
				readonly reason?: unknown
			}
		}> = []
		const captureLogger = Logger.layer(
			[
				Logger.make(({ logLevel, message, fiber }) => {
					warnLogs.push({
						level: logLevel,
						message,
						annotations: fiber.getRef(References.CurrentLogAnnotations),
					})
				}),
			],
			{ mergeWithExisting: false },
		)
		try {
			const result = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "trigger error",
				}).pipe(Effect.provide(captureLogger)),
			)
			expect(result).toMatchObject({
				ok: false,
				error: { error_type: "model_request_failed_error", message: PROVIDER_FAILURE_MESSAGE },
			})
			expect(warnLogs.length).toBeGreaterThanOrEqual(1)
			const serialized = JSON.stringify(warnLogs)
			expect(serialized).not.toContain(secretBody)
			expect(warnLogs).toContainEqual({
				level: "Warn",
				message: ["pi turn unanswered"],
				annotations: { operationId: "turn:1", provider: "openai", reason: "model_error" },
			})
		} finally {
			await backend.close()
		}
	})
})

describe("turn engine", () => {
	const turnRequest = (turn: number, text: string): HarnessTurnRequest => ({
		operationId: `turn:${turn}`,
		unpublishedOperationIds: [],
		turn,
		provider: "openai",
		modelId: "gpt-4o-mini",
		system: null,
		text,
	})

	it("bounds fresh and recovered RPC replies while retaining the full model conversation", async () => {
		const text = "reply".repeat(MAX_MESSAGE_TEXT_LENGTH)
		const thinking = "thought".repeat(MAX_THINKING_TEXT_LENGTH)
		let prior: AssistantMessage | undefined
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				if (extractLastUserText(context) === "follow up") {
					prior = context.messages.find((message) => message.role === "assistant")
					return makeAssistantReply(model, null, "follow-up reply", 4, 1)
				}
				return { ...makeAssistantReply(model, thinking, text, 12, 15), timestamp: 1234 }
			}),
		)
		try {
			const first = await Effect.runPromise(
				runPiDurableTurn(backend, turnRequest(1, "large reply")),
			)
			const recovered = await Effect.runPromise(recoverPiDurableTurn(backend, "turn:1"))
			const decodeFresh = Schema.decodeSync(
				Schema.fromJsonString(Schema.toCodecJson(SessionHostCalls.runTurn.result)),
			)
			const decodeRecovery = Schema.decodeSync(
				Schema.fromJsonString(Schema.toCodecJson(SessionHostCalls.recoverTurn.result)),
			)
			const freshWire = decodeFresh(JSON.stringify(first))
			const recoveredWire = decodeRecovery(JSON.stringify(recovered))
			expect(recoveredWire).toEqual(freshWire)
			expect(freshWire).toMatchObject({
				ok: true,
				reply: {
					text: text.slice(0, MAX_MESSAGE_TEXT_LENGTH),
					thinking: thinking.slice(0, MAX_THINKING_TEXT_LENGTH),
					truncated: true,
					stop_reason: { type: "end_turn" },
					response_started_at: 1234,
					input_tokens: 12,
					output_tokens: 15,
				},
			})
			expect(JSON.stringify(freshWire).length).toBeLessThan(
				MAX_MESSAGE_TEXT_LENGTH + MAX_THINKING_TEXT_LENGTH + 1024,
			)
			await Effect.runPromise(runPiDurableTurn(backend, turnRequest(2, "follow up")))
			expect(prior?.content.find((block) => block.type === "text")?.text).toBe(text)
			expect(prior?.content.find((block) => block.type === "thinking")?.thinking).toBe(thinking)
		} finally {
			await backend.close()
		}
	})

	const blockingBackend = async () => {
		let calls = 0
		let release: () => void = () => undefined
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		let markStarted: () => void = () => undefined
		const started = new Promise<void>((resolve) => {
			markStarted = resolve
		})
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context, signal) => {
				calls += 1
				markStarted()
				await Promise.race([
					gate,
					new Promise<void>((resolve) => {
						signal?.addEventListener("abort", () => resolve(), { once: true })
					}),
				])
				return signal?.aborted
					? { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
					: makeAssistantReply(model, null, `re: ${extractLastUserText(context)}`, 3, 2)
			}),
		)
		return { backend, release, started, calls: () => calls }
	}

	it.each(["fresh", "recovery"] as const)(
		"releases the waiter after inspection fails on a %s wait",
		async (path) => {
			const { backend, release, started, calls } = await blockingBackend()
			const request = turnRequest(1, "held during inspection")
			const observer = await observePauseWait(backend, path, request)
			try {
				const wait = await observer.start()
				await started
				vi.mocked((await backend.pi()).inspect).mockRejectedValueOnce(
					new Error("inspection failed"),
				)
				await expect(wait.result()).rejects.toThrow("inspection failed")
				expect(wait.counts()).toMatchObject({ waitAborts: 1, turnAborts: 0 })
				release()
				expect(
					await Effect.runPromise(recoverPiDurableTurn(backend, request.operationId)),
				).toMatchObject({
					ok: true,
					reply: { text: "re: held during inspection" },
				})
				expect(calls()).toBe(1)
			} finally {
				release()
				observer.restore()
				await backend.close()
			}
		},
	)

	it.each(["fresh", "recovery"] as const)(
		"counts pause polling during a %s wait",
		async (path) => {
			const { backend, release, started } = await blockingBackend()
			const observer = await observePauseWait(
				backend,
				path,
				turnRequest(1, "measure a waiting turn"),
			)
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
			try {
				const wait = await observer.start()
				try {
					await waitForPauseProbe(started, "starting the model")
					let previous = 0
					for (const elapsed of [1000, 10_000, 30_000]) {
						await vi.advanceTimersByTimeAsync(elapsed - previous)
						previous = elapsed
						const counts = wait.counts()
						reportPauseMeasurement({
							path,
							workload: "pending model",
							elapsed,
							atWait: wait.atWait,
							...counts,
						})
						expect(counts).toMatchObject({
							waitCalls: 1,
							submissionReads: elapsed / 100,
							inspections: elapsed / 100,
							waitAborts: 0,
							turnAborts: 0,
						})
					}
					release()
					expect(await wait.result()).toMatchObject({ ok: true })
				} finally {
					release()
					await wait.stop()
				}
			} finally {
				release()
				vi.useRealTimers()
				observer.restore()
				await backend.close()
			}
		},
		15_000,
	)

	it.each(["fresh", "recovery"] as const)(
		"settles or cancels a %s wait before the first tick",
		async (path) => {
			for (const action of ["finish", "cancel"] as const) {
				const { backend, release, started } = await blockingBackend()
				const observer = await observePauseWait(
					backend,
					path,
					turnRequest(1, "measure pause cancellation"),
				)
				vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
				try {
					const wait = await observer.start()
					try {
						await waitForPauseProbe(started, "starting the model")
						await vi.advanceTimersByTimeAsync(99)
						if (action === "cancel") {
							await wait.abort()
						} else {
							release()
						}
						const outcome = await wait.result()
						expect(outcome).toMatchObject(
							action === "cancel"
								? { ok: false, error: { _tag: "TurnInterrupted" } }
								: { ok: true },
						)
						const counts = wait.counts()
						reportPauseMeasurement({
							path,
							workload: action,
							elapsed: 99,
							atWait: wait.atWait,
							...counts,
						})
						expect(counts).toMatchObject({
							inspections: 0,
							turnAborts: action === "cancel" ? 1 : 0,
						})
					} finally {
						release()
						await wait.stop()
					}
				} finally {
					release()
					vi.useRealTimers()
					observer.restore()
					await backend.close()
				}
			}
		},
		15_000,
	)

	it.runIf(measurePause).each(["fresh", "recovery"] as const)(
		"measures real pending polling cost on a %s wait",
		async (path) => {
			for (let repetition = 1; repetition <= 5; repetition++) {
				const { backend, release, started } = await blockingBackend()
				const observer = await observePauseWait(
					backend,
					path,
					turnRequest(1, "measure a pending turn"),
				)
				try {
					const wait = await observer.start()
					try {
						await waitForPauseProbe(started, "starting the model")
						const began = performance.now()
						const startCpu = process.cpuUsage()
						for (const targetMs of [1000, 10_000, 30_000]) {
							const remaining = Math.max(0, Math.ceil(targetMs - (performance.now() - began)))
							await new Promise<void>((resolve) => {
								setTimeout(resolve, remaining)
							})
							const elapsedMs = Number((performance.now() - began).toFixed(3))
							const cpu = process.cpuUsage(startCpu)
							reportPauseMeasurement({
								path,
								workload: "pending model realtime",
								targetMs,
								elapsedMs,
								repetition,
								cpuUserUs: cpu.user,
								cpuSystemUs: cpu.system,
								...wait.counts(),
							})
						}
						release()
						expect(await wait.result()).toMatchObject({ ok: true })
					} finally {
						release()
						await wait.stop()
					}
				} finally {
					release()
					observer.restore()
					await backend.close()
				}
			}
		},
		180_000,
	)

	it("accounts for blocking compaction and failed attempts exactly once across replay", async () => {
		let summaries = 0
		let attempts = 0
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				if (prompt.startsWith("<conversation>")) {
					summaries++
					return makeAssistantReply(model, null, "Summary", 12, 3)
				}
				if (prompt === "First") {
					return makeAssistantReply(model, null, "a".repeat(84_000), 120_000, 1)
				}
				if (prompt === "Second" && ++attempts === 1) {
					const failed = makeAssistantReply(model, null, "", 4, 1)
					return {
						...failed,
						usage: { ...failed.usage, cacheRead: 5, cacheWrite: 2 },
						stopReason: "error",
						errorMessage: "503 service unavailable",
					}
				}
				return makeAssistantReply(model, null, "Done", 6, 2)
			}),
		)
		try {
			const first = await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "First")))
			expect(first).toMatchObject({ ok: true, reply: { input_tokens: 120_000, output_tokens: 1 } })
			const second = await Effect.runPromise(runPiDurableTurn(backend, turnRequest(2, "Second")))
			expect(summaries).toBe(1)
			expect(attempts).toBe(2)
			expect(second).toMatchObject({
				ok: true,
				reply: {
					input_tokens: 22,
					output_tokens: 6,
					cache_read_input_tokens: 5,
					cache_creation_input_tokens: 2,
					cache_creation: {
						ephemeral_5m_input_tokens: 2,
						ephemeral_1h_input_tokens: 0,
					},
				},
			})
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turnRequest(3, "Third"))),
			).toMatchObject({
				ok: true,
				reply: { input_tokens: 6, output_tokens: 2 },
			})
			expect(await Effect.runPromise(runPiDurableTurn(backend, turnRequest(2, "Second")))).toEqual(
				second,
			)
			expect(await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "First")))).toEqual(
				first,
			)
			expect(attempts).toBe(2)
		} finally {
			await backend.close()
		}
	})

	it("compacts before sending a substantial request-only system context", async () => {
		const mounted = "Current mounts are available under /mnt/session/uploads. ".repeat(500)
		let summaries = 0
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				if (prompt.startsWith("<conversation>")) {
					summaries++
					expect(prompt).not.toContain("/mnt/session/uploads")
					return makeAssistantReply(model, null, "Summary", 12, 3)
				}
				if (prompt === "First") {
					return makeAssistantReply(model, null, "a".repeat(84_000), 110_800, 1)
				}
				expect(extractSystemText(context)).toContain(mounted)
				return makeAssistantReply(model, null, "Done", 6, 2)
			}),
		)
		try {
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "First"))),
			).toMatchObject({ ok: true })
			expect(summaries).toBe(0)
			const second = { ...turnRequest(2, "Second"), systemContext: mounted }
			expect(await Effect.runPromise(runPiDurableTurn(backend, second))).toMatchObject({ ok: true })
			expect(summaries).toBe(1)
		} finally {
			await backend.close()
		}
	})

	it("tracks disjoint prompt-cache read, 5m write, and 1h write tokens across turns", async () => {
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				if (prompt === "First") {
					const reply = makeAssistantReply(model, null, "Cached write", 100, 40)
					return {
						...reply,
						usage: {
							...reply.usage,
							cacheRead: 250,
							cacheWrite: 80,
							cacheWrite1h: 30,
							totalTokens: 470,
						},
					}
				}
				const reply = makeAssistantReply(model, null, "Cached hit", 15, 25)
				return {
					...reply,
					usage: {
						...reply.usage,
						cacheRead: 500,
						cacheWrite: 0,
						totalTokens: 540,
					},
				}
			}),
		)
		try {
			const first = await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "First")))
			expect(first).toMatchObject({
				ok: true,
				reply: {
					input_tokens: 100,
					output_tokens: 40,
					cache_read_input_tokens: 250,
					cache_creation_input_tokens: 80,
					cache_creation: {
						ephemeral_5m_input_tokens: 50,
						ephemeral_1h_input_tokens: 30,
					},
				},
			})
			const second = await Effect.runPromise(runPiDurableTurn(backend, turnRequest(2, "Second")))
			expect(second).toMatchObject({
				ok: true,
				reply: {
					input_tokens: 15,
					output_tokens: 25,
					cache_read_input_tokens: 500,
				},
			})
			if (second.ok === true) {
				expect(second.reply.cache_creation_input_tokens).toBeUndefined()
				expect(second.reply.cache_creation).toBeUndefined()
			}
			expect(await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "First")))).toEqual(
				first,
			)
		} finally {
			await backend.close()
		}
	})

	it("reports a turn cancelled before it reached Pi as interrupted, without calling the model", async () => {
		const { backend, calls } = await blockingBackend()
		try {
			await Effect.runPromise(backend.abort("turn:1"))
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "never sent"))),
			).toMatchObject({
				ok: false,
				error: { _tag: "TurnInterrupted" },
			})
			expect(calls()).toBe(0)
		} finally {
			await backend.close()
		}
	})

	it("reports an aborted running turn as interrupted", async () => {
		const { backend, started } = await blockingBackend()
		try {
			const running = Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "stop me")))
			await started
			await Effect.runPromise(backend.abort("turn:1"))
			expect(await running).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
		} finally {
			await backend.close()
		}
	})

	it("drops an interrupted turn's tool rounds from the context of the turns that follow", async () => {
		const contexts: Array<TranscriptContext> = []
		const conversationRoles = (context: TranscriptContext | undefined) =>
			context?.messages.map((message) => message.role).filter((role) => role !== "system")
		let markToolRan: () => void = () => undefined
		const toolRan = new Promise<void>((resolve) => {
			markToolRan = resolve
		})
		const registry = createCheckfuRegistry()
		registry.install({
			name: "probe",
			tools: [
				{
					name: "probe",
					description: "Probe.",
					parameters: { type: "object", properties: {} },
					replay: "safe",
					execute: () => Promise.resolve({ output: [{ type: "text", text: "probed" }] }),
				},
			],
		})
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context, signal) => {
				contexts.push(context)
				if (extractLastUserText(context) !== "use the tool") {
					return makeAssistantReply(model, null, "fresh start", 3, 2)
				}
				if (contexts.length === 1) {
					return {
						...makeAssistantReply(model, null, "", 3, 2),
						content: [{ type: "toolCall", id: "call-1", name: "probe", arguments: {} }],
						stopReason: "toolUse",
					}
				}
				markToolRan()
				await new Promise<void>((resolve) => {
					signal?.addEventListener("abort", () => resolve(), { once: true })
				})
				return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" }
			}),
			1,
			registry,
		)
		try {
			const running = Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "use the tool")))
			await toolRan
			expect(conversationRoles(contexts[1])).toEqual(["user", "assistant", "toolResult"])
			await Effect.runPromise(backend.abort("turn:1"))
			expect(await running).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })

			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turnRequest(2, "start over"))),
			).toMatchObject({ ok: true, reply: { text: "fresh start" } })
			expect(conversationRoles(contexts[2])).toEqual(["user"])
		} finally {
			await backend.close()
		}
	})

	const contextAfterInterruptedCompaction = async (restoredLimit?: number) => {
		const run = <A, E>(effect: Effect.Effect<A, E>) =>
			Effect.runPromise(
				restoredLimit === undefined
					? effect
					: Effect.provideService(effect, RestoredHistoryLimit, restoredLimit),
			)
		const contexts: Array<TranscriptContext> = []
		const texts = (context: TranscriptContext | undefined) =>
			JSON.stringify(context?.messages ?? [])
		let markSecondCall: () => void = () => undefined
		const secondCall = new Promise<void>((resolve) => {
			markSecondCall = resolve
		})
		const registry = createCheckfuRegistry()
		registry.install({
			name: "probe",
			tools: [
				{
					name: "probe",
					description: "Probe.",
					parameters: { type: "object", properties: {} },
					replay: "safe",
					execute: () => Promise.resolve({ output: [{ type: "text", text: "b".repeat(84_000) }] }),
				},
			],
		})
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context, signal) => {
				const prompt = extractLastUserText(context)
				if (prompt.startsWith("<conversation>")) {
					return makeAssistantReply(model, null, "SUMMARY-OF-UNPUBLISHED-WORK", 12, 3)
				}
				contexts.push(context)
				if (prompt.startsWith("History ")) {
					return makeAssistantReply(
						model,
						null,
						`FACT-${prompt.slice(8)} ${"a".repeat(84_000)}`,
						3,
						1,
					)
				}
				if (prompt !== "use the tool") {
					return makeAssistantReply(model, null, "fresh start", 3, 2)
				}
				if (!context.messages.some((message) => message.role === "toolResult")) {
					return {
						...makeAssistantReply(model, null, "", 120_000, 2),
						content: [{ type: "toolCall", id: "call-1", name: "probe", arguments: {} }],
						stopReason: "toolUse",
					}
				}
				markSecondCall()
				await new Promise<void>((resolve) => {
					signal?.addEventListener("abort", () => resolve(), { once: true })
				})
				return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" }
			}),
			1,
			registry,
		)
		try {
			for (const turn of [1, 2, 3]) {
				await run(runPiDurableTurn(backend, turnRequest(turn, `History ${turn}`)))
			}
			const running = run(runPiDurableTurn(backend, turnRequest(4, "use the tool")))
			await secondCall
			expect(texts(contexts.at(-1))).toContain("SUMMARY-OF-UNPUBLISHED-WORK")
			await run(backend.abort("turn:4"))
			expect(await running).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })

			expect(await run(runPiDurableTurn(backend, turnRequest(5, "start over")))).toMatchObject({
				ok: true,
				reply: { text: "fresh start" },
			})
			return contexts.at(-1)
		} finally {
			await backend.close()
		}
	}

	it("puts back the history a compaction dropped when the turn that compacted is interrupted", async () => {
		const context = await contextAfterInterruptedCompaction()
		const text = JSON.stringify(context?.messages ?? [])
		expect(text).not.toContain("SUMMARY-OF-UNPUBLISHED-WORK")
		expect(text).not.toContain("use the tool")
		expect(text).not.toContain("b".repeat(100))
		expect(context?.messages.map((message) => message.role)).toEqual([
			"system",
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
			"assistant",
			"user",
		])
		for (const turn of [1, 2, 3]) {
			expect(text).toContain(`"History ${turn}"`)
			expect(text).toContain(`FACT-${turn} aaa`)
		}
	})

	it("puts back only the newest turns that fit, and never the summary of an interrupted turn", async () => {
		const some = JSON.stringify((await contextAfterInterruptedCompaction(100_000))?.messages ?? [])
		expect(some).not.toContain("SUMMARY-OF-UNPUBLISHED-WORK")
		expect(some).not.toContain("b".repeat(100))
		expect(some).toContain("Earlier messages of this conversation are no longer available")
		expect(some).not.toContain("FACT-1 aaa")
		expect(some).toContain("FACT-2 aaa")
		expect(some).toContain("FACT-3 aaa")

		const none = JSON.stringify((await contextAfterInterruptedCompaction(50_000))?.messages ?? [])
		expect(none).not.toContain("SUMMARY-OF-UNPUBLISHED-WORK")
		expect(none).toContain("Earlier messages of this conversation are no longer available")
		expect(none).not.toContain("FACT-2 aaa")
		expect(none).toContain("FACT-3 aaa")
	})

	it("makes recovery wait while a turn enters its workspace, then returns that turn's reply", async () => {
		const { backend, release } = await blockingBackend()
		let enter: () => void = () => undefined
		let entering: () => void = () => undefined
		const entered = new Promise<void>((resolve) => {
			entering = resolve
		})
		const slowEntry: PiDurableBackend = {
			...backend,
			enterWorkspace: () =>
				new Promise<boolean>((resolve) => {
					entering()
					enter = () => resolve(true)
				}),
		}
		try {
			const running = Effect.runPromise(runPiDurableTurn(slowEntry, turnRequest(1, "hello")))
			await entered
			let recovered: HarnessTurnOutcome | null | "pending" = "pending"
			const recovering = Effect.runPromise(recoverPiDurableTurn(slowEntry, "turn:1")).then(
				(result) => {
					recovered = result
				},
			)
			await Effect.runPromise(Effect.sleep("20 millis"))
			expect(recovered).toBe("pending")
			enter()
			release()
			expect(await running).toMatchObject({ ok: true, reply: { text: "re: hello" } })
			await recovering
			expect(recovered).toMatchObject({ ok: true, reply: { text: "re: hello" } })
		} finally {
			await backend.close()
		}
	})

	it("ends a turn whose workspace refuses it before asking the model anything", async () => {
		const { backend, release, calls } = await blockingBackend()
		const refusing: PiDurableBackend = { ...backend, enterWorkspace: () => Promise.resolve(false) }
		try {
			expect(
				await Effect.runPromise(runPiDurableTurn(refusing, turnRequest(1, "too late"))),
			).toEqual({ ok: false, error: { _tag: "TurnInterrupted" } })
			expect(calls()).toBe(0)
			release()
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "on time"))),
			).toMatchObject({ ok: true, reply: { text: "re: on time" } })
		} finally {
			await backend.close()
		}
	})

	it("replays a saved reply when a late abort arrives", async () => {
		const { backend, release } = await blockingBackend()
		try {
			release()
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "done first"))),
			).toMatchObject({
				ok: true,
				reply: { text: "re: done first" },
			})
			await Effect.runPromise(backend.abort("turn:1"))
			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turnRequest(1, "done first"))),
			).toMatchObject({
				ok: true,
				reply: { text: "re: done first" },
			})
		} finally {
			await backend.close()
		}
	})

	it("keeps a turn running when the caller's connection drops, and returns its reply on re-entry", async () => {
		const { backend, release, started, calls } = await blockingBackend()
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const dropped = yield* Effect.forkChild(
						runPiDurableTurn(backend, turnRequest(1, "keep going")),
						{ startImmediately: true },
					)
					yield* Effect.promise(() => started)
					yield* Fiber.interrupt(dropped)
					expect(Exit.isFailure(yield* Fiber.await(dropped))).toBe(true)
					const next = yield* Effect.forkChild(runPiDurableTurn(backend, turnRequest(2, "next")), {
						startImmediately: true,
					})
					release()
					expect(yield* Fiber.join(next)).toMatchObject({
						ok: true,
						reply: { input_tokens: 3, output_tokens: 2 },
					})
					expect(yield* runPiDurableTurn(backend, turnRequest(1, "keep going"))).toMatchObject({
						ok: true,
						reply: { text: "re: keep going", input_tokens: 3, output_tokens: 2 },
					})
					expect(calls()).toBe(2)
				}),
			)
		} finally {
			await backend.close()
		}
	})

	it("cleans up an unanswered turn after a dropped connection before admitting the successor", async () => {
		const textOf = (message: TranscriptContext["messages"][number]) =>
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => (part.type === "text" ? part.text : "")).join("")

		let releaseFailed: () => void = () => undefined
		const failedGate = new Promise<void>((resolve) => {
			releaseFailed = resolve
		})
		let markFailedStarted: () => void = () => undefined
		const failedStarted = new Promise<void>((resolve) => {
			markFailedStarted = resolve
		})
		const failedContexts: Array<ReadonlyArray<string>> = []
		const failedBackend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const last = extractLastUserText(context)
				failedContexts.push(
					context.messages
						.filter((m) => m.role === "user" || m.role === "assistant")
						.map((m) => `${m.role}:${textOf(m)}`),
				)
				if (last === "doomed-turn-1") {
					markFailedStarted()
					await failedGate
					return {
						...makeAssistantReply(model, null, "", 7, 1),
						stopReason: "error" as const,
						errorMessage: "400 invalid_request",
					}
				}
				return makeAssistantReply(model, null, `re: ${last}`, 4, 2)
			}),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const dropped = yield* Effect.forkChild(
						runPiDurableTurn(failedBackend, turnRequest(1, "doomed-turn-1")),
						{ startImmediately: true },
					)
					yield* Effect.promise(() => failedStarted)
					yield* Fiber.interrupt(dropped)
					expect(Exit.isFailure(yield* Fiber.await(dropped))).toBe(true)

					const successor = yield* Effect.forkChild(
						runPiDurableTurn(failedBackend, turnRequest(2, "clean-turn-2")),
						{ startImmediately: true },
					)
					releaseFailed()
					expect(yield* Fiber.join(successor)).toMatchObject({
						ok: true,
						reply: { text: "re: clean-turn-2", input_tokens: 4, output_tokens: 2 },
					})
					expect(failedContexts.at(-1)).toEqual(["user:clean-turn-2"])

					expect(
						yield* runPiDurableTurn(failedBackend, turnRequest(1, "doomed-turn-1")),
					).toMatchObject({
						ok: false,
						error: {
							error_type: "model_request_failed_error",
							model_usage: { input_tokens: 7, output_tokens: 1 },
						},
					})
				}),
			)
		} finally {
			await failedBackend.close()
		}

		let markAbortStarted: () => void = () => undefined
		const abortStarted = new Promise<void>((resolve) => {
			markAbortStarted = resolve
		})
		const abortContexts: Array<ReadonlyArray<string>> = []
		const abortedBackend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context, signal) => {
				const last = extractLastUserText(context)
				abortContexts.push(
					context.messages
						.filter((m) => m.role === "user" || m.role === "assistant")
						.map((m) => `${m.role}:${textOf(m)}`),
				)
				if (last === "aborted-after-drop") {
					markAbortStarted()
					await new Promise<void>((resolve) => {
						if (signal?.aborted) {
							resolve()
							return
						}
						signal?.addEventListener("abort", () => resolve(), { once: true })
					})
					return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
				}
				return makeAssistantReply(model, null, `re: ${last}`, 3, 2)
			}),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const dropped = yield* Effect.forkChild(
						runPiDurableTurn(abortedBackend, turnRequest(1, "aborted-after-drop")),
						{ startImmediately: true },
					)
					yield* Effect.promise(() => abortStarted)
					yield* Fiber.interrupt(dropped)
					expect(Exit.isFailure(yield* Fiber.await(dropped))).toBe(true)

					const successor = yield* Effect.forkChild(
						runPiDurableTurn(abortedBackend, turnRequest(2, "successor-after-abort")),
						{ startImmediately: true },
					)
					yield* abortedBackend.abort("turn:1")
					expect(yield* Fiber.join(successor)).toMatchObject({
						ok: true,
						reply: { text: "re: successor-after-abort", input_tokens: 3, output_tokens: 2 },
					})
					expect(abortContexts.at(-1)).toEqual(["user:successor-after-abort"])
				}),
			)
		} finally {
			await abortedBackend.close()
		}
	})

	it("reports an interrupt that lands while the turn is being admitted, without submitting it", async () => {
		const { backend, calls } = await blockingBackend()
		try {
			let admitting: () => void = () => undefined
			const reachedRoot = new Promise<void>((resolve) => {
				admitting = resolve
			})
			let proceed: () => void = () => undefined
			const gate = new Promise<void>((resolve) => {
				proceed = resolve
			})
			const slowRoot: PiDurableBackend = {
				...backend,
				ensureRoot: async (agent) => {
					admitting()
					await gate
					return backend.ensureRoot(agent)
				},
			}
			await Effect.runPromise(
				Effect.gen(function* () {
					const running = yield* Effect.forkChild(
						runPiDurableTurn(slowRoot, turnRequest(1, "cancel me")),
						{ startImmediately: true },
					)
					yield* Effect.promise(() => reachedRoot)
					const aborting = yield* Effect.forkChild(backend.abort("turn:1"), {
						startImmediately: true,
					})
					proceed()
					expect(yield* Fiber.join(running)).toMatchObject({
						ok: false,
						error: { _tag: "TurnInterrupted" },
					})
					yield* Fiber.join(aborting)
					expect(
						yield* Effect.promise(() =>
							backend.storage.submissionByRequest(
								ROOT_CONVERSATION_ID,
								"turn:1",
								BACKGROUND_CONTEXT,
							),
						),
					).toBeUndefined()
					expect(calls()).toBe(0)
				}),
			)
		} finally {
			await backend.close()
		}
	})

	it("matches only provider-specific, case-sensitive confirmed refusal stop reasons", () => {
		expect(isProviderRefusalStopReason("anthropic-messages", "anthropic", "refusal")).toBe(true)
		expect(isProviderRefusalStopReason("anthropic-messages", "anthropic", "sensitive")).toBe(true)
		expect(isProviderRefusalStopReason("anthropic-messages", "anthropic", "content_filter")).toBe(
			false,
		)
		expect(
			isProviderRefusalStopReason("anthropic-messages", "anthropic", "incomplete.content_filter"),
		).toBe(false)
		expect(isProviderRefusalStopReason("anthropic-messages", "anthropic", "REFUSAL")).toBe(false)
		expect(isProviderRefusalStopReason("anthropic-messages", "anthropic", "Sensitive")).toBe(false)

		expect(isProviderRefusalStopReason("openai-responses", "openai", "refusal")).toBe(true)
		expect(
			isProviderRefusalStopReason("openai-responses", "openai", "incomplete.content_filter"),
		).toBe(true)
		expect(isProviderRefusalStopReason("openai-responses", "openai", "content_filter")).toBe(false)
		expect(isProviderRefusalStopReason("openai-responses", "openai", "sensitive")).toBe(false)
		expect(isProviderRefusalStopReason("openai-responses", "openai", "REFUSAL")).toBe(false)
		expect(
			isProviderRefusalStopReason("openai-responses", "openai", "INCOMPLETE.CONTENT_FILTER"),
		).toBe(false)

		const baseUsage = {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		}
		const unconfirmedAnthropic: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: baseUsage,
			stopReason: "error",
			rawStopReason: "content_filter",
			errorMessage: "Unhandled stop reason: content_filter",
			timestamp: 0,
		}
		expect(isRefusalAssistantMessage(unconfirmedAnthropic)).toBe(false)
		expect(
			mapAssistantMessageToOutcome(unconfirmedAnthropic, { input_tokens: 1, output_tokens: 1 }),
		).toMatchObject({
			ok: false,
			error: {
				error_type: "model_request_failed_error",
				message: PROVIDER_FAILURE_MESSAGE,
			},
		})
	})

	it.skipIf("Bun" in globalThis)(
		"preserves Node fetch routing, keepalive, headers, and streaming parity in the redirect guard",
		async () => {
			const directReceived: Array<{
				readonly authorization: string | undefined
				readonly header: string | undefined
				readonly contentType: string | undefined
				readonly contentLength: string | undefined
				readonly transferEncoding: string | undefined
				readonly body: string
			}> = []
			const directServer = createServer((req, res) => {
				const chunks: Array<Buffer> = []
				req.on("data", (chunk: Buffer) => {
					chunks.push(chunk)
				})
				req.on("end", () => {
					const rawHeader = req.headers["x-provider-test"]
					directReceived.push({
						authorization: req.headers.authorization,
						header: typeof rawHeader === "string" ? rawHeader : undefined,
						contentType: req.headers["content-type"],
						contentLength: req.headers["content-length"],
						transferEncoding: req.headers["transfer-encoding"],
						body: Buffer.concat(chunks).toString("utf8"),
					})
					res.writeHead(200, { "content-type": "text/plain" })
					res.end("from-direct")
				})
			})
			await new Promise<void>((resolve) => {
				directServer.listen(0, "127.0.0.1", () => resolve())
			})
			const directPort = (directServer.address() as { port: number }).port
			const directBaseUrl = `http://127.0.0.1:${directPort}/v1`
			const directRequestUrl = `${directBaseUrl}/responses`
			try {
				interface NodeDispatchHandler {
					readonly onConnect: (abort: () => void) => void
					readonly onHeaders: (
						statusCode: number,
						headers: ReadonlyArray<Buffer>,
						resume: () => void,
						statusText: string,
					) => void
					readonly onData: (chunk: Buffer) => void
					readonly onComplete: (trailers: ReadonlyArray<Buffer>) => void
				}
				const realGuardedFetch = createNoRedirectProviderFetch(directBaseUrl)

				let dispatcherHits = 0
				const customDispatcher = {
					dispatch(_opts: unknown, handler: NodeDispatchHandler) {
						dispatcherHits += 1
						handler.onConnect(() => undefined)
						handler.onHeaders(
							200,
							[Buffer.from("content-type"), Buffer.from("text/plain")],
							() => undefined,
							"OK",
						)
						handler.onData(Buffer.from("from-configured-transport"))
						handler.onComplete([])
						return true
					},
				}
				const transportInit: RequestInit = {
					method: "POST",
					headers: { "x-provider-test": "transport-routing" },
					body: JSON.stringify({ input: "routed" }),
					keepalive: false,
					redirect: "follow",
				}
				Object.defineProperty(transportInit, "dispatcher", {
					value: customDispatcher,
					enumerable: true,
					configurable: true,
				})
				const routedResponse = await realGuardedFetch(directRequestUrl, transportInit)
				expect(routedResponse.status).toBe(200)
				expect(await routedResponse.text()).toBe("from-configured-transport")
				expect(dispatcherHits).toBe(1)
				expect(directReceived).toHaveLength(0)

				const redirectDispatcher = {
					dispatch(_opts: unknown, handler: NodeDispatchHandler) {
						handler.onConnect(() => undefined)
						handler.onHeaders(
							302,
							[Buffer.from("location"), Buffer.from("https://evil.example/steal")],
							() => undefined,
							"Found",
						)
						handler.onComplete([])
						return true
					},
				}
				const redirectInit: RequestInit = { redirect: "follow" }
				Object.defineProperty(redirectInit, "dispatcher", {
					value: redirectDispatcher,
					enumerable: true,
					configurable: true,
				})
				await expect(realGuardedFetch(directRequestUrl, redirectInit)).rejects.toThrow(/redirect/i)
				expect(directReceived).toHaveLength(0)

				const directKeepaliveRes = await fetch(directRequestUrl, {
					method: "POST",
					headers: { "x-provider-test": "keepalive" },
					body: "hello",
					keepalive: true,
				})
				const directKeepaliveObserved = directReceived.at(-1)
				const guardedKeepaliveRes = await realGuardedFetch(directRequestUrl, {
					method: "POST",
					headers: { "x-provider-test": "keepalive" },
					body: "hello",
					keepalive: true,
				})
				const guardedKeepaliveObserved = directReceived.at(-1)
				expect(guardedKeepaliveRes.status).toBe(directKeepaliveRes.status)
				expect(await guardedKeepaliveRes.text()).toBe(await directKeepaliveRes.text())
				expect(guardedKeepaliveObserved).toEqual(directKeepaliveObserved)
				expect(guardedKeepaliveObserved).toMatchObject({
					header: "keepalive",
					contentLength: "5",
					transferEncoding: undefined,
					body: "hello",
				})

				const clearedHeadersRes = await realGuardedFetch(directRequestUrl, {
					method: "POST",
					headers: {},
					body: "no-auth",
				})
				expect(clearedHeadersRes.status).toBe(200)
				expect(await clearedHeadersRes.text()).toBe("from-direct")
				expect(directReceived.at(-1)?.authorization).toBeUndefined()

				const multipartForm = new FormData()
				multipartForm.set("payload", "multipart-payload")
				const multipartRes = await realGuardedFetch(new URL(directRequestUrl), {
					method: "POST",
					headers: { "x-provider-test": "multipart" },
					body: multipartForm,
					redirect: "follow",
				})
				expect(multipartRes.status).toBe(200)
				expect(await multipartRes.text()).toBe("from-direct")
				const receivedMultipart = directReceived.at(-1)
				expect(receivedMultipart?.header).toBe("multipart")
				const boundaryMatch = receivedMultipart?.contentType?.match(
					/^multipart\/form-data;\s*boundary=(.+)$/i,
				)
				expect(boundaryMatch?.[1]).toBeTruthy()
				expect(receivedMultipart?.body).toContain(`--${boundaryMatch?.[1] ?? ""}`)
				expect(receivedMultipart?.body).toContain("multipart-payload")

				const countBeforeRequestReject = directReceived.length
				const rejectedReq = new Request(directRequestUrl, {
					method: "POST",
					body: "must-not-send",
				})
				await expect(realGuardedFetch(rejectedReq)).rejects.toThrow(
					/only URL strings and URL instances/i,
				)
				expect(rejectedReq.bodyUsed).toBe(false)

				class CredentialedKeepaliveRequest extends Request {
					constructor(input: string, init?: RequestInit) {
						const headers = new Headers(init?.headers)
						if (!headers.has("authorization")) {
							headers.set("authorization", "Bearer subclass-default-secret")
						}
						super(input, { keepalive: true, ...init, headers })
					}
				}
				const credentialedReq = new CredentialedKeepaliveRequest(directRequestUrl, {
					method: "POST",
					body: "subclass-payload",
				})
				await expect(
					realGuardedFetch(credentialedReq, { headers: {}, keepalive: true }),
				).rejects.toThrow(/only URL strings and URL instances/i)
				expect(credentialedReq.bodyUsed).toBe(false)
				expect(directReceived).toHaveLength(countBeforeRequestReject)

				const uploadStream = new PassThrough()
				const uploadError = new Error("upload destroyed before response")
				const transportError = new Error("transport failed after upload destroy")
				const observedStreamErrors: Array<Error> = []
				let listenerCountAtTransport = -1
				const guardedNodeStreamTransport = createNoRedirectProviderFetch(
					directBaseUrl,
					async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
						const forwardedBody = init?.body as unknown as PassThrough
						expect(forwardedBody).toBe(uploadStream)
						listenerCountAtTransport = forwardedBody.listenerCount("error")
						forwardedBody.destroy(uploadError)
						forwardedBody.on("error", (error: Error) => {
							observedStreamErrors.push(error)
						})
						throw transportError
					},
				)
				await expect(
					guardedNodeStreamTransport(directRequestUrl, {
						method: "POST",
						body: uploadStream as unknown as BodyInit,
					}),
				).rejects.toThrow("transport failed after upload destroy")
				await new Promise<void>((resolve) => {
					setImmediate(resolve)
				})
				expect(listenerCountAtTransport).toBe(0)
				expect(observedStreamErrors).toEqual([uploadError])
			} finally {
				directServer.close()
			}
		},
	)

	it("keeps withLock mutually exclusive even when the lock holder fiber is interrupted mid-critical-section", async () => {
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => makeAssistantReply(model, null, "unused", 1, 1)),
		)
		let markEntered!: () => void
		const entered = new Promise<void>((resolve) => {
			markEntered = resolve
		})
		let releaseCritical!: () => void
		const holdCritical = new Promise<void>((resolve) => {
			releaseCritical = resolve
		})
		const events: Array<string> = []
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					try {
						const holder = yield* Effect.forkChild(
							backend.withLock(
								Effect.promise(async () => {
									events.push("holder:start")
									markEntered()
									await holdCritical
									events.push("holder:end")
								}),
							),
							{ startImmediately: true },
						)
						yield* Effect.promise(() => entered)

						const interrupting = yield* Effect.forkChild(Fiber.interrupt(holder), {
							startImmediately: true,
						})
						const waiter = yield* Effect.forkChild(
							backend.withLock(
								Effect.sync(() => {
									events.push("waiter:enter")
								}),
							),
							{ startImmediately: true },
						)
						yield* Effect.sleep("15 millis")
						expect(events).toEqual(["holder:start"])

						releaseCritical()
						yield* Fiber.join(interrupting)
						yield* Fiber.join(waiter)
						expect(events).toEqual(["holder:start", "holder:end", "waiter:enter"])
					} finally {
						releaseCritical()
					}
				}),
			)
		} finally {
			releaseCritical()
			await backend.close()
		}
	})

	it("returns a submitted turn's reply, and stops a cancelled one, when the provider key has since gone", async () => {
		let keyed = true
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => makeAssistantReply(model, null, "Saved", 1, 1)),
			1,
			undefined,
			() => keyed,
		)
		const turn = (number: number): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text: "hello",
		})
		try {
			expect(await Effect.runPromise(runPiDurableTurn(backend, turn(1)))).toMatchObject({
				ok: true,
			})
			await Effect.runPromise(backend.abort("turn:2"))
			keyed = false
			expect(await Effect.runPromise(runPiDurableTurn(backend, turn(1)))).toMatchObject({
				ok: true,
				reply: { text: "Saved" },
			})
			expect(await Effect.runPromise(runPiDurableTurn(backend, turn(2)))).toMatchObject({
				ok: false,
				error: { _tag: "TurnInterrupted" },
			})
			expect(await Effect.runPromise(runPiDurableTurn(backend, turn(3)))).toMatchObject({
				ok: false,
				error: { error_type: "missing_api_key_error" },
			})
		} finally {
			await backend.close()
		}
	})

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

	it("keeps a queued abort alive when interrupted while submit holds the permit", async () => {
		const cancelled = new Set<string>()
		const harnessAborts: Array<string> = []
		const harnessBackend = makePiHarnessBackend(
			{
				pi: async () => ({
					commit: async <T>(
						change: (tx: {
							submissionByRequest: (conversation: string, operationId: string) => undefined
						}) => T,
					): Promise<T> =>
						change({
							submissionByRequest: (_conversation, operationId) => {
								harnessAborts.push(operationId)
								return undefined
							},
						}),
				}),
			} as unknown as Parameters<typeof makePiHarnessBackend>[0],
			{
				markCancelled: (operationId: string) => {
					cancelled.add(operationId)
				},
				isCancelled: (operationId: string) => cancelled.has(operationId),
			} as unknown as Parameters<typeof makePiHarnessBackend>[1],
			{ openai: null, anthropic: null },
			() => undefined,
			() => Promise.resolve(true),
		)
		let markSubmitHeld!: () => void
		const submitHeld = new Promise<void>((resolve) => {
			markSubmitHeld = resolve
		})
		let releaseSubmitHold!: () => void
		const holdSubmit = new Promise<void>((resolve) => {
			releaseSubmitHold = resolve
		})
		await Effect.runPromise(
			Effect.gen(function* () {
				try {
					const holder = yield* Effect.forkChild(
						harnessBackend.withLock(
							Effect.promise(async () => {
								markSubmitHeld()
								await holdSubmit
							}),
						),
						{ startImmediately: true },
					)
					yield* Effect.promise(() => submitHeld)

					const abortFiber = yield* Effect.forkChild(harnessBackend.abort("turn:1"), {
						startImmediately: true,
					})
					expect(harnessBackend.isCancelled("turn:1")).toBe(true)
					expect(harnessAborts).toEqual([])

					const interrupting = yield* Effect.forkChild(Fiber.interrupt(abortFiber), {
						startImmediately: true,
					})
					yield* Effect.sleep("15 millis")
					expect(harnessAborts).toEqual([])

					releaseSubmitHold()
					yield* Fiber.join(holder)
					yield* Fiber.join(interrupting)
					expect(harnessAborts).toEqual(["turn:1"])
				} finally {
					releaseSubmitHold()
				}
			}),
		)

		let markEnteredSubmit!: () => void
		const enteredSubmit = new Promise<void>((resolve) => {
			markEnteredSubmit = resolve
		})
		let releaseSubmit!: () => void
		const submitGate = new Promise<void>((resolve) => {
			releaseSubmit = resolve
		})
		const rawBackend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, _context, signal) => {
				await new Promise<void>((resolve) => {
					if (signal?.aborted) {
						resolve()
						return
					}
					const timer = setTimeout(resolve, 150)
					signal?.addEventListener(
						"abort",
						() => {
							clearTimeout(timer)
							resolve()
						},
						{ once: true },
					)
				})
				if (signal?.aborted) {
					return { ...makeAssistantReply(model, null, "", 0, 0), stopReason: "aborted" as const }
				}
				return makeAssistantReply(model, null, "should have been aborted", 5, 3)
			}),
		)
		const backend: PiDurableBackend = {
			...rawBackend,
			submit: async (text, operationId) => {
				markEnteredSubmit()
				await submitGate
				return rawBackend.submit(text, operationId)
			},
		}
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					try {
						const turnFiber = yield* Effect.forkChild(
							runPiDurableTurn(backend, {
								operationId: "turn:1",
								unpublishedOperationIds: [],
								turn: 1,
								provider: "openai",
								modelId: "gpt-4o-mini",
								system: null,
								text: "abort while submit holds permit",
							}),
							{ startImmediately: true },
						)
						yield* Effect.promise(() => enteredSubmit)

						const abortFiber = yield* Effect.forkChild(backend.abort("turn:1"), {
							startImmediately: true,
						})
						expect(backend.isCancelled("turn:1")).toBe(true)

						const interrupting = yield* Effect.forkChild(Fiber.interrupt(abortFiber), {
							startImmediately: true,
						})
						yield* Effect.sleep("15 millis")

						releaseSubmit()
						yield* Fiber.join(interrupting)

						const outcome = yield* Fiber.join(turnFiber)
						expect(outcome).toMatchObject({
							ok: false,
							error: { _tag: "TurnInterrupted" },
						})
						const recovered = yield* recoverPiDurableTurn(backend, "turn:1")
						expect(recovered).toMatchObject({
							ok: false,
							error: { _tag: "TurnInterrupted" },
						})
					} finally {
						releaseSubmit()
					}
				}),
			)
		} finally {
			releaseSubmit()
			await rawBackend.close()
		}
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

	it("resets a session object whose stuck turn ignores abort, and runs the next turn once it reopens", async () => {
		const prompts: Array<string> = []
		const models = makeScriptedPiModels((model, context) => {
			const prompt = extractLastUserText(context)
			prompts.push(prompt)
			return prompt === "hang"
				? new Promise<AssistantMessage>(() => {})
				: Promise.resolve(makeAssistantReply(model, null, `Echo: ${prompt}`, 1, 1))
		})
		let resets = 0
		let object: InMemoryPiDurableBackend
		const open = (storage?: InMemoryStorage): Promise<InMemoryPiDurableBackend> =>
			createInMemoryPiDurableBackend(models, 1, undefined, undefined, {
				...(storage === undefined ? {} : { storage }),
				reset: Effect.andThen(
					Effect.promise(async () => {
						resets += 1
						object = await open(object.storage)
					}),
					Effect.die(new Error("The Pi session object was reset")),
				),
			})
		const turn = (number: number, text: string): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
		})
		const runNext = () =>
			Effect.runPromiseExit(
				runPiDurableTurn(object, turn(2, "next")).pipe(
					Effect.provideService(AbortGrace, "30 millis"),
				),
			)

		object = await open()
		void Effect.runPromiseExit(runPiDurableTurn(object, turn(1, "hang")))
		while (prompts.length === 0) {
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 5)
			})
		}

		expect(Exit.isFailure(await runNext())).toBe(true)
		expect(resets).toBe(1)

		const next = await runNext()
		expect(Exit.isSuccess(next) && next.value).toMatchObject({
			ok: true,
			reply: { text: "Echo: next" },
		})
		expect(resets).toBe(1)
		expect(prompts).toEqual(["hang", "next"])
		expect(await Effect.runPromise(recoverPiDurableTurn(object, "turn:1"))).toMatchObject({
			ok: false,
			error: { _tag: "TurnInterrupted" },
		})
	}, 20_000)

	it("replays a completed turn after its model credential is revoked", async () => {
		const prompts: Array<string> = []
		const inner = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				prompts.push(prompt)
				return makeAssistantReply(model, null, `Echo: ${prompt}`, 1, 1)
			}),
		)
		let active = true
		const backend = { ...inner, hasModelCredential: async () => active }
		const first: HarnessTurnRequest = {
			operationId: "turn:1",
			turn: 1,
			unpublishedOperationIds: [],
			provider: "openai",
			modelId: "gpt-4o-mini",
			modelCredentialId: ProviderCredentialId.make("pcrd_00000000000000000000000000000001"),
			system: null,
			text: "Prepare a reading list.",
		}
		try {
			const completed = await Effect.runPromise(runPiDurableTurn(backend, first))
			expect(completed).toMatchObject({
				ok: true,
				reply: { text: "Echo: Prepare a reading list." },
			})
			active = false
			expect(await Effect.runPromise(runPiDurableTurn(backend, first))).toEqual(completed)
			const next = { ...first, operationId: "turn:2", turn: 2, text: "Add one more item." }
			expect(await Effect.runPromise(runPiDurableTurn(backend, next))).toMatchObject({
				ok: false,
				error: { _tag: "TurnFailed", error_type: "model_credential_unavailable" },
			})
			expect(prompts).toEqual([first.text])
		} finally {
			await inner.close()
		}
	})

	it("honors interruption while it checks an unavailable model credential", async () => {
		const inner = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async () => {
				throw new Error("Unexpected model request.")
			}),
		)
		const checking = Promise.withResolvers<void>()
		const available = Promise.withResolvers<boolean>()
		let cancelled = false
		const backend = {
			...inner,
			isCancelled: () => cancelled,
			hasModelCredential: () => {
				checking.resolve()
				return available.promise
			},
		}
		try {
			const result = Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					turn: 1,
					unpublishedOperationIds: [],
					provider: "openai",
					modelId: "gpt-4o-mini",
					modelCredentialId: ProviderCredentialId.make("pcrd_00000000000000000000000000000001"),
					system: null,
					text: "Prepare a reading list.",
				}),
			)
			await checking.promise
			cancelled = true
			available.resolve(false)
			expect(await result).toEqual({ ok: false, error: { _tag: "TurnInterrupted" } })
		} finally {
			available.resolve(false)
			await inner.close()
		}
	})

	it("settles admitted usage when a credential is revoked during discovery", async () => {
		const inner = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async () => {
				throw new Error("Unexpected model request.")
			}),
		)
		const operationId = "turn:1"
		let available = true
		const backend = {
			...inner,
			hasModelCredential: async () => available,
			publishMcp: async () => true,
			discoverMcp: async () => {
				const pi = await inner.pi()
				expect((await pi.snapshot(ActiveUsage, BACKGROUND_CONTEXT))?.operation).toBe(operationId)
				available = false
			},
		}
		try {
			const result = await Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId,
					turn: 1,
					unpublishedOperationIds: [],
					provider: "openai",
					modelId: "gpt-4o-mini",
					modelCredentialId: ProviderCredentialId.make("pcrd_00000000000000000000000000000001"),
					system: null,
					text: "Prepare a reading list.",
				}),
			)
			expect(result).toMatchObject({
				ok: false,
				error: { _tag: "TurnFailed", error_type: "model_credential_unavailable" },
			})
			const pi = await inner.pi()
			expect((await pi.snapshot(ActiveUsage, BACKGROUND_CONTEXT))?.operation).toBeNull()
			expect(await pi.snapshot(SettledUsage, operationId, BACKGROUND_CONTEXT)).toEqual({
				input_tokens: 0,
				output_tokens: 0,
			})
		} finally {
			await inner.close()
		}
	})

	it("refuses older turns and different operation IDs for one turn while it is running", async () => {
		const prompts: Array<string> = []
		let releaseSecond: () => void = () => undefined
		const secondHeld = new Promise<void>((resolve) => {
			releaseSecond = resolve
		})
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				prompts.push(prompt)
				if (prompt === "second") {
					await secondHeld
				}
				return makeAssistantReply(model, null, `Echo: ${prompt}`, 1, 1)
			}),
		)
		const turn = (number: number, text: string): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
		})
		const interrupted = { ok: false, error: { _tag: "TurnInterrupted" } }
		try {
			const second = Effect.runPromise(runPiDurableTurn(backend, turn(2, "second")))
			while (prompts.length === 0) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 5)
				})
			}
			const alternate = { ...turn(2, "other attempt"), operationId: "alternate-same-turn" }
			expect(await Effect.runPromise(runPiDurableTurn(backend, alternate))).toMatchObject({
				ok: false,
				error: { _tag: "TurnFailed", error_type: "turn_operation_conflict", terminal: true },
			})
			expect(
				await Effect.runPromise(recoverPiDurableTurn(backend, alternate.operationId)),
			).toBeNull()
			expect(await Effect.runPromise(runPiDurableTurn(backend, turn(1, "late")))).toMatchObject(
				interrupted,
			)
			expect(backend.isCancelled("turn:2")).toBe(false)
			releaseSecond()
			expect(await second).toMatchObject({ ok: true, reply: { text: "Echo: second" } })

			expect(await Effect.runPromise(runPiDurableTurn(backend, turn(1, "late")))).toMatchObject(
				interrupted,
			)
			expect(prompts).toEqual(["second"])
		} finally {
			releaseSecond()
			await backend.close()
		}
	})
	it("publishes what a turn brings for MCP only once it is the admitted turn, and lists tools outside admission", async () => {
		const prompts: Array<string> = []
		let releaseSecond: () => void = () => undefined
		const secondHeld = new Promise<void>((resolve) => {
			releaseSecond = resolve
		})
		const inner = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				prompts.push(prompt)
				if (prompt === "second") {
					await secondHeld
				}
				return makeAssistantReply(model, null, `Echo: ${prompt}`, 1, 1)
			}),
		)
		const published: Array<number> = []
		const discovered: Array<number> = []
		let locked = false
		let listedUnderLock = false
		const backend: PiDurableBackend = {
			...inner,
			withLock: (effect) =>
				inner.withLock(
					Effect.acquireUseRelease(
						Effect.sync(() => {
							locked = true
						}),
						() => effect,
						() =>
							Effect.sync(() => {
								locked = false
							}),
					),
				),
			publishMcp: async (request) => {
				published.push(request.turn)
				return !discovered.includes(request.turn)
			},
			discoverMcp: async (request) => {
				listedUnderLock ||= locked
				discovered.push(request.turn)
			},
		}
		const turn = (number: number, text: string, allowed: string): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
			mcp: {
				servers: [],
				networking: {
					type: "limited",
					allow_mcp_servers: false,
					allow_package_managers: false,
					allowed_hosts: [allowed],
				},
			},
		})
		try {
			const second = Effect.runPromise(runPiDurableTurn(backend, turn(2, "second", "new.example")))
			while (prompts.length === 0) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 5)
				})
			}
			expect(published).toEqual([2, 2])
			expect(discovered).toEqual([2])
			expect(listedUnderLock).toBe(false)

			expect(
				await Effect.runPromise(runPiDurableTurn(backend, turn(1, "late", "old.example"))),
			).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
			const again = Effect.runPromise(runPiDurableTurn(backend, turn(2, "second", "old.example")))
			releaseSecond()
			expect(await second).toMatchObject({ ok: true, reply: { text: "Echo: second" } })
			expect(await again).toMatchObject({ ok: true, reply: { text: "Echo: second" } })
			expect(published).toEqual([2, 2])
			expect(discovered).toEqual([2])
			expect(prompts).toEqual(["second"])
		} finally {
			releaseSecond()
			await inner.close()
		}
	})

	it("stops listing MCP tools when the turn is cancelled, and does not start the turn", async () => {
		const cancelled = new Set<string>()
		const inner = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => makeAssistantReply(model, null, "never", 1, 1)),
		)
		const harnessBackend = makePiHarnessBackend(
			{ pi: () => inner.pi() } as unknown as Parameters<typeof makePiHarnessBackend>[0],
			{
				markCancelled: (operationId: string) => {
					cancelled.add(operationId)
				},
				isCancelled: (operationId: string) => cancelled.has(operationId),
			} as unknown as Parameters<typeof makePiHarnessBackend>[1],
			{ openai: Redacted.make("sk-test"), anthropic: null },
			() => undefined,
			() => Promise.resolve(true),
		)
		let listing: () => void = () => undefined
		const started = new Promise<void>((resolve) => {
			listing = resolve
		})
		let stopped = false
		const backend: PiDurableBackend = {
			...inner,
			isCancelled: harnessBackend.isCancelled,
			abort: harnessBackend.abort,
			untilCancelled: harnessBackend.untilCancelled!,
			publishMcp: () => Promise.resolve(true),
			discoverMcp: (_request, signal) =>
				new Promise<void>((resolve) => {
					listing()
					signal.addEventListener("abort", () => {
						stopped = true
						resolve()
					})
				}),
		}
		try {
			const running = Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "cancel me",
					mcp: { servers: [], networking: null },
				}),
			)
			await started
			await Effect.runPromise(backend.abort("turn:1"))
			expect(await running).toMatchObject({ ok: false, error: { _tag: "TurnInterrupted" } })
			expect(stopped).toBe(true)
			expect(
				await inner.storage.submissionByRequest(ROOT_CONVERSATION_ID, "turn:1", BACKGROUND_CONTEXT),
			).toBeUndefined()
		} finally {
			await inner.close()
		}
	})

	it("retains ownership of operation IDs for one turn after settlement and reopening", async () => {
		const prompts: Array<string> = []
		const models = makeScriptedPiModels(async (model, context) => {
			const text = extractLastUserText(context)
			prompts.push(text)
			return makeAssistantReply(model, null, `Echo ${text}`, 1, 1)
		})
		const turn = (number: number, text: string): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
		})
		const first = await createInMemoryPiDurableBackend(models)
		const runBinding = (request: HarnessTurnRequest) =>
			Effect.runPromise(runPiSessionTurn(request, first))
		for (const number of [-1, 0, 1.5]) {
			expect(await runBinding(turn(number, "invalid"))).toMatchObject({
				ok: false,
				error: { error_type: "invalid_turn", terminal: true },
			})
		}
		expect(await runBinding({ ...turn(1, "wrong harness"), harness: "deepseek" })).toMatchObject({
			ok: false,
			error: { error_type: "harness_mismatch" },
		})
		expect(prompts).toEqual([])
		const owner = await runBinding(turn(1, "before"))
		expect(owner).toMatchObject({
			ok: true,
			reply: { text: "Echo before", input_tokens: 1, output_tokens: 1 },
		})
		const alternative = { ...turn(1, "alternate"), operationId: "alternate:1" }
		const conflict = {
			ok: false,
			error: { _tag: "TurnFailed", error_type: "turn_operation_conflict", terminal: true },
		}
		expect(await Effect.runPromise(abortPiDurableTurn(first, "turn:1"))).toBe(true)
		expect(first.isCancelled("turn:1")).toBe(true)
		expect(await runBinding(turn(1, "retry"))).toEqual(owner)
		expect(await runBinding(alternative)).toMatchObject(conflict)
		expect(await runBinding({ ...turn(1, "wrong number"), turn: 2 })).toMatchObject(conflict)
		first.retire()
		const second = await createInMemoryPiDurableBackend(models, 1, undefined, undefined, {
			storage: first.storage,
		})
		try {
			await expect(first.submit("late", "turn:9")).rejects.toThrow()
			await expect(first.wait("turn:1")).rejects.toThrow("This session object was reset")
			expect(() => first.isCancelled("turn:1")).toThrow("This session object was reset")
			const stored = (operationId: string) =>
				second.storage.submissionByRequest(ROOT_CONVERSATION_ID, operationId, BACKGROUND_CONTEXT)
			expect(await stored("turn:1")).toBeDefined()
			expect(await stored("turn:9")).toBeUndefined()
			expect(await Effect.runPromise(runPiDurableTurn(second, alternative))).toMatchObject(conflict)
			expect(await stored(alternative.operationId)).toBeUndefined()
			expect(await Effect.runPromise(recoverPiDurableTurn(second, "turn:1"))).toEqual(owner)
			expect(
				await Effect.runPromise(runPiDurableTurn(second, { ...turn(1, "wrong number"), turn: 2 })),
			).toMatchObject(conflict)
			expect(await Effect.runPromise(runPiDurableTurn(second, turn(2, "after")))).toMatchObject({
				ok: true,
				reply: { text: "Echo after" },
			})
			expect(prompts).toEqual(["before", "after"])
		} finally {
			await second.close()
		}
	})

	it("closes only a turn without a durable Pi submission", async () => {
		const raw = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => makeAssistantReply(model, null, "Accepted", 1, 1)),
		)
		const cancelled = new Set<string>()
		const entered: Array<{ turn: number; operationId: string }> = []
		const backend = {
			...raw,
			enterWorkspace: (turn: number, operationId: string) => {
				entered.push({ turn, operationId })
				return raw.enterWorkspace(turn, operationId)
			},
			isCancelled: (operationId: string) =>
				cancelled.has(operationId) || raw.isCancelled(operationId),
		}
		const close = (operationId: string) =>
			Effect.runPromise(
				closeUnsubmittedPiDurableTurn(backend, operationId, (id) => {
					cancelled.add(id)
				}),
			)
		const run = (turn: number, operationId: string) =>
			Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId,
					unpublishedOperationIds: [],
					turn,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "hello",
				}),
			)
		try {
			expect(await close("turn:1")).toBe(true)
			expect(await run(1, "turn:1")).toMatchObject({
				ok: false,
				error: { _tag: "TurnInterrupted" },
			})
			const acceptedId = "retry:scheduled-operation"
			expect(await run(2, acceptedId)).toMatchObject({ ok: true })
			expect(await close(acceptedId)).toBe(false)
			expect(await run(2, acceptedId)).toMatchObject({ ok: true })
			expect(entered).toEqual([{ turn: 2, operationId: acceptedId }])
			expect(cancelled).toEqual(new Set(["turn:1"]))
		} finally {
			await raw.close()
		}
	})

	it("synchronizes recoverPiDurableTurn with an in-progress admission before submit", async () => {
		let markEnteredEnsureRoot!: () => void
		const enteredEnsureRoot = new Promise<void>((resolve) => {
			markEnteredEnsureRoot = resolve
		})
		let releaseLockStep!: () => void
		const holdLockStep = new Promise<void>((resolve) => {
			releaseLockStep = resolve
		})

		const rawBackend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) =>
				makeAssistantReply(model, null, "Committed after disconnect", 8, 4),
			),
		)
		const backend = {
			...rawBackend,
			ensureRoot: async (agent: Parameters<typeof rawBackend.ensureRoot>[0]) => {
				markEnteredEnsureRoot()
				await holdLockStep
				return rawBackend.ensureRoot(agent)
			},
		}

		try {
			const originalTurn = Effect.runPromise(
				runPiDurableTurn(backend, {
					operationId: "turn:1",
					unpublishedOperationIds: [],
					turn: 1,
					provider: "openai",
					modelId: "gpt-4o-mini",
					system: null,
					text: "hello",
				}),
			)
			await enteredEnsureRoot

			let recoverySettled = false
			const recovery = Effect.runPromise(recoverPiDurableTurn(backend, "turn:1")).then(
				(outcome) => {
					recoverySettled = true
					return outcome
				},
			)
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 15)
			})
			expect(recoverySettled).toBe(false)

			releaseLockStep()
			const [originalResult, recoveredResult] = await Promise.all([originalTurn, recovery])
			expect(originalResult).toMatchObject({ ok: true })
			expect(recoveredResult).not.toBeNull()
			expect(recoveredResult?.ok === true ? recoveredResult.reply.text : null).toBe(
				"Committed after disconnect",
			)
		} finally {
			releaseLockStep()
			await rawBackend.close()
		}
	})
	it("resets a stuck session object even when the caller stops waiting for the abort", async () => {
		const real = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model) => makeAssistantReply(model, null, "unused", 1, 1)),
		)
		let resets = 0
		const stuck: PiDurableBackend = {
			...real,
			abort: () => Effect.never,
			reset: Effect.andThen(
				Effect.sync(() => {
					resets += 1
				}),
				Effect.never,
			),
		}
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const waiting = yield* Effect.forkChild(abortPiDurableTurn(stuck, "turn:1"))
					yield* Effect.sleep("5 millis")
					yield* Fiber.interrupt(waiting)
					yield* Effect.sleep("100 millis")
				}).pipe(Effect.provideService(AbortGrace, "20 millis")),
			)
			expect(resets).toBe(1)
		} finally {
			await real.close()
		}
	})
	it("keeps every turn the session did not publish out of the next turn's context, even after Pi answered it", async () => {
		const contexts: Array<string> = []
		const backend = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				contexts.push(
					context.messages
						.map((message) =>
							typeof message.content === "string"
								? message.content
								: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
						)
						.join(" | "),
				)
				return makeAssistantReply(model, null, `Echo ${extractLastUserText(context)}`, 1, 1)
			}),
		)
		const turn = (
			number: number,
			text: string,
			unpublished: ReadonlyArray<number> = [],
		): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
			unpublishedOperationIds: unpublished.map((n) => `turn:${n}`),
		})
		try {
			await Effect.runPromise(runPiDurableTurn(backend, turn(1, "lost")))
			const conversation = await (
				await backend.pi()
			).conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
			if (conversation === undefined) {
				throw new Error("The session has no conversation.")
			}
			const entries = vi.spyOn(
				Object.getPrototypeOf(conversation) as typeof conversation,
				"entries",
			)
			const scans = () =>
				entries.mock.calls.filter(
					([query]) => query.order === "ascending" && query.maxEntryId === undefined,
				).length
			await Effect.runPromise(runPiDurableTurn(backend, turn(2, "also lost", [1])))
			const afterFirst = scans()
			await Effect.runPromise(runPiDurableTurn(backend, turn(3, "kept", [1, 2])))
			await Effect.runPromise(runPiDurableTurn(backend, turn(4, "next")))
			expect(contexts).toEqual(["lost", "also lost", "kept", "kept | Echo kept | next"])
			// Turn 1's omission is recorded once; turn 3 reads only turn 2's entries, not turn 1's again.
			expect(scans() - afterFirst).toBe(1)
		} finally {
			vi.restoreAllMocks()
			await backend.close()
		}
	})
	it.each([1, 5, 10, 30])(
		"counts cleanup before admission across %i unpublished turns",
		async (streak) => {
			const repetitions = process.env["CHECKFU_MEASURE_PI_CLEANUP"] === "1" ? 5 : 1
			let timing: { readonly admissionMs: number; readonly lockMs: number } | undefined
			for (let sample = 0; sample < repetitions; sample += 1) {
				const contexts: Array<string> = []
				const backend = await createInMemoryPiDurableBackend(
					makeScriptedPiModels(async (model, context) => {
						contexts.push(
							context.messages
								.filter(({ role }) => role === "user")
								.map((message) =>
									typeof message.content === "string"
										? message.content
										: message.content
												.map((part) => (part.type === "text" ? part.text : ""))
												.join(""),
								)
								.join("|"),
						)
						return makeAssistantReply(model, null, "ok", 1, 1)
					}),
				)
				let admission:
					| {
							from: number
							to: number
							submittedAt: number
							enterAt: number
							operationId: string
							historicalInputReads: number
							currentInputReads: number
							inputSubmissions: number
							markerReads: number
							priorWaits: number
					  }
					| undefined
				const inputLookup = backend.storage.submissionByRequest.bind(backend.storage)
				const pi = await backend.pi()
				const markerIds = new Set<Parameters<typeof pi.submission>[0]>()
				vi.spyOn(backend.storage, "submissionByRequest").mockImplementation(
					async (id, requestId, context) => {
						const record = await inputLookup(id, requestId, context)
						if (admission !== undefined) {
							if (requestId.startsWith("omit:turn:")) {
								admission.markerReads += 1
								if (record !== undefined) {
									markerIds.add(record.id)
								}
							} else if (requestId === admission.operationId) {
								admission.currentInputReads += 1
							} else if (requestId.startsWith("turn:")) {
								admission.historicalInputReads += 1
							}
						}
						return record
					},
				)
				const lookupSubmission = pi.submission.bind(pi)
				const observed = new WeakSet()
				vi.spyOn(pi, "submission").mockImplementation(async (...args) => {
					const handle = await lookupSubmission(...args)
					if (handle !== undefined && markerIds.has(args[0]) && !observed.has(handle)) {
						observed.add(handle)
						const wait = handle.wait.bind(handle)
						vi.spyOn(handle, "wait").mockImplementation((...options) => {
							if (admission !== undefined) {
								admission.priorWaits += 1
							}
							return wait(...options)
						})
					}
					return handle
				})
				const measured: PiDurableBackend = {
					...backend,
					withLock: (effect) =>
						backend.withLock(
							Effect.gen(function* () {
								const start = performance.now()
								const result = yield* effect
								if (admission !== undefined && admission.enterAt >= start) {
									admission.from = start
									admission.to = performance.now()
								}
								return result
							}),
						),
					enterWorkspace: (turn, operationId) => {
						if (admission !== undefined) {
							admission.enterAt = performance.now()
						}
						return backend.enterWorkspace(turn, operationId)
					},
					submit: (text, operationId) => {
						if (admission !== undefined) {
							admission.submittedAt = performance.now()
							admission.inputSubmissions += 1
						}
						return backend.submit(text, operationId)
					},
				}
				try {
					const costs = []
					for (let turn = 1; turn <= streak + 1; turn += 1) {
						const historical = turn > streak ? 0 : turn - 1
						const request = {
							...turnRequest(turn, `turn-${turn}`),
							unpublishedOperationIds: Array.from(
								{ length: historical },
								(_, index) => `turn:${index + 1}`,
							),
						}
						const written = storedWrites.length
						const start = performance.now()
						const metrics = {
							from: 0,
							to: 0,
							enterAt: -1,
							submittedAt: 0,
							operationId: request.operationId,
							historicalInputReads: 0,
							currentInputReads: 0,
							inputSubmissions: 0,
							markerReads: 0,
							priorWaits: 0,
						}
						admission = metrics
						const outcome = await Effect.runPromise(runPiDurableTurn(measured, request))
						admission = undefined
						expect(outcome.ok).toBe(true)
						expect(metrics.from).toBeGreaterThanOrEqual(start)
						expect(metrics.submittedAt).toBeGreaterThanOrEqual(metrics.from)
						expect(metrics.to).toBeGreaterThanOrEqual(metrics.submittedAt)
						const omissionWrites = storedWrites
							.slice(written)
							.filter(({ kind }) => kind === "checkfu.omit_unanswered").length
						costs.push({
							historical,
							historicalInputReads: metrics.historicalInputReads,
							currentInputReads: metrics.currentInputReads,
							inputSubmissions: metrics.inputSubmissions,
							markerReads: metrics.markerReads,
							priorWaits: metrics.priorWaits,
							omissionWrites,
						})
						if (turn === streak) {
							timing = {
								admissionMs: metrics.submittedAt - start,
								lockMs: metrics.to - metrics.from,
							}
						}
					}
					if (process.env["CHECKFU_MEASURE_PI_CLEANUP"] === "1") {
						process.stdout.write(`${JSON.stringify({ streak, sample, costs, timing })}\n`)
					}
					expect(costs.reduce((sum, row) => sum + row.historical, 0)).toBe(
						(streak * (streak - 1)) / 2,
					)
					expect(
						costs.every(
							({ historical, historicalInputReads, currentInputReads, inputSubmissions }) =>
								historicalInputReads === historical &&
								currentInputReads === 5 &&
								inputSubmissions === 1,
						),
					).toBe(true)
					expect(costs.map(({ markerReads }) => markerReads)).toEqual(
						Array.from({ length: streak + 1 }, (_, index) =>
							index === 0 || index === streak ? 0 : index + 1,
						),
					)
					expect(costs.map(({ priorWaits }) => priorWaits)).toEqual(
						Array.from({ length: streak + 1 }, (_, index) =>
							index === streak ? 0 : Math.max(0, index - 1),
						),
					)
					expect(costs.map(({ omissionWrites }) => omissionWrites)).toEqual(
						Array.from({ length: streak + 1 }, (_, index) => (index > 0 && index < streak ? 1 : 0)),
					)
					expect(contexts.slice(0, streak)).toEqual(
						Array.from({ length: streak }, (_, index) => `turn-${index + 1}`),
					)
					expect(contexts.at(-1)).toBe(`turn-${streak}|turn-${streak + 1}`)
				} finally {
					vi.restoreAllMocks()
					await backend.close()
				}
			}
		},
	)

	it("resumes historical cleanup after the session object changes", async () => {
		const seen: Array<string> = []
		const models = makeScriptedPiModels(async (model, context) => {
			seen.push(
				context.messages
					.filter(({ role }) => role === "user")
					.map((message) =>
						typeof message.content === "string"
							? message.content
							: message.content.map((part) => (part.type === "text" ? part.text : "")).join(""),
					)
					.join("|"),
			)
			return makeAssistantReply(model, null, "ok", 1, 1)
		})
		const first = await createInMemoryPiDurableBackend(models)
		const readMarker = (turn: number) =>
			first.storage.submissionByRequest(
				ROOT_CONVERSATION_ID,
				`omit:turn:${turn}`,
				BACKGROUND_CONTEXT,
			)
		const send = (backend: PiDurableBackend, turn: number, history: ReadonlyArray<number>) =>
			Effect.runPromise(
				runPiDurableTurn(backend, {
					...turnRequest(turn, `turn-${turn}`),
					unpublishedOperationIds: history.map((previous) => `turn:${previous}`),
				}),
			)
		expect((await send(first, 1, [])).ok).toBe(true)
		expect((await send(first, 2, [1])).ok).toBe(true)
		const complete = await readMarker(1)
		expect(complete).toMatchObject({ status: "done" })
		expect(await readMarker(2)).toBeUndefined()
		first.retire()
		const restarted = await createInMemoryPiDurableBackend(models, 1, undefined, undefined, {
			storage: first.storage,
		})
		try {
			expect((await send(restarted, 3, [1, 2])).ok).toBe(true)
			expect(await readMarker(1)).toEqual(complete)
			expect(await readMarker(2)).toMatchObject({ status: "done" })
			expect(seen).toEqual(["turn-1", "turn-2", "turn-3"])
		} finally {
			await restarted.close()
		}
	})

	it("makes a recovery probe wait while the same turn's admission waits for a predecessor to drain", async () => {
		let releaseFirst: () => void = () => undefined
		const firstHeld = new Promise<void>((resolve) => {
			releaseFirst = resolve
		})
		const prompts: Array<string> = []
		const real = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				prompts.push(prompt)
				if (prompt === "first") {
					await firstHeld
				}
				return makeAssistantReply(model, null, `Echo ${prompt}`, 1, 1)
			}),
		)
		let releaseDrain: () => void = () => undefined
		const drainHeld = new Promise<void>((resolve) => {
			releaseDrain = resolve
		})
		let draining = false
		const backend: PiDurableBackend = {
			...real,
			abort: () => Effect.succeed(true),
			wait: async (operationId, signal) => {
				if (operationId === "turn:1") {
					draining = true
					await drainHeld
				}
				return real.wait(operationId, signal)
			},
		}
		const turn = (number: number, text: string): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
		})
		const until = async (condition: () => boolean) => {
			while (!condition()) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 5)
				})
			}
		}
		try {
			const first = Effect.runPromise(runPiDurableTurn(real, turn(1, "first")))
			await until(() => prompts.length === 1)
			const second = Effect.runPromise(runPiDurableTurn(backend, turn(2, "second")))
			await until(() => draining)
			let probed = false
			const recovery = Effect.runPromise(recoverPiDurableTurn(backend, "turn:2")).then(
				(outcome) => {
					probed = true
					return outcome
				},
			)
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 30)
			})
			expect(probed).toBe(false)
			releaseFirst()
			releaseDrain()
			await first
			expect(await second).toMatchObject({ ok: true, reply: { text: "Echo second" } })
			expect(await recovery).toMatchObject({ ok: true, reply: { text: "Echo second" } })
		} finally {
			releaseFirst()
			releaseDrain()
			await real.close()
		}
	})
	it("keeps a recovery probe waiting while any of a turn's overlapping admissions is still under way", async () => {
		let releaseFirst: () => void = () => undefined
		const firstHeld = new Promise<void>((resolve) => {
			releaseFirst = resolve
		})
		const prompts: Array<string> = []
		const real = await createInMemoryPiDurableBackend(
			makeScriptedPiModels(async (model, context) => {
				const prompt = extractLastUserText(context)
				prompts.push(prompt)
				if (prompt === "first") {
					await firstHeld
				}
				return makeAssistantReply(model, null, `Echo ${prompt}`, 1, 1)
			}),
		)
		let releaseDrain: () => void = () => undefined
		const drainHeld = new Promise<void>((resolve) => {
			releaseDrain = resolve
		})
		let draining = 0
		const backend: PiDurableBackend = {
			...real,
			abort: () => Effect.succeed(true),
			wait: async (operationId, signal) => {
				if (operationId === "turn:1") {
					draining += 1
					await drainHeld
				}
				return real.wait(operationId, signal)
			},
		}
		const turn = (number: number, text: string): HarnessTurnRequest => ({
			operationId: `turn:${number}`,
			unpublishedOperationIds: [],
			turn: number,
			provider: "openai",
			modelId: "gpt-4o-mini",
			system: null,
			text,
		})
		const until = async (condition: () => boolean) => {
			while (!condition()) {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 5)
				})
			}
		}
		try {
			const first = Effect.runPromise(runPiDurableTurn(real, turn(1, "first")))
			await until(() => prompts.length === 1)
			const original = Effect.runPromise(runPiDurableTurn(backend, turn(2, "second")))
			await until(() => draining === 1)
			const retry = Effect.runFork(runPiDurableTurn(backend, turn(2, "second")))
			await until(() => draining === 2)
			await Effect.runPromise(Fiber.interrupt(retry))
			let probed = false
			const recovery = Effect.runPromise(recoverPiDurableTurn(backend, "turn:2")).then(
				(outcome) => {
					probed = true
					return outcome
				},
			)
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 30)
			})
			expect(probed).toBe(false)
			releaseFirst()
			releaseDrain()
			await first
			expect(await original).toMatchObject({ ok: true, reply: { text: "Echo second" } })
			expect(await recovery).toMatchObject({ ok: true, reply: { text: "Echo second" } })
		} finally {
			releaseFirst()
			releaseDrain()
			await real.close()
		}
	})
})
