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

it("keeps an edit as a draft that no session uses until it is published", async () => {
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

				// A draft changes no version, and a session made meanwhile uses the published one.
				const first = yield* call<Agent>("POST", path, { target: "draft", system: "Be thorough." })
				expect(first.status).toBe(200)
				expect(first.body).toMatchObject({
					version: 1,
					system: "Be brief.",
					updated_at: agent.body.updated_at,
				})
				expect(first.body.draft).toMatchObject({
					base_version: 1,
					changes: { system: "Be thorough." },
				})
				const between = yield* session()
				expect(between.body.agent.version).toBe(1)
				const versions = yield* call<{ readonly data: ReadonlyArray<unknown> }>(
					"GET",
					`${path}/versions`,
				)
				expect(versions.body.data).toHaveLength(1)

				// The draft is read with the agent, and a second save adds to it.
				const second = yield* call<Agent>("POST", path, { target: "draft", name: "Editor" })
				expect(second.body.draft?.changes).toEqual({ name: "Editor", system: "Be thorough." })
				const read = yield* call<Agent>("GET", path)
				expect(read.body.draft?.changes).toEqual({ name: "Editor", system: "Be thorough." })
				expect(read.body).toMatchObject({ name: "Writer", system: "Be brief." })

				// A draft is checked when it is saved, and the saved one stays as it was.
				const refused = yield* call<unknown>("POST", path, {
					target: "draft",
					model: "no-such-model-anywhere",
				})
				expect(refused.status).toBe(400)
				const stale = yield* call<unknown>("POST", path, { target: "draft", version: 9, name: "X" })
				expect(stale.status).toBe(409)
				const unchanged = yield* call<Agent>("GET", path)
				expect(unchanged.body.draft?.changes).toEqual({ name: "Editor", system: "Be thorough." })

				// Publishing makes the draft the next version and clears it.
				const wrongVersion = yield* call<unknown>("POST", `${path}/publish`, { version: 5 })
				expect(wrongVersion.status).toBe(409)
				const published = yield* call<Agent>("POST", `${path}/publish`, { version: 1 })
				expect(published.status).toBe(200)
				expect(published.body).toMatchObject({
					version: 2,
					name: "Editor",
					system: "Be thorough.",
					draft: null,
				})
				const after = yield* session()
				expect(after.body.agent.version).toBe(2)
				const kept = yield* call<Session>("GET", `/v1/sessions/${between.body.id}`)
				expect(kept.body.agent.version).toBe(1)

				// With no draft there is nothing to publish.
				const nothing = yield* call<unknown>("POST", `${path}/publish`, {})
				expect(nothing.status).toBe(409)

				// A draft that changes nothing is cleared by publishing, without a new version.
				yield* call<Agent>("POST", path, { target: "draft", name: "Editor" })
				const same = yield* call<Agent>("POST", `${path}/publish`, {})
				expect(same.body).toMatchObject({ version: 2, draft: null })

				// A published update leaves the draft in place.
				yield* call<Agent>("POST", path, { target: "draft", system: "Draft prompt." })
				const direct = yield* call<Agent>("POST", path, { description: "Edits the text." })
				expect(direct.body.version).toBe(3)
				expect(direct.body.draft?.changes).toEqual({ system: "Draft prompt." })
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})
