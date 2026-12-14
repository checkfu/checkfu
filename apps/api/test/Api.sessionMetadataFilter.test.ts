import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Session {
	readonly id: string
	readonly agent: { readonly id: string }
	readonly environment_id: string
}

it(
	"lists the sessions whose metadata holds every pair asked for",
	{ timeout: 30_000 },
	async () => {
		const { layer, closeAll } = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Ready", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const json = <A>(response: Response) =>
						Effect.promise(() => response.json()) as Effect.Effect<A>
					const source = yield* createIdleSession(fetch)
					const pinned = yield* json<Session>(
						yield* sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${source.id}`,
							headers: AUTH_HEADERS,
						}),
					)
					const create = (metadata: Readonly<Record<string, string>>) =>
						Effect.flatMap(
							sendRequest(fetch, {
								method: "POST",
								path: "/v1/sessions",
								headers: AUTH_HEADERS,
								body: { agent: pinned.agent.id, environment_id: source.environment_id, metadata },
							}),
							(response) => json<Session>(response),
						)
					const list = (query: string) =>
						sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions?${query}`,
							headers: AUTH_HEADERS,
						})
					const ids = (query: string) =>
						Effect.map(
							Effect.flatMap(list(query), (response) =>
								json<{ readonly data: ReadonlyArray<Session> }>(response),
							),
							({ data }) => data.map(({ id }) => id).toSorted(),
						)

					const acme = yield* create({ customer: "acme", tier: "pro" })
					const acmeFree = yield* create({ customer: "acme", tier: "free" })
					const other = yield* create({ customer: "other", note: "a=b" })

					expect(yield* ids("metadata=customer%3Dacme")).toEqual([acme.id, acmeFree.id].toSorted())
					expect(yield* ids("metadata=customer%3Dacme&metadata=tier%3Dpro")).toEqual([acme.id])
					expect(yield* ids("metadata=note%3Da%3Db")).toEqual([other.id])
					expect(yield* ids("metadata=customer%3Dnobody")).toEqual([])
					expect(yield* ids("metadata=tier%3D")).toEqual([])
					expect((yield* list("metadata=customer")).status).toBe(400)

					expect(
						(yield* sendRequest(fetch, {
							method: "POST",
							path: `/v1/sessions/${acme.id}`,
							headers: AUTH_HEADERS,
							body: { metadata: { tier: "free" } },
						})).status,
					).toBe(200)
					expect(yield* ids("metadata=tier%3Dfree")).toEqual([acme.id, acmeFree.id].toSorted())
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	},
)
