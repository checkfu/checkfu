import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import type * as Layer from "effect/Layer"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { makeVaultsTestLayer } from "./helpers/VaultsHarness.ts"

interface Created {
	readonly id: string
}

const world = () => {
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "unused", 1, 1),
		{ vaults: makeVaultsTestLayer({}).layer },
	)
	const run = async <A, E>(
		body: (
			call: (
				method: string,
				path: string,
				payload?: unknown,
			) => Effect.Effect<{ readonly status: number; readonly body: unknown }>,
		) => Effect.Effect<A, E, Layer.Success<typeof base.layer>>,
	): Promise<A> => {
		try {
			return await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					return yield* body((method, path, payload) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(payload === undefined ? {} : { body: payload }),
							})
							const text = yield* Effect.promise(() => res.text())
							return { status: res.status, body: text.length === 0 ? null : JSON.parse(text) }
						}),
					)
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	}
	return { run }
}

describe("Sessions by vault", () => {
	it("lists the sessions created with a vault in vault_ids", async () => {
		await world().run((call) =>
			Effect.gen(function* () {
				const created = (path: string, payload: unknown) =>
					Effect.map(call("POST", path, payload), (res) => {
						expect(res.status).toBe(201)
						return (res.body as Created).id
					})
				const agent = yield* created("/v1/agents", { name: "Helper", model: "gpt-4o-mini" })
				const environment_id = yield* created("/v1/environments", { name: "Build" })
				const alice = yield* created("/v1/vaults", {
					display_name: "Alice",
					metadata: { external_user_id: "user_alice" },
				})
				const bob = yield* created("/v1/vaults", { display_name: "Bob" })
				const open = (vault_ids?: ReadonlyArray<string>) =>
					created("/v1/sessions", {
						agent,
						environment_id,
						...(vault_ids === undefined ? {} : { vault_ids }),
					})
				const first = yield* open([alice])
				const both = yield* open([bob, alice])
				const other = yield* open([bob])
				const none = yield* open()
				const listed = (query: string) =>
					Effect.map(call("GET", `/v1/sessions${query}`), (res) => {
						expect(res.status).toBe(200)
						return (res.body as { readonly data: ReadonlyArray<Created> }).data.map(({ id }) => id)
					})
				expect(yield* listed(`?vault_id=${alice}&order=asc`)).toEqual([first, both])
				expect(yield* listed(`?vault_id=${bob}&order=asc`)).toEqual([both, other])
				expect(yield* listed("?vault_id=vlt_absent")).toEqual([])
				expect(yield* listed("?order=asc")).toEqual([first, both, other, none])
				const fork = yield* created(`/v1/sessions/${first}/fork`, {})
				expect(yield* listed(`?vault_id=${alice}&order=asc`)).toEqual([first, both, fork])
				expect((yield* call("GET", "/v1/sessions?vault_id=a/b")).status).toBe(400)
			}),
		)
	})
})
