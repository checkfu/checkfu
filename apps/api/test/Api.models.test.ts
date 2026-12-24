import { expect, it } from "@effect/vitest"
import { AlchemyContext } from "alchemy/AlchemyContext"
import { Stage } from "alchemy/Stage"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { BUILTIN_PROVIDERS } from "@checkfu/pi/providers"
import {
	ProviderCredentialRegistry,
	reachRegistry,
} from "../src/Connection/ProviderCredentialRegistry.ts"
import { ModelCatalogHarnessPolicy } from "../src/Http/ModelsHandlers.ts"
import { CUSTOM_PROVIDERS_ENV, apiWorkerConfiguredProvidersEnv } from "../src/Pi/PiCatalog.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import * as Schedule from "effect/Schedule"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeProviderCredentialTestStore } from "./helpers/ProviderCredentialTestStore.ts"

const candidate = "shared-report"
const unicode = "犬".repeat(240)
const capacity = { context_window: 128_000, max_tokens: 4096 }
const defaults = Object.fromEntries(
	Array.from({ length: 51 }, (_entry, index) => [`page-default-${index}`, capacity]),
)
const declaration = {
	name: "Fixture",
	format: BUILTIN_PROVIDERS[0].defaultFormat,
	context_window: 128_000,
	max_tokens: 4096,
	allow_unlisted_models: true,
	models: {
		...defaults,
		[candidate]: capacity,
		[unicode + "a"]: capacity,
		[unicode + "b"]: capacity,
		"house-priced": {
			...capacity,
			price: { input: 2, output: 8, cache_read: 0.5, cache_write: 2.5 },
		},
	},
}

const catalog = JSON.stringify([
	{ ...declaration, id: "lab", default_model: "lab/custom-default" },
	{ ...declaration, id: "studio", default_model: `studio/${candidate}` },
])

const Rates = {
	input: Schema.Finite,
	output: Schema.Finite,
	cache_read: Schema.Finite,
	cache_write: Schema.Finite,
}
const Model = Schema.Struct({
	type: Schema.Literal("model"),
	id: Schema.String,
	provider: Schema.String,
	display_name: Schema.NullOr(Schema.String),
	usable: Schema.Boolean,
	unusable_reason: Schema.NullOr(Schema.Literal("provider_not_configured")),
	context_window: Schema.NullOr(Schema.Int),
	max_output_tokens: Schema.NullOr(Schema.Int),
	efforts: Schema.Array(Schema.String),
	pricing: Schema.Union([
		Schema.Struct({
			type: Schema.Literal("catalog"),
			currency: Schema.Literal("USD"),
			source: Schema.String,
			per_million_tokens: Schema.Struct(Rates),
			tiers: Schema.Array(Schema.Struct({ input_tokens_above: Schema.Int, ...Rates })),
			image_output_per_million_tokens: Schema.NullOr(Schema.Finite),
			long_cache_write_input_multiplier: Schema.Finite,
		}),
		Schema.Struct({
			type: Schema.Literal("unknown"),
			reason: Schema.Literals(["custom_provider", "unlisted_model", "price_unavailable"]),
		}),
	]),
})
const decodeModel = Schema.decodeUnknownSync(Model, { onExcessProperty: "error" })
const decodeModelPage = Schema.decodeUnknownSync(
	Schema.Struct({ data: Schema.Array(Model), next_page: Schema.NullOr(Schema.String) }),
	{ onExcessProperty: "error" },
)
const brief = ({ type, id }: typeof Model.Type) => ({ type, id })
/** Every model is checked against the full shape; the pages compared below keep each model's type and ID. */
const modelPage = (body: unknown) => {
	const page = decodeModelPage(body)
	return { data: page.data.map(brief), next_page: page.next_page }
}

it("lists only authenticated catalog suggestions and accepts a listed or manually typed model", async () => {
	let providerRuns = 0
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model) => {
			providerRuns += 1
			return makeAssistantReply(model, null, "ok", 1, 1)
		},
		{
			env: {
				CHECKFU_API_KEY: TEST_API_KEY,
				CHECKFU_PROVIDER_CATALOG: catalog,
				OPENAI_API_KEY: "sk-openai-test",
				ANTHROPIC_API_KEY: "sk-anthropic-test",
				OPENROUTER_API_KEY: "sk-or-test",
				DEEPSEEK_API_KEY: "deepseek-test-key",
			},
		},
	)
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const noAuth = yield* sendRequest(fetch, { method: "GET", path: "/v1/models" })
					expect(noAuth.status).toBe(401)
					expect(yield* Effect.promise(() => noAuth.text())).not.toContain(candidate)
					const list = (path: string) =>
						sendRequest(fetch, { method: "GET", path, headers: AUTH_HEADERS })
					const piClaude = yield* list("/v1/models?harness=pi&search=claude")
					expect(piClaude.status).toBe(200)
					const piClaudePage = modelPage(yield* Effect.promise(() => piClaude.json()))
					expect(piClaudePage.data).toContainEqual({ type: "model", id: "claude-sonnet-5-5" })
					const piGpt = yield* list("/v1/models?harness=pi&search=gpt")
					expect(piGpt.status).toBe(200)
					const piGptPage = modelPage(yield* Effect.promise(() => piGpt.json()))
					expect(piGptPage.data).toContainEqual({ type: "model", id: "gpt-6.2-sol" })
					const unsupportedHarness = yield* list("/v1/models?harness=unsupported")
					expect(unsupportedHarness.status).toBe(400)
					const fromSuggestion = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Pi Agent", harness: "pi", model: "claude-sonnet-5-5" },
					})
					expect(fromSuggestion.status).toBe(201)
					const piPath = "/v1/models?harness=pi&search=shared-report&limit=1"
					const head = yield* list(piPath)
					const cursor = modelPage(yield* Effect.promise(() => head.json())).next_page
					expect(cursor).toBeTypeOf("string")
					const tail = yield* list(`${piPath}&page=${cursor}`)
					expect(modelPage(yield* Effect.promise(() => tail.json()))).toEqual({
						data: [{ type: "model", id: `studio/${candidate}` }],
						next_page: null,
					})
					expect((yield* list(`/v1/models?search=shared-report&page=${cursor}`)).status).toBe(400)
					const matchingLiteral = encodeURIComponent(JSON.stringify(["pi", "shared-report"]))
					expect((yield* list(`/v1/models?search=${matchingLiteral}&page=${cursor}`)).status).toBe(
						400,
					)
					const defaultLimit = yield* list("/v1/models?search=page-default-")
					expect(defaultLimit.status).toBe(200)
					const defaultPage = modelPage(yield* Effect.promise(() => defaultLimit.json()))
					expect(defaultPage.data).toHaveLength(50)
					expect(defaultPage.next_page).toEqual(expect.any(String))
					const first = yield* list("/v1/models?search=shared-report&limit=1")
					expect(first.status).toBe(200)
					expect(first.headers.get("cache-control")).toContain("no-store")
					const content = yield* Effect.promise(() => first.json())
					const page1 = modelPage(content)
					expect(page1.data).toEqual([{ type: "model", id: `lab/${candidate}` }])
					if (page1.next_page === null) {
						throw new Error("Expected continuation")
					}
					const next = encodeURIComponent(page1.next_page)
					const second = yield* list(`/v1/models?search=shared-report&limit=1&page=${next}`)
					const secondBody: unknown = yield* Effect.promise(() => second.json())
					expect(second.status, JSON.stringify(secondBody)).toBe(200)
					expect(modelPage(secondBody)).toEqual({
						data: [{ type: "model", id: `studio/${candidate}` }],
						next_page: null,
					})
					expect((yield* list(`/v1/models?search=different&page=${next}`)).status).toBe(400)
					expect((yield* list("/v1/models?page=invalid_token")).status).toBe(400)
					const retrieved = yield* list(`/v1/models/${encodeURIComponent(`lab/${candidate}`)}`)
					expect(retrieved.status).toBe(200)
					expect(decodeModel(yield* Effect.promise(() => retrieved.json()))).toEqual({
						type: "model",
						id: `lab/${candidate}`,
						provider: "lab",
						display_name: null,
						usable: true,
						unusable_reason: null,
						context_window: 128_000,
						max_output_tokens: 4096,
						efforts: [],
						pricing: { type: "unknown", reason: "custom_provider" },
					})
					const priced = yield* list(`/v1/models/${encodeURIComponent("lab/house-priced")}`)
					expect(decodeModel(yield* Effect.promise(() => priced.json())).pricing).toEqual({
						type: "catalog",
						currency: "USD",
						source: "operator",
						per_million_tokens: { input: 2, output: 8, cache_read: 0.5, cache_write: 2.5 },
						tiers: [],
						image_output_per_million_tokens: null,
						long_cache_write_input_multiplier: 2,
					})
					const knownModel = yield* list("/v1/models/claude-sonnet-5-5")
					expect(knownModel.status).toBe(200)
					const known = decodeModel(yield* Effect.promise(() => knownModel.json()))
					expect(known).toMatchObject({
						type: "model",
						id: "claude-sonnet-5-5",
						provider: "anthropic",
						usable: true,
						unusable_reason: null,
						efforts: ["low", "medium", "high", "xhigh", "max"],
						pricing: { type: "catalog", currency: "USD" },
					})
					const prefixed = yield* list(
						`/v1/models/${encodeURIComponent("anthropic/claude-sonnet-5-5")}`,
					)
					expect(prefixed.status).toBe(200)
					expect(decodeModel(yield* Effect.promise(() => prefixed.json()))).toEqual(known)
					const searched = yield* list(
						`/v1/models?search=${encodeURIComponent("anthropic/claude-sonnet-5-5")}`,
					)
					expect(
						modelPage(yield* Effect.promise(() => searched.json())).data.map(({ id }) => id),
					).toContain("claude-sonnet-5-5")
					expect(
						(yield* list(`/v1/models/${encodeURIComponent("openai/claude-sonnet-5-5")}`)).status,
					).toBe(404)
					expect(known.context_window).toBeGreaterThan(0)
					expect(known.max_output_tokens).toBeGreaterThan(0)
					if (known.pricing.type !== "catalog") {
						throw new Error("Expected catalog rates")
					}
					expect(known.pricing.per_million_tokens.input).toBeGreaterThan(0)
					expect(known.pricing.per_million_tokens.output).toBeGreaterThan(0)
					const unknown = yield* list(`/v1/models/${encodeURIComponent("lab/not-in-suggestions")}`)
					expect(unknown.status).toBe(404)
					expect(yield* Effect.promise(() => unknown.json())).toMatchObject({
						type: "error",
						error: { type: "not_found_error", message: "Model lab/not-in-suggestions not found." },
						request_id: expect.any(String),
					})
					expect(
						(yield* sendRequest(fetch, { method: "GET", path: "/v1/models/claude-sonnet-5-5" }))
							.status,
					).toBe(401)
					const unicodeSearch = "/v1/models?search=" + encodeURIComponent(unicode) + "&limit=1"
					const longFirst = yield* list(unicodeSearch)
					expect(longFirst.status).toBe(200)
					const longPage = modelPage(yield* Effect.promise(() => longFirst.json()))
					expect(longPage.data).toEqual([{ type: "model", id: "lab/" + unicode + "a" }])
					if (longPage.next_page === null) {
						throw new Error("Expected a continuation for the Unicode search.")
					}
					const longSecond = yield* list(
						unicodeSearch + "&page=" + encodeURIComponent(longPage.next_page),
					)
					expect(longSecond.status).toBe(200)
					expect(modelPage(yield* Effect.promise(() => longSecond.json())).data).toEqual([
						{ type: "model", id: "lab/" + unicode + "b" },
					])

					const defaultResponse = yield* list("/v1/models?search=custom-default")
					const defaultBody: unknown = yield* Effect.promise(() => defaultResponse.json())
					expect(defaultResponse.status, JSON.stringify(defaultBody)).toBe(200)
					expect(modelPage(defaultBody).data).toEqual([{ type: "model", id: "lab/custom-default" }])
					for (const model of ["lab/custom-default", "lab/not-in-suggestions"]) {
						const response = yield* sendRequest(fetch, {
							method: "POST",
							path: "/v1/agents",
							headers: AUTH_HEADERS,
							body: { name: "An agent", model },
						})
						expect(response.status).toBe(201)
						expect(yield* Effect.promise(() => response.json())).toMatchObject({
							model: { id: model },
						})
					}
				}).pipe(Effect.provide(layer)),
			),
		)
		expect(providerRuns).toBe(0)
	} finally {
		await closeAll()
	}
})

it("lists only models whose provider has a deployment key or a saved credential", async () => {
	const store = makeProviderCredentialTestStore()
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		{
			env: { CHECKFU_API_KEY: TEST_API_KEY, OPENAI_API_KEY: "sk-openai-test" },
		},
	)
	const layer = base.layer.pipe(
		Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, store.registry)),
	)
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const list = (path: string) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method: "GET",
								path,
								headers: AUTH_HEADERS,
							})
							expect(response.status).toBe(200)
							return modelPage(yield* Effect.promise(() => response.json()))
						})
					const ids = (path: string) =>
						Effect.map(list(path), (page) => page.data.map(({ id }) => id))
					expect(yield* ids("/v1/models?search=gpt-6.2-sol")).toEqual([
						"gpt-6.2-sol",
						"gpt-6.2-sol-healthcare",
					])
					expect(yield* ids("/v1/models?harness=pi&search=gpt-6.2-sol")).toEqual([
						"gpt-6.2-sol",
						"gpt-6.2-sol-healthcare",
					])
					expect(yield* ids("/v1/models?harness=pi&search=claude")).toEqual([])
					const missing = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/models/claude-sonnet-5-5",
						headers: AUTH_HEADERS,
					})
					expect(missing.status).toBe(200)
					expect(decodeModel(yield* Effect.promise(() => missing.json()))).toMatchObject({
						id: "claude-sonnet-5-5",
						provider: "anthropic",
						usable: false,
						unusable_reason: "provider_not_configured",
					})
					const everyResponse = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/models?include_unusable=true&limit=100",
						headers: AUTH_HEADERS,
					})
					const every = decodeModelPage(yield* Effect.promise(() => everyResponse.json()))
					expect(every.data.find(({ id }) => id === "gpt-6.2-sol")).toMatchObject({
						usable: true,
						unusable_reason: null,
					})
					expect(every.data.find(({ id }) => id === "claude-sonnet-5-5")).toMatchObject({
						usable: false,
						unusable_reason: "provider_not_configured",
					})
					expect(every.data.map(({ id }) => id)).toEqual(every.data.map(({ id }) => id).toSorted())
					const unknownModel = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/models/not-a-model",
						headers: AUTH_HEADERS,
					})
					expect(unknownModel.status).toBe(404)
					const before = yield* list("/v1/models?limit=1&search=gpt-6.2-sol")
					expect(before.data).toEqual([{ type: "model", id: "gpt-6.2-sol" }])

					const saved = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/provider_credentials",
						headers: AUTH_HEADERS,
						body: {
							provider: "anthropic",
							display_name: "Claude",
							key: "sk-ant-saved-test-key-0001",
						},
					})
					expect(saved.status).toBe(201)
					expect(yield* ids("/v1/models?search=sonnet-5-5")).toEqual(["claude-sonnet-5-5"])
					expect(yield* ids("/v1/models?harness=pi&search=claude-sonnet")).toEqual([
						"claude-sonnet-4-6",
						"claude-sonnet-5",
						"claude-sonnet-5-5",
					])
					expect(yield* ids("/v1/models?harness=pi&search=gpt-6.2-sol")).toEqual([
						"gpt-6.2-sol",
						"gpt-6.2-sol-healthcare",
					])
					const found = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/models/claude-sonnet-5-5",
						headers: AUTH_HEADERS,
					})
					expect(found.status).toBe(200)

					const head = yield* list("/v1/models?limit=1&search=gpt-6.2-sol")
					expect(head.data).toEqual([{ type: "model", id: "gpt-6.2-sol" }])
					if (head.next_page === null) {
						throw new Error("Expected a continuation")
					}
					const body = (yield* Effect.promise(() => saved.json())) as { readonly id: string }
					const next = head.next_page
					expect(
						(yield* sendRequest(fetch, {
							method: "DELETE",
							path: `/v1/provider_credentials/${body.id}`,
							headers: AUTH_HEADERS,
						})).status,
					).toBe(200)
					const refused = yield* sendRequest(fetch, {
						method: "GET",
						path: `/v1/models?limit=1&search=gpt-6.2-sol&page=${next}`,
						headers: AUTH_HEADERS,
					})
					expect(refused.status).toBe(400)
				}).pipe(Effect.provide(layer)),
			),
		)
	} finally {
		await base.closeAll()
		store.close()
	}
})

it("lists every model of the OpenAI and Anthropic catalogs that the saved keys can run, each with its provider and display name", async () => {
	const store = makeProviderCredentialTestStore()
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		{
			env: { CHECKFU_API_KEY: TEST_API_KEY, OPENAI_API_KEY: "sk-openai-test" },
		},
	)
	const layer = base.layer.pipe(
		Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, store.registry)),
	)
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const everything = Effect.gen(function* () {
						const models: Array<typeof Model.Type> = []
						let path: string | null = "/v1/models?limit=100"
						while (path !== null) {
							const response = yield* sendRequest(fetch, {
								method: "GET",
								path,
								headers: AUTH_HEADERS,
							})
							expect(response.status).toBe(200)
							const page = decodeModelPage(yield* Effect.promise(() => response.json()))
							models.push(...page.data)
							path = page.next_page === null ? null : `/v1/models?limit=100&page=${page.next_page}`
						}
						return models
					})
					const onlyOpenAi = yield* everything
					expect(new Set(onlyOpenAi.map(({ provider }) => provider))).toEqual(new Set(["openai"]))
					expect(onlyOpenAi.map(({ id }) => id)).toContain("gpt-5.5")

					const saved = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/provider_credentials",
						headers: AUTH_HEADERS,
						body: {
							provider: "anthropic",
							display_name: "Claude",
							key: "sk-ant-saved-test-key-0001",
						},
					})
					expect(saved.status).toBe(201)
					const models = yield* everything
					const byId = new Map(models.map((model) => [model.id, model]))
					expect(new Set(models.map(({ provider }) => provider))).toEqual(
						new Set(["openai", "anthropic"]),
					)
					expect(models.every(({ usable }) => usable)).toBe(true)
					expect(byId.get("claude-opus-5-5")).toMatchObject({
						provider: "anthropic",
						display_name: "Claude Opus 5.5",
					})
					expect(byId.get("claude-haiku-5-5")).toMatchObject({ provider: "anthropic" })
					expect(byId.get("gpt-5.5")).toMatchObject({
						provider: "openai",
						display_name: "GPT-5.5",
					})
					expect(byId.has("gpt-6.2-sol") && byId.has("claude-sonnet-5-5")).toBe(true)
					expect(models.map(({ id }) => id)).toEqual(models.map(({ id }) => id).toSorted())
					expect(new Set(models.map(({ id }) => id)).size).toBe(models.length)
				}).pipe(Effect.provide(layer)),
			),
		)
	} finally {
		await base.closeAll()
		store.close()
	}
})

it("auto-binds an unambiguous saved provider credential on agent create and model switch, and explains ambiguity", async () => {
	const store = makeProviderCredentialTestStore()
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		{
			env: { CHECKFU_API_KEY: TEST_API_KEY, OPENAI_API_KEY: "sk-openai-test" },
		},
	)
	const layer = base.layer.pipe(
		Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, store.registry)),
	)
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const saveKey = (provider: string, display_name: string, key: string) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(fetch, {
								method: "POST",
								path: "/v1/provider_credentials",
								headers: AUTH_HEADERS,
								body: { provider, display_name, key },
							})
							expect(res.status).toBe(201)
							return (yield* Effect.promise(() => res.json())) as { id: string }
						})

					const anthropicOne = yield* saveKey("anthropic", "Primary Claude", "sk-ant-test-0001")
					const openaiSaved = yield* saveKey("openai", "Saved OpenAI", "sk-openai-test-0001")

					// Single saved Anthropic credential with no env key auto-binds on bare model string.
					const autoRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Coder", harness: "pi", model: "claude-sonnet-5-5" },
					})
					expect(autoRes.status).toBe(201)
					const autoAgent = (yield* Effect.promise(() => autoRes.json())) as {
						id: string
						version: number
						model: { id: string; provider_credential_id?: string | null }
					}
					expect(autoAgent.model).toEqual({
						id: "claude-sonnet-5-5",
						provider_credential_id: anthropicOne.id,
					})

					// Explicit null opts into deployment defaults and does not auto-bind.
					const explicitNullRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: {
							name: "Explicit Default",
							harness: "pi",
							model: { id: "claude-sonnet-5-5", provider_credential_id: null },
						},
					})
					expect(explicitNullRes.status).toBe(201)
					const explicitNullAgent = (yield* Effect.promise(() => explicitNullRes.json())) as {
						model: { id: string; provider_credential_id?: string | null }
					}
					expect(explicitNullAgent.model).toEqual({ id: "claude-sonnet-5-5" })

					// OpenAI is configured via deployment env, so bare OpenAI model stays on deployment default.
					const envDefaultRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "OpenAI Default", harness: "pi", model: "gpt-6.2-sol" },
					})
					expect(envDefaultRes.status).toBe(201)
					const envDefaultAgent = (yield* Effect.promise(() => envDefaultRes.json())) as {
						model: { id: string; provider_credential_id?: string | null }
					}
					expect(envDefaultAgent.model).toEqual({ id: "gpt-6.2-sol" })

					// Switching an agent from an OpenAI-pinned model to bare Anthropic clears the old credential and auto-binds Anthropic.
					const openaiPinnedRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: {
							name: "Switcher",
							model: { id: "gpt-6.2-sol", provider_credential_id: openaiSaved.id },
						},
					})
					expect(openaiPinnedRes.status).toBe(201)
					const switcher = (yield* Effect.promise(() => openaiPinnedRes.json())) as {
						id: string
						version: number
					}
					const switchedRes = yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/agents/${switcher.id}`,
						headers: AUTH_HEADERS,
						body: { version: switcher.version, model: "claude-sonnet-5-5" },
					})
					expect(switchedRes.status).toBe(200)
					const switched = (yield* Effect.promise(() => switchedRes.json())) as {
						model: { id: string; provider_credential_id?: string | null }
					}
					expect(switched.model).toEqual({
						id: "claude-sonnet-5-5",
						provider_credential_id: anthropicOne.id,
					})

					// Adding a second Anthropic credential makes omitted provider_credential_id ambiguous -> 400 naming both.
					const anthropicTwo = yield* saveKey("anthropic", "Backup Claude", "sk-ant-test-0002")
					const ambiguousRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Ambiguous", harness: "pi", model: "claude-sonnet-5-5" },
					})
					expect(ambiguousRes.status).toBe(400)
					const ambiguousBody = (yield* Effect.promise(() => ambiguousRes.json())) as {
						error: { message: string }
					}
					expect(ambiguousBody.error.message).toContain(anthropicOne.id)
					expect(ambiguousBody.error.message).toContain(anthropicTwo.id)
					expect(ambiguousBody.error.message).toContain("model.provider_credential_id")

					// Explicit selection still succeeds when multiple credentials exist.
					const explicitSecondRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: {
							name: "Explicit Backup",
							harness: "pi",
							model: { id: "claude-sonnet-5-5", provider_credential_id: anthropicTwo.id },
						},
					})
					expect(explicitSecondRes.status).toBe(201)
					const explicitSecond = (yield* Effect.promise(() => explicitSecondRes.json())) as {
						model: { id: string; provider_credential_id?: string | null }
					}
					expect(explicitSecond.model).toEqual({
						id: "claude-sonnet-5-5",
						provider_credential_id: anthropicTwo.id,
					})
				}).pipe(Effect.provide(layer)),
			),
		)
	} finally {
		await base.closeAll()
		store.close()
	}
})

it("admits an Agent on a catalog provider and takes its turn to the saved credential", async () => {
	const store = makeProviderCredentialTestStore()
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, `${model.provider}:${model.api}`, 1, 1),
		{ env: { CHECKFU_API_KEY: TEST_API_KEY } },
	)
	const layer = base.layer.pipe(
		Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, store.registry)),
	)
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const post = (path: string, body: unknown) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(fetch, {
								method: "POST",
								path,
								headers: AUTH_HEADERS,
								body,
							})
							return { status: res.status, body: yield* Effect.promise(() => res.json()) }
						})
					const model = "groq/llama-probe"
					const unbound = yield* post("/v1/agents", { name: "No key", model })
					expect(unbound).toMatchObject({ status: 201, body: { model: { id: model } } })

					const saved = yield* post("/v1/provider_credentials", {
						provider: "groq",
						display_name: "Team Groq",
						key: "gsk_test_0001",
					})
					expect(saved.status).toBe(201)
					const credential = (saved.body as { readonly id: string }).id

					const bound = yield* post("/v1/agents", { name: "Fast", model })
					expect(bound).toMatchObject({
						status: 201,
						body: { model: { id: model, provider_credential_id: credential } },
					})
					const wrongProvider = yield* post("/v1/agents", {
						name: "Mismatch",
						model: { id: "mistral/mistral-probe", provider_credential_id: credential },
					})
					expect(wrongProvider.status).toBe(400)
					expect(JSON.stringify(wrongProvider.body)).toContain(
						"credential for the model's provider",
					)
					expect((yield* post("/v1/agents", { name: "Unknown", model: "nope/model" })).status).toBe(
						400,
					)

					const env = yield* post("/v1/environments", { name: "Default" })
					const run = (agent: unknown) =>
						Effect.gen(function* () {
							const session = yield* post("/v1/sessions", {
								agent: (agent as { readonly id: string }).id,
								environment_id: (env.body as { readonly id: string }).id,
								initial_events: [{ type: "user.message", content: [{ type: "text", text: "Hi" }] }],
							})
							expect(session.status).toBe(201)
							const id = (session.body as { readonly id: string }).id
							yield* Effect.gen(function* () {
								const res = yield* sendRequest(fetch, {
									method: "GET",
									path: `/v1/sessions/${id}`,
									headers: AUTH_HEADERS,
								})
								return (yield* Effect.promise(() => res.json())) as { readonly status: string }
							}).pipe(
								Effect.repeat({
									schedule: Schedule.spaced("5 millis"),
									times: 400,
									until: (current) => current.status === "idle",
								}),
							)
							const events = yield* sendRequest(fetch, {
								method: "GET",
								path: `/v1/sessions/${id}/events`,
								headers: AUTH_HEADERS,
							})
							return JSON.stringify(yield* Effect.promise(() => events.json()))
						})
					const withoutKey = yield* run(unbound.body)
					expect(withoutKey).toContain("missing_api_key_error")
					expect(withoutKey).toContain(credential)
					expect(withoutKey).toContain("model.provider_credential_id")
					const withKey = yield* run(bound.body)
					// This in-memory host has no credential store. The turn reaches the saved
					// credential without asking for a deployment key.
					expect(withKey).toContain("model_credential_unavailable")
					expect(withKey).not.toContain("missing_api_key_error")
				}).pipe(Effect.provide(layer)),
			),
		)
	} finally {
		await base.closeAll()
		store.close()
	}
}, 20_000)

it("scopes GET /v1/models saved credentials to the current workspace and enriches missing-credential turn errors", async () => {
	const store = makeProviderCredentialTestStore()
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		{
			env: { CHECKFU_API_KEY: TEST_API_KEY, OPENAI_API_KEY: "sk-openai-test" },
		},
	)
	const layer = base.layer.pipe(
		Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, store.registry)),
	)
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const wsRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/workspaces",
						headers: AUTH_HEADERS,
						body: { name: "Isolated Workspace" },
					})
					expect(wsRes.status).toBe(201)
					const ws = (yield* Effect.promise(() => wsRes.json())) as { id: string }
					const wsHeaders = { ...AUTH_HEADERS, "x-checkfu-workspace": ws.id }

					// Save an Anthropic credential only inside the secondary workspace.
					const savedRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/provider_credentials",
						headers: wsHeaders,
						body: {
							provider: "anthropic",
							display_name: "Workspace Claude",
							key: "sk-ant-isolated-0001",
						},
					})
					expect(savedRes.status).toBe(201)
					const saved = (yield* Effect.promise(() => savedRes.json())) as { id: string }

					// Default workspace must NOT see Anthropic models from the other workspace.
					const defaultModelsRes = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/models?harness=pi&search=claude",
						headers: AUTH_HEADERS,
					})
					expect(defaultModelsRes.status).toBe(200)
					expect(modelPage(yield* Effect.promise(() => defaultModelsRes.json())).data).toEqual([])

					// Secondary workspace DOES see Anthropic models.
					const wsModelsRes = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/models?harness=pi&search=claude",
						headers: wsHeaders,
					})
					expect(wsModelsRes.status).toBe(200)
					expect(modelPage(yield* Effect.promise(() => wsModelsRes.json())).data).toContainEqual({
						type: "model",
						id: "claude-sonnet-5-5",
					})

					// An unpinned agent in the secondary workspace gets an actionable turn error naming the saved credential.
					const agentRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: wsHeaders,
						body: {
							name: "Unpinned Coder",
							model: { id: "claude-sonnet-5-5", provider_credential_id: null },
						},
					})
					expect(agentRes.status).toBe(201)
					const agent = (yield* Effect.promise(() => agentRes.json())) as { id: string }
					const envRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/environments",
						headers: wsHeaders,
						body: { name: "Default" },
					})
					expect(envRes.status).toBe(201)
					const env = (yield* Effect.promise(() => envRes.json())) as { id: string }
					const sessionRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: wsHeaders,
						body: {
							agent: agent.id,
							environment_id: env.id,
							initial_events: [{ type: "user.message", content: [{ type: "text", text: "Hi" }] }],
						},
					})
					expect(sessionRes.status).toBe(201)
					const session = (yield* Effect.promise(() => sessionRes.json())) as { id: string }
					const settled = yield* Effect.gen(function* () {
						const res = yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${session.id}`,
							headers: wsHeaders,
						})
						return (yield* Effect.promise(() => res.json())) as { readonly status: string }
					}).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("5 millis"),
							times: 400,
							until: (current) => current.status === "idle",
						}),
					)
					expect(settled.status).toBe("idle")
					const eventsRes = yield* sendRequest(fetch, {
						method: "GET",
						path: `/v1/sessions/${session.id}/events`,
						headers: wsHeaders,
					})
					expect(eventsRes.status).toBe(200)
					const eventsBody = (yield* Effect.promise(() => eventsRes.json())) as {
						data: ReadonlyArray<{ type: string; error?: { type: string; message: string } }>
					}
					const sessionError = eventsBody.data.find((event) => event.type === "session.error")
					expect(sessionError?.error?.type).toBe("missing_api_key_error")
					expect(sessionError?.error?.message).toContain(saved.id)
					expect(sessionError?.error?.message).toContain("Workspace Claude")
					expect(sessionError?.error?.message).toContain("model.provider_credential_id")
				}).pipe(Effect.provide(layer)),
			),
		)
	} finally {
		await base.closeAll()
		store.close()
	}
}, 20_000)

it("shows only models runnable by the host's supported harnesses", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "unused", 1, 1),
		{
			env: {
				CHECKFU_API_KEY: TEST_API_KEY,
				OPENAI_API_KEY: "sk-openai-test",
				ANTHROPIC_API_KEY: "sk-anthropic-test",
			},
		},
	)
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler.pipe(
						Effect.provideService(ModelCatalogHarnessPolicy, () => false),
					)
					const get = (path: string) =>
						sendRequest(fetch, { method: "GET", path, headers: AUTH_HEADERS })
					const pi = yield* get("/v1/models?harness=pi")
					expect(pi.status).toBe(200)
					expect(modelPage(yield* Effect.promise(() => pi.json()))).toEqual({
						data: [],
						next_page: null,
					})
					expect((yield* get("/v1/models/gpt-6.2-sol")).status).toBe(404)
					expect((yield* get("/v1/models/claude-sonnet-5-5")).status).toBe(404)

					const { fetch: allowedFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(ModelCatalogHarnessPolicy, (harness) => harness === "pi"),
					)
					const getAllowed = (path: string) =>
						sendRequest(allowedFetch, { method: "GET", path, headers: AUTH_HEADERS })
					const piAllowed = yield* getAllowed("/v1/models?harness=pi&search=gpt-6.2-sol")
					expect(piAllowed.status).toBe(200)
					expect(modelPage(yield* Effect.promise(() => piAllowed.json())).data).toContainEqual({
						type: "model",
						id: "gpt-6.2-sol",
					})
					expect((yield* getAllowed("/v1/models/gpt-6.2-sol")).status).toBe(200)
					expect((yield* getAllowed("/v1/models/claude-sonnet-5-5")).status).toBe(200)
				}).pipe(Effect.provide(layer)),
			),
		)
	} finally {
		await closeAll()
	}
})

it.effect("plans the API Worker's provider list from the harness env without its secrets", () =>
	Effect.gen(function* () {
		const secret = "sk-lab-plan-secret-0001"
		const env = yield* apiWorkerConfiguredProvidersEnv.pipe(
			Effect.provideService(AlchemyContext, { dotAlchemy: ".alchemy", dev: false, adopt: false }),
			Effect.provideService(Stage, "live"),
			Effect.provide([
				FileSystem.layerNoop({}),
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						ANTHROPIC_API_KEY: "sk-anthropic-plan",
						DEEPSEEK_API_KEY: "deepseek-plan",
						// A catalog provider runs with saved credentials, so its key is not read.
						GROQ_API_KEY: "gsk-plan",
						CHECKFU_PROVIDER_SECRET_LAB: secret,
						[CUSTOM_PROVIDERS_ENV]: JSON.stringify({
							lab: {
								format: "openai-completions",
								base_url: "https://lab.example/v1",
								auth: { type: "bearer", env: "CHECKFU_PROVIDER_SECRET_LAB" },
							},
							studio: {
								format: "openai-completions",
								base_url: "https://studio.example/v1",
								auth: { type: "bearer", env: "CHECKFU_PROVIDER_SECRET_STUDIO" },
							},
						}),
					}),
				),
			]),
		)
		expect(env).toEqual({
			CHECKFU_CONFIGURED_PROVIDERS: JSON.stringify(["anthropic", "deepseek", "lab"]),
		})
	}),
)

it("answers models and provider credentials with a retryable 503 when the agent runtime cannot be reached", async () => {
	const store = makeProviderCredentialTestStore()
	const unreachable = Effect.die(new Error("RPC call failed: Worker not found"))
	const registry = reachRegistry({
		...store.registry,
		listProviderCredentials: () => unreachable,
		listProviderModels: () => unreachable,
	})
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		{
			env: { CHECKFU_API_KEY: TEST_API_KEY },
		},
	)
	const layer = base.layer.pipe(
		Layer.provideMerge(Layer.succeed(ProviderCredentialRegistry, registry)),
	)
	try {
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					for (const path of ["/v1/models", "/v1/provider_credentials"]) {
						const response = yield* sendRequest(fetch, {
							method: "GET",
							path,
							headers: AUTH_HEADERS,
						})
						expect([path, response.status, response.headers.get("x-should-retry")]).toEqual([
							path,
							503,
							"true",
						])
						const body: { readonly error: unknown } = yield* Effect.promise(() => response.json())
						expect(body.error).toEqual({
							type: "service_unavailable",
							message: "The agent runtime could not be reached. Retry shortly.",
						})
					}
				}),
			).pipe(Effect.provide(layer)),
		)
	} finally {
		await base.closeAll()
	}
})
