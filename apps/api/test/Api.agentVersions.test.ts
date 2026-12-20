import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Reply<A> {
	readonly status: number
	readonly body: A
}

interface Agent {
	readonly id: string
	readonly version: number
	readonly name: string
	readonly system: string | null
	readonly description: string | null
	readonly metadata: Readonly<Record<string, string>>
	readonly updated_at: string
}

const configuration = ({ version: _version, updated_at: _updatedAt, ...rest }: Agent) => rest

it("rolls an agent back to an earlier version as a new version, refuses a stale version, and leaves pinned sessions alone (KIR-877)", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <A>(method: string, path: string, body?: unknown) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				const created = yield* call<Agent>("POST", "/v1/agents", {
					name: "Reviewer",
					model: "gpt-4o-mini",
					system: "Review the change.",
					description: "First cut",
				})
				expect(created.status).toBe(201)
				const id = created.body.id
				const second = yield* call<Agent>("POST", `/v1/agents/${id}`, {
					system: "Review the change and its tests.",
				})
				expect(second.body.version).toBe(2)
				const env = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
					name: "Env",
				})
				const pinned = yield* call<{ readonly id: string }>("POST", "/v1/sessions", {
					agent: { type: "agent", id, version: 2 },
					environment_id: env.body.id,
				})
				expect(pinned.status).toBe(201)
				const third = yield* call<Agent>("POST", `/v1/agents/${id}`, {
					name: "Strict reviewer",
					description: null,
					metadata: { team: "platform" },
				})
				expect(third.body.version).toBe(3)

				const stale = yield* call<Agent>("POST", `/v1/agents/${id}/rollback`, {
					to_version: 1,
					version: 2,
				})
				expect(stale.status).toBe(409)
				const missing = yield* call<Agent>("POST", `/v1/agents/${id}/rollback`, {
					to_version: 9,
					version: 3,
				})
				expect(missing.status).toBe(404)

				const rolled = yield* call<Agent>("POST", `/v1/agents/${id}/rollback`, {
					to_version: 1,
					version: 3,
				})
				expect(rolled.status).toBe(200)
				expect(rolled.body.version).toBe(4)
				const first = yield* call<Agent>("GET", `/v1/agents/${id}?version=1`)
				const saved = configuration(rolled.body)
				expect(saved).toEqual(configuration(first.body))
				expect(saved).toMatchObject({
					name: "Reviewer",
					system: "Review the change.",
					description: "First cut",
				})

				const again = yield* call<Agent>("POST", `/v1/agents/${id}/rollback`, {
					to_version: 1,
					version: 4,
				})
				expect(again.body.version).toBe(4)

				const session = yield* call<{ readonly agent: { readonly version: number } }>(
					"GET",
					`/v1/sessions/${pinned.body.id}`,
				)
				expect(session.body.agent.version).toBe(2)
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})
