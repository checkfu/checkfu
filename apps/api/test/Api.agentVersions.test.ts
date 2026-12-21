import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makePiDurableTestLayer,
	makeAssistantReply,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Reply<A> {
	readonly status: number
	readonly body: A
}

it("restores a historical version without changing drafts or pinned sessions", async () => {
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
				type Agent = {
					readonly id: string
					readonly version: number
					readonly name: string
					readonly system: string | null
					readonly updated_at: string
					readonly draft: {
						readonly base_version: number
						readonly changes: { readonly name?: string; readonly system?: string | null }
					} | null
				}
				type Session = { readonly id: string; readonly agent: { readonly version: number } }

				const agent = yield* call<Agent>("POST", "/v1/agents", {
					name: "Writer",
					model: "gpt-4o-mini",
					system: "Be brief.",
				})
				expect(agent.status).toBe(201)
				expect(agent.body.draft).toBeNull()
				const path = `/v1/agents/${agent.body.id}`
				const env = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
					name: "Env",
				})
				const session = () =>
					call<Session>("POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: env.body.id,
					})

				const changed = yield* call<Agent>("POST", path, {
					name: "Editor",
					system: null,
					description: "new",
					metadata: { role: "edit" },
				})
				expect(changed.body.version).toBe(2)
				const pinned = yield* session()
				expect(pinned.body.agent.version).toBe(2)
				yield* call<Agent>("POST", path, { target: "draft", name: "Pending" })
				const rollback = (version: number, to_version: number) =>
					call<Agent>("POST", path + "/rollback", { version, to_version })
				const restored = yield* rollback(2, 1)
				expect(restored.status).toBe(200)
				expect(restored.body).toMatchObject({
					id: agent.body.id,
					name: "Writer",
					version: 3,
					system: "Be brief.",
					description: null,
					metadata: {},
					draft: { changes: { name: "Pending" } },
				})
				expect((yield* rollback(2, 1)).status).toBe(409)
				expect((yield* rollback(3, 3)).status).toBe(400)
				expect((yield* rollback(3, 4)).status).toBe(404)
				expect((yield* call("POST", path + "/rollback", { to_version: 1 })).status).toBe(400)
				expect(
					(yield* call<Session>("GET", "/v1/sessions/" + pinned.body.id)).body.agent.version,
				).toBe(2)
				expect((yield* session()).body.agent.version).toBe(3)
				expect((yield* call<Agent>("GET", path + "?version=2")).body.name).toBe("Editor")
				expect((yield* rollback(3, 2)).body).toMatchObject({
					version: 4,
					name: "Editor",
					system: null,
					description: "new",
					metadata: { role: "edit" },
				})
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})
