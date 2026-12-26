import { AgentDraftChanges, AutomationDraftDocument } from "@checkfu/sdk/Api"
import { AgentName, ArtifactName, hasNoControlCharacters } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type Json = string | number | { readonly [key: string]: Json } | ReadonlyArray<Json>

const withApi = async <A, E>(
	run: (
		call: (
			method: "GET" | "POST" | "PUT",
			path: string,
			body?: Json,
		) => Effect.Effect<readonly [number, string | undefined]>,
	) => Effect.Effect<A, E>,
) => {
	const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 4, 2),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				yield* run((method, path, body) =>
					Effect.gen(function* () {
						const res = yield* sendRequest(apiFetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						if (res.headers.get("content-type")?.startsWith("application/x-ndjson")) {
							expect(yield* Effect.promise(() => res.text())).toBe("")
							return [res.status, undefined] as const
						}
						const answer = (yield* Effect.promise(() => res.json())) as {
							readonly error?: { readonly message: string }
						}
						return [res.status, answer.error?.message] as const
					}).pipe(Effect.orDie),
				)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}

const refusedName = (field: string) =>
	`Expected a name without line breaks or other control characters\n  at ${field}`

describe("control characters in names", () => {
	it("are refused in a new or changed name of every named resource", () =>
		withApi((call) =>
			Effect.gen(function* () {
				const cases: ReadonlyArray<
					readonly ["POST" | "PUT", string, string, (name: string) => Json]
				> = [
					["POST", "/v1/agents", "name", (name) => ({ name, model: "fake/fake-1" })],
					["POST", "/v1/agents/agent_missing", "name", (name) => ({ version: 1, name })],
					["POST", "/v1/environments", "name", (name) => ({ name })],
					["POST", "/v1/environments/env_missing", "name", (name) => ({ name })],
					["POST", "/v1/memory_stores", "name", (name) => ({ name })],
					["POST", "/v1/memory_stores/memstore_missing", "name", (name) => ({ name })],
					["POST", "/v1/automations", "name", (name) => ({ name, start: "a", nodes: {} })],
					["POST", "/v1/automations/auto_missing", "name", (name) => ({ name })],
					["POST", "/v1/workspaces", "name", (name) => ({ name })],
					["POST", "/v1/workspaces/ws_missing", "name", (name) => ({ name })],
					["POST", "/v1/api_keys", "name", (name) => ({ name })],
					["POST", "/v1/budgets/budget_missing", "name", (name) => ({ name })],
					["POST", "/v1/artifacts", "name", (name) => ({ name })],
					["POST", "/v1/eval_sets/evset_000000000000000000000000", "name", (name) => ({ name })],
					["POST", "/v1/vaults", "display_name", (display_name) => ({ display_name })],
				]
				for (const [method, path, field, body] of cases) {
					for (const name of ["a\nb", "a\0b", "a\u0085b"]) {
						const [status, message] = yield* call(method, path, body(name))
						expect([path, status, message]).toEqual([path, 400, refusedName(field)])
					}
				}
				expect((yield* call("POST", "/v1/environments", { name: "Büro 1 – 東京 🗼" }))[0]).toBe(201)
			}),
		))

	it("leave a stored name readable", () => {
		const name = "a\nb"
		expect(Schema.is(AgentName)(name)).toBe(true)
		expect(Schema.is(ArtifactName)(name)).toBe(true)
		expect(Schema.is(AgentDraftChanges)({ name })).toBe(true)
		expect(Schema.is(AutomationDraftDocument.fields.name)(name)).toBe(true)
		expect(Schema.is(Schema.String.check(hasNoControlCharacters))(name)).toBe(false)
	})
})

describe("times a list is filtered by", () => {
	const time = "an RFC 3339 time with a time zone, such as 2026-12-18T00:00:00Z"
	const filters = [
		["/v1/audit", "from"],
		["/v1/audit", "to"],
		["/v1/audit/export", "from"],
		["/v1/runs", "from"],
		["/v1/runs", "to"],
		["/v1/activity", "to"],
		["/v1/activity/export", "to"],
		["/v1/automation_runs", "created_at[gte]"],
		["/v1/sessions", "created_at[lt]"],
		["/v1/sessions/sess_missing/events", "created_at[gt]"],
		["/v1/usage", "from"],
		["/v1/usage/series", "to"],
	] as const

	it("take the documented forms and refuse the rest by naming them", () =>
		withApi((call) =>
			Effect.gen(function* () {
				for (const [path, name] of filters) {
					const takesDates = path !== "/v1/sessions"
					const expected = takesDates ? `${time}, or a date, such as 2026-12-18` : time
					const ask = (value: string) => call("GET", `${path}?${name}=${encodeURIComponent(value)}`)
					for (const value of ["1.5", "0", "-1", "1766016000000", "2026", "2026-12-18T00:00:00"]) {
						const [status, message] = yield* ask(value)
						expect([path, value, status, message]).toEqual([
							path,
							value,
							400,
							`Expected ${expected}\n  at ${name.includes("[") ? `["${name}"]` : name}`,
						])
					}
					const [missingDay, message] = yield* ask("2026-02-30T00:00:00Z")
					expect([path, missingDay, message]).toEqual([
						path,
						400,
						expect.stringContaining("on a day that exists"),
					])
					const found = path.includes("missing") ? 404 : 200
					for (const value of [
						"2026-12-18T00:00:00Z",
						"2026-12-18T00:00:00.123+00:00",
						"2026-12-18T09:30:00-05:00",
					]) {
						expect([path, value, (yield* ask(value))[0]]).toEqual([path, value, found])
					}
					expect([path, (yield* ask("2026-12-18"))[0]]).toEqual([path, takesDates ? found : 400])
				}
			}),
		))
})
