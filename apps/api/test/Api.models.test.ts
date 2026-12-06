import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { BUILTIN_PROVIDERS } from "@checkfu/harnesses/providers"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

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
		{ env: { CHECKFU_API_KEY: TEST_API_KEY, CHECKFU_PROVIDER_CATALOG: catalog } },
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
