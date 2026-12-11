import { expect, it } from "@effect/vitest"
import { AlchemyContext } from "alchemy/AlchemyContext"
import { Stage } from "alchemy/Stage"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { BUILTIN_PROVIDERS } from "@checkfu/harnesses/providers"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { ModelCatalogHarnessPolicy } from "../src/Http/ModelsHandlers.ts"
import { CUSTOM_PROVIDERS_ENV, apiWorkerConfiguredProvidersEnv } from "../src/Pi/PiCatalog.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { Session, SessionView, SessionId } from "@checkfu/domain/Session"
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
	},
}

const catalog = JSON.stringify([
	{ ...declaration, id: "lab", default_model: "lab/custom-default" },
	{ ...declaration, id: "studio", default_model: `studio/${candidate}` },
])

const modelPage = Schema.decodeUnknownSync(
	Schema.Struct({
		data: Schema.Array(Schema.Struct({ type: Schema.Literal("model"), id: Schema.String })),
		next_page: Schema.NullOr(Schema.String),
	}),
	{ onExcessProperty: "error" },
)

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
					const deepSeek = yield* list("/v1/models?harness=deepseek")
					expect(deepSeek.status).toBe(200)
					expect(modelPage(yield* Effect.promise(() => deepSeek.json())).data).toEqual([
						{ type: "model", id: "deepseek-flash" },
						{ type: "model", id: "deepseek-v4-pro" },
						{ type: "model", id: "openrouter/deepseek/deepseek-v4.1-flash" },
					])
					const openCode = yield* list("/v1/models?harness=opencode&search=claude")
					expect(openCode.status).toBe(200)
					const openCodePage = modelPage(yield* Effect.promise(() => openCode.json()))
					expect(openCodePage.data).toContainEqual({ type: "model", id: "claude-sonnet-5-5" })
					const claudeCode = yield* list("/v1/models?harness=claude-code&search=claude")
					expect(claudeCode.status).toBe(200)
					const claudeCodePage = modelPage(yield* Effect.promise(() => claudeCode.json()))
					expect(claudeCodePage.data).toContainEqual({ type: "model", id: "claude-sonnet-5-5" })
					const claudeCodeGpt = yield* list("/v1/models?harness=claude-code&search=gpt")
					expect(modelPage(yield* Effect.promise(() => claudeCodeGpt.json())).data).toEqual([])
					const fromSuggestion = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "OpenCode Agent", harness: "opencode", model: "claude-sonnet-5-5" },
					})
					expect(fromSuggestion.status).toBe(201)
					const deepSeekPath = "/v1/models?harness=deepseek&limit=1"
					const head = yield* list(deepSeekPath)
					const cursor = modelPage(yield* Effect.promise(() => head.json())).next_page
					expect(cursor).toBeTypeOf("string")
					const tail = yield* list(`${deepSeekPath}&page=${cursor}`)
					const secondDeepSeekPage = modelPage(yield* Effect.promise(() => tail.json()))
					expect(secondDeepSeekPage).toEqual({
						data: [{ type: "model", id: "deepseek-v4-pro" }],
						next_page: expect.any(String),
					})
					const lastDeepSeekPage = yield* list(
						`${deepSeekPath}&page=${secondDeepSeekPage.next_page}`,
					)
					expect(modelPage(yield* Effect.promise(() => lastDeepSeekPage.json()))).toEqual({
						data: [{ type: "model", id: "openrouter/deepseek/deepseek-v4.1-flash" }],
						next_page: null,
					})
					for (const model of [
						"deepseek/deepseek-v4.1-flash",
						"openrouter/deepseek/deepseek-v4-pro",
					]) {
						const unsupported = yield* sendRequest(fetch, {
							method: "POST",
							path: "/v1/agents",
							headers: AUTH_HEADERS,
							body: { name: "DeepSeek route", harness: "deepseek", model },
						})
						expect(unsupported.status).toBe(400)
					}
					expect((yield* list(`/v1/models?harness=opencode&page=${cursor}`)).status).toBe(400)
					const matchingLiteral = encodeURIComponent(JSON.stringify(["deepseek", ""]))
					expect((yield* list(`/v1/models?search=${matchingLiteral}&page=${cursor}`)).status).toBe(
						400,
					)
					const other = yield* list("/v1/models?harness=opencode&search=gpt")
					expect(modelPage(yield* Effect.promise(() => other.json())).data).toEqual([])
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
					expect(yield* Effect.promise(() => retrieved.json())).toEqual({
						type: "model",
						id: `lab/${candidate}`,
					})
					const deepSeekModel = yield* list("/v1/models/deepseek-flash")
					expect(yield* Effect.promise(() => deepSeekModel.json())).toEqual({
						type: "model",
						id: "deepseek-flash",
					})
					const unknown = yield* list(`/v1/models/${encodeURIComponent("lab/not-in-suggestions")}`)
					expect(unknown.status).toBe(404)
					expect(yield* Effect.promise(() => unknown.json())).toMatchObject({
						type: "error",
						error: { type: "not_found_error", message: "Model lab/not-in-suggestions not found." },
						request_id: expect.any(String),
					})
					expect(
						(yield* sendRequest(fetch, { method: "GET", path: "/v1/models/deepseek-flash" }))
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
					expect(yield* ids("/v1/models")).toEqual(["gpt-6.2-sol"])
					expect(yield* ids("/v1/models?harness=codex")).toEqual(["gpt-6.2-sol"])
					expect(yield* ids("/v1/models?harness=claude-code")).toEqual([])
					expect(yield* ids("/v1/models?harness=deepseek")).toEqual([])
					const missing = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/models/claude-sonnet-5-5",
						headers: AUTH_HEADERS,
					})
					expect(missing.status).toBe(404)
					const before = yield* list("/v1/models?limit=1&search=-")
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
					expect(yield* ids("/v1/models")).toEqual(["claude-sonnet-5-5", "gpt-6.2-sol"])
					expect(yield* ids("/v1/models?harness=claude-code")).toEqual(["claude-sonnet-5-5"])
					expect(yield* ids("/v1/models?harness=codex")).toEqual(["gpt-6.2-sol"])
					const found = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/models/claude-sonnet-5-5",
						headers: AUTH_HEADERS,
					})
					expect(found.status).toBe(200)

					const head = yield* list("/v1/models?limit=1&search=-")
					expect(head.data).toEqual([{ type: "model", id: "claude-sonnet-5-5" }])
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
						path: `/v1/models?limit=1&search=-&page=${next}`,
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
						body: { name: "Coder", harness: "claude-code", model: "claude-sonnet-5-5" },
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
							harness: "claude-code",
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
						body: { name: "OpenAI Default", harness: "codex", model: "gpt-6.2-sol" },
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
						body: { name: "Ambiguous", harness: "claude-code", model: "claude-sonnet-5-5" },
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
							harness: "claude-code",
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
						path: "/v1/models?harness=claude-code",
						headers: AUTH_HEADERS,
					})
					expect(defaultModelsRes.status).toBe(200)
					expect(modelPage(yield* Effect.promise(() => defaultModelsRes.json())).data).toEqual([])

					// Secondary workspace DOES see Anthropic models.
					const wsModelsRes = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/models?harness=claude-code",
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
					const views = yield* SessionView
					yield* views.waitFor(
						Session.ref(SessionId.make(session.id)),
						{ status: "idle" },
						{ timeout: "5 seconds" },
					)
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
						Effect.provideService(ModelCatalogHarnessPolicy, (harness) => harness === "codex"),
					)
					const get = (path: string) =>
						sendRequest(fetch, { method: "GET", path, headers: AUTH_HEADERS })
					const codex = yield* get("/v1/models?harness=codex")
					expect(codex.status).toBe(200)
					expect(modelPage(yield* Effect.promise(() => codex.json())).data).toContainEqual({
						type: "model",
						id: "gpt-6.2-sol",
					})
					const claude = yield* get("/v1/models?harness=claude-code")
					expect(claude.status).toBe(200)
					expect(modelPage(yield* Effect.promise(() => claude.json()))).toEqual({
						data: [],
						next_page: null,
					})
					expect((yield* get("/v1/models/gpt-6.2-sol")).status).toBe(200)
					expect((yield* get("/v1/models/claude-sonnet-5-5")).status).toBe(404)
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
			Effect.provide(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						ANTHROPIC_API_KEY: "sk-anthropic-plan",
						DEEPSEEK_API_KEY: "deepseek-plan",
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
			),
		)
		expect(env).toEqual({
			CHECKFU_CONFIGURED_PROVIDERS: JSON.stringify(["anthropic", "deepseek", "lab"]),
		})
	}),
)
