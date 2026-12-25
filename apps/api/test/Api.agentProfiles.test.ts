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

it("resolves profile moves for future sessions and runs and guards the generation", async () => {
	const world = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const call = <A>(method: string, path: string, body?: unknown, key?: string) =>
					Effect.flatMap(
						sendRequest(fetch, {
							method,
							path,
							headers:
								key === undefined ? AUTH_HEADERS : { ...AUTH_HEADERS, "idempotency-key": key },
							...(body === undefined ? {} : { body }),
						}),
						(response) =>
							Effect.promise(async (): Promise<Reply<A>> => ({
								status: response.status,
								body: (await response.json()) as A,
							})),
					)
				type Profile = { name: string; version: number; generation: number; follow?: string }
				type Session = { agent: { version: number }; id: string }
				const created = yield* call<{ id: string }>("POST", "/v1/agents", {
					name: "Support",
					model: "gpt-4o-mini",
					system: "Original",
				})
				const id = created.body.id
				const agent = "/v1/agents/" + id
				const path = agent + "/profiles"
				const profile = path + "/stable"
				const ref = { id, type: "agent", profile: "stable" }
				const env = yield* call<{ id: string }>("POST", "/v1/environments", { name: "Test" })
				const input = { agent: ref, environment_id: env.body.id }
				const session = () => call<Session>("POST", "/v1/sessions", input)
				const refusal = (reply: Reply<unknown>) => ({
					status: reply.status,
					message: (reply.body as { error: { message: string } }).error.message,
				})
				const first = yield* call<Profile>("POST", path, { name: "stable", version: 1 })
				expect(first.status).toBe(201)
				expect(first.body).toMatchObject({ name: "stable", version: 1, generation: 1 })
				expect(refusal(yield* call("POST", path, { name: "stable", version: 1 }))).toEqual({
					status: 409,
					message: "The agent already has a profile stable, at generation 1. Move it to change it.",
				})
				expect((yield* call("POST", path, { name: "preview", follow: "latest" })).status).toBe(201)
				const original = yield* call<Session>("POST", "/v1/sessions", input, "session-profile-1")
				expect(original.body.agent.version).toBe(1)
				const automation = yield* call<{ id: string }>("POST", "/v1/automations", {
					...input,
					name: "Watch",
					initial_events: [{ type: "user.message", content: [{ type: "text", text: "Respond" }] }],
				})
				expect(automation.status).toBe(201)
				expect(automation.body).toMatchObject({ agent: { id, profile: "stable", version: 1 } })
				yield* call("POST", agent, { system: "New" })
				expect((yield* session()).body.agent.version).toBe(1)
				expect((yield* call("GET", path + "/preview")).body).toMatchObject({
					version: 2,
					follow: "latest",
					generation: 2,
				})
				expect((yield* call("POST", profile, { generation: 1, version: 2 })).body).toMatchObject({
					generation: 2,
					version: 2,
				})
				expect(refusal(yield* call("POST", profile, { generation: 1, version: 1 }))).toEqual({
					status: 409,
					message:
						"Profile stable is at generation 2, not 1. Read it, then send its current generation.",
				})
				expect(
					refusal(yield* call("POST", path + "/absent", { generation: 1, version: 1 })),
				).toEqual({ status: 409, message: "The agent has no profile absent. Create it first." })
				expect(refusal(yield* call("POST", profile, { generation: 2, version: 9 }))).toEqual({
					status: 404,
					message: "The agent has no version 9.",
				})
				expect(
					(yield* call("POST", profile, { generation: 2, version: 1, follow: "latest" })).status,
				).toBe(400)
				expect(
					(yield* call("POST", "/v1/sessions", { ...input, agent: { ...ref, version: 1 } })).status,
				).toBe(400)
				expect(
					(yield* call("POST", "/v1/sessions", { ...input, agent: { ...ref, profile: "missing" } }))
						.status,
				).toBe(404)
				expect((yield* session()).body.agent.version).toBe(2)
				expect(
					(yield* call<Session>("POST", "/v1/sessions", input, "session-profile-1")).body,
				).toMatchObject({ id: original.body.id, agent: { version: 1 } })
				expect(
					(yield* call(
						"POST",
						"/v1/sessions",
						{ ...input, agent: { ...ref, profile: "preview" } },
						"session-profile-1",
					)).status,
				).toBe(409)
				expect(
					(yield* call<Session>("GET", "/v1/sessions/" + original.body.id)).body.agent.version,
				).toBe(1)
				expect(
					(yield* call<{ data: Array<Profile> }>("GET", path)).body.data.map((p) => p.name),
				).toEqual(["preview", "stable"])
				const run = yield* call("POST", "/v1/automations/" + automation.body.id + "/run")
				expect(run.status).toBe(201)
				const runs = "/v1/automations/" + automation.body.id + "/runs"
				expect((yield* call("GET", runs + "/1")).body).toMatchObject({ agent: { id, version: 2 } })
				expect((yield* call("POST", profile, { generation: 2, version: 1 })).status).toBe(200)
				expect((yield* call("GET", runs + "/1")).body).toMatchObject({ agent: { id, version: 2 } })
			}).pipe(Effect.scoped, Effect.provide(world.layer)),
		)
	} finally {
		await world.closeAll()
	}
})
