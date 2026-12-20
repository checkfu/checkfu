import { expect, it } from "@effect/vitest"
import { SessionId } from "@checkfu/domain/Session"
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
	readonly status: string
	readonly archived_at: string | null
	readonly agent: { readonly id: string }
	readonly environment_id: string
	readonly metadata: Readonly<Record<string, string>>
}

it(
	"archives a parent's subagent sessions with it, and keeps the parent link out of a caller's reach",
	{ timeout: 30_000 },
	async () => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Ready", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const call = (method: string, path: string, body?: unknown) =>
						sendRequest(fetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
					const read = (id: string) =>
						Effect.flatMap(call("GET", `/v1/sessions/${id}`), (response) =>
							Effect.promise(() => response.json() as Promise<Session>),
						)
					const parent = yield* read((yield* createIdleSession(fetch)).id)
					const open = (metadata: Readonly<Record<string, string>> = {}) =>
						call("POST", "/v1/sessions", {
							agent: parent.agent.id,
							environment_id: parent.environment_id,
							metadata,
						})
					const childResponse = yield* open({ team: "a" })
					const child = yield* Effect.promise(() => childResponse.json() as Promise<Session>)
					yield* world.sessionClient.service.forSession(SessionId.make(child.id)).patchDetails({
						metadata_json: JSON.stringify({ team: "a", parent_session_id: parent.id }),
					})
					world.sessionClient.storeFor(parent.id).recordSubagentSession(child.id, 1)

					expect((yield* open({ parent_session_id: parent.id })).status).toBe(400)
					expect(
						(yield* call("POST", `/v1/sessions/${child.id}`, {
							metadata: { parent_session_id: "sess_other" },
						})).status,
					).toBe(400)
					expect(
						(yield* call("POST", `/v1/sessions/${child.id}`, {
							metadata: { parent_session_id: null },
						})).status,
					).toBe(400)
					expect((yield* call("POST", `/v1/sessions/${child.id}`, { metadata: null })).status).toBe(
						200,
					)
					expect((yield* read(child.id)).metadata).toEqual({ parent_session_id: parent.id })

					const fork = yield* Effect.flatMap(
						call("POST", `/v1/sessions/${child.id}/fork`, {}),
						(response) => Effect.promise(() => response.json() as Promise<Session>),
					)
					expect(fork.metadata).not.toHaveProperty("parent_session_id")

					expect((yield* call("POST", `/v1/sessions/${parent.id}/archive`)).status).toBe(200)
					expect(yield* read(child.id)).toMatchObject({
						status: "terminated",
						archived_at: expect.any(String),
					})
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)
