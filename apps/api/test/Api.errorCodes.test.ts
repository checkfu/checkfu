import { ERROR_CODES } from "@checkfu/sdk"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

// A client tells an unknown route, a missing or archived resource and an unsaved workspace path
// apart by the answer's code, never by its English message.

interface ErrorBody {
	readonly error: {
		readonly type: string
		readonly message: string
		readonly code?: string
		readonly resource_id?: string
	}
}

describe("error codes a client branches on", () => {
	it("names an unknown route, a missing resource, an archived resource and an unsaved workspace path", async () => {
		const base = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "unused", 1, 1),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const call = (method: string, path: string, body?: unknown) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							})
							return {
								status: res.status,
								body: (yield* Effect.promise(() => res.json())) as ErrorBody,
							}
						})

					const route = yield* call("GET", "/v1/nope")
					expect([route.status, route.body.error.code]).toEqual([404, ERROR_CODES.routeNotFound])
					expect(route.body.error.message).toBe("Route GET /v1/nope not found.")
					const method = yield* call("PATCH", "/v1/agents/agent_1", {})
					expect([method.status, method.body.error.code]).toEqual([404, ERROR_CODES.routeNotFound])
					expect(method.body.error.message).toBe(
						"Route PATCH /v1/agents/agent_1 not found. This path takes GET, POST.",
					)

					const missing = yield* call("GET", "/v1/agents/agent_doesnotexist")
					expect(missing.status).toBe(404)
					expect(missing.body.error).toMatchObject({
						code: ERROR_CODES.resourceNotFound,
						resource_id: "agent_doesnotexist",
					})

					const agent = (yield* call("POST", "/v1/agents", { name: "Agent", model: "gpt-4o-mini" }))
						.body as unknown as { readonly id: string }
					const environment = (yield* call("POST", "/v1/environments", { name: "Env" }))
						.body as unknown as { readonly id: string }
					const session = (yield* call("POST", "/v1/sessions", {
						agent: agent.id,
						environment_id: environment.id,
					})).body as unknown as { readonly id: string }
					const unsaved = yield* call(
						"GET",
						`/v1/sessions/${session.id}/workspace/files?path=/workspace`,
					)
					expect([unsaved.status, unsaved.body.error.code]).toEqual([
						404,
						ERROR_CODES.workspacePathNotSaved,
					])

					expect((yield* call("POST", `/v1/sessions/${session.id}/archive`)).status).toBe(200)
					const endedSession = {
						status: 409,
						body: {
							error: {
								code: ERROR_CODES.resourceArchived,
								resource_id: session.id,
								message: `Session ${session.id} is archived. Create a new session to go on.`,
							},
						},
					}
					expect(
						yield* call("POST", `/v1/sessions/${session.id}/events`, {
							events: [{ type: "user.message", content: [{ type: "text", text: "Hello" }] }],
						}),
					).toMatchObject(endedSession)
					expect(
						yield* call("POST", `/v1/sessions/${session.id}`, { title: "Renamed" }),
					).toMatchObject(endedSession)

					const failed = (yield* call("POST", "/v1/sessions", {
						agent: agent.id,
						environment_id: environment.id,
					})).body as unknown as { readonly id: string }
					base.sessionClient.storeFor(failed.id).applyAction({ type: "archive" })
					const terminated = yield* call("POST", `/v1/sessions/${failed.id}`, { title: "Renamed" })
					expect(terminated.status).toBe(409)
					expect(terminated.body.error.message).toBe(
						`Session ${failed.id} is terminated. Create a new session to go on.`,
					)

					expect((yield* call("POST", `/v1/agents/${agent.id}/archive`)).status).toBe(200)
					const archived = yield* call("POST", `/v1/agents/${agent.id}`, {
						version: 1,
						name: "Renamed",
					})
					expect(archived.status).toBe(409)
					expect(archived.body.error).toMatchObject({
						code: ERROR_CODES.resourceArchived,
						resource_id: agent.id,
					})
					const sessionOnArchived = yield* call("POST", "/v1/sessions", {
						agent: agent.id,
						environment_id: environment.id,
					})
					expect(sessionOnArchived.status).toBe(409)
					expect(sessionOnArchived.body.error).toMatchObject({
						code: ERROR_CODES.resourceArchived,
						resource_id: agent.id,
					})
				}).pipe(Effect.scoped, Effect.provide(base.layer)),
			)
		} finally {
			await base.closeAll()
		}
	})
})
