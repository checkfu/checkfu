import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface InteractionJson {
	readonly id: string
	readonly type: "session_interaction"
	readonly session_id: string
	readonly kind: "approve" | "ask_user" | "request_secret" | "request_handoff"
	readonly status: "pending" | "resolved" | "expired" | "cancelled"
	readonly title: string
	readonly prompt: string | null
	readonly questions: ReadonlyArray<{ readonly id: string; readonly prompt: string }>
	readonly payload: Readonly<Record<string, string | boolean | number | null>>
	readonly resolution: Readonly<Record<string, string | boolean | number | null>> | null
	readonly actor: { readonly id: string; readonly name?: string; readonly kind?: string } | null
	readonly resolved_by: {
		readonly id: string
		readonly name?: string
		readonly kind?: string
	} | null
}

const makeWorld = () => {
	const harness = makePiDurableTestLayer(async (model, context) => {
		const lastUserText = extractLastUserText(context) ?? ""
		return makeAssistantReply(model, null, `Ack: ${lastUserText}`, 3, 5)
	})
	const run = async <A, E>(
		body: (ctx: {
			readonly apiFetch: Effect.Success<typeof makeApiHandler>["fetch"]
			readonly call: (
				method: string,
				path: string,
				payload?: unknown,
			) => Effect.Effect<{ readonly status: number; readonly body: unknown }>
		}) => Effect.Effect<A, E>,
	): Promise<A> => {
		try {
			return await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					return yield* body({
						apiFetch,
						call: (method, path, payload) =>
							Effect.gen(function* () {
								const res = yield* sendRequest(apiFetch, {
									method,
									path,
									headers: AUTH_HEADERS,
									...(payload === undefined ? {} : { body: payload }),
								})
								return {
									status: res.status,
									body: res.status === 204 ? null : yield* Effect.promise(() => res.json()),
								}
							}),
					})
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	}
	return { run }
}

describe("Unified session interactions and cross-session inbox", () => {
	it("creates an interaction, projects it into /v1/interactions and ?needs_input=true, and resolves atomically first-writer-wins", async () => {
		const world = makeWorld()
		await world.run(({ apiFetch, call }) =>
			Effect.gen(function* () {
				const sessionA = yield* createIdleSession(apiFetch, "Session A")
				const sessionB = yield* createIdleSession(apiFetch, "Session B")

				const created = yield* call("POST", `/v1/sessions/${sessionA.id}/interactions`, {
					kind: "ask_user",
					title: "Confirm deployment target",
					prompt: "Which region should receive the rollout?",
					questions: [
						{
							id: "region",
							prompt: "Target region",
							options: ["us-east", "eu-west"],
							allow_freeform: false,
						},
					],
					actor: { id: "agnt_1", name: "Release Bot", kind: "agent" },
				})
				expect(created.status).toBe(201)
				const interaction = created.body as InteractionJson
				expect(interaction.type).toBe("session_interaction")
				expect(interaction.status).toBe("pending")
				expect(interaction.kind).toBe("ask_user")
				expect(interaction.actor?.id).toBe("agnt_1")

				const inbox = yield* call("GET", "/v1/interactions?status=pending")
				expect(inbox.status).toBe(200)
				const inboxData = (inbox.body as { readonly data: ReadonlyArray<InteractionJson> }).data
				expect(inboxData.map((item) => item.id)).toContain(interaction.id)

				const needingInput = yield* call("GET", "/v1/sessions?needs_input=true")
				expect(needingInput.status).toBe(200)
				const needingIds = (
					needingInput.body as { readonly data: ReadonlyArray<{ readonly id: string }> }
				).data.map((s) => s.id)
				expect(needingIds).toContain(sessionA.id)
				expect(needingIds).not.toContain(sessionB.id)

				const firstResolve = yield* call(
					"POST",
					`/v1/sessions/${sessionA.id}/interactions/${interaction.id}/resolve`,
					{
						resolution: { region: "us-east" },
						actor: { id: "user_alice", name: "Alice", kind: "user" },
					},
				)
				expect(firstResolve.status).toBe(200)
				const resolved = firstResolve.body as InteractionJson
				expect(resolved.status).toBe("resolved")
				expect(resolved.resolution).toEqual({ region: "us-east" })
				expect(resolved.resolved_by?.id).toBe("user_alice")

				const secondResolve = yield* call(
					"POST",
					`/v1/sessions/${sessionA.id}/interactions/${interaction.id}/resolve`,
					{
						resolution: { region: "eu-west" },
						actor: { id: "user_bob", name: "Bob", kind: "user" },
					},
				)
				expect(secondResolve.status).toBe(409)
				expect(
					(secondResolve.body as { readonly error?: { readonly code?: string } }).error?.code,
				).toBe("interaction_already_resolved")

				const afterInbox = yield* call("GET", "/v1/interactions?status=pending")
				expect(afterInbox.status).toBe(200)
				expect((afterInbox.body as { readonly data: ReadonlyArray<InteractionJson> }).data).toEqual(
					[],
				)

				const needingAfter = yield* call("GET", "/v1/sessions?needs_input=true")
				expect(needingAfter.status).toBe(200)
				expect(
					(needingAfter.body as { readonly data: ReadonlyArray<{ readonly id: string }> }).data,
				).toEqual([])
			}),
		)
	})

	it("preserves optional actor attribution on user.message events", async () => {
		const world = makeWorld()
		await world.run(({ apiFetch, call }) =>
			Effect.gen(function* () {
				const session = yield* createIdleSession(apiFetch, "Actor Attribution")
				const sent = yield* call("POST", `/v1/sessions/${session.id}/events`, {
					events: [
						{
							type: "user.message",
							content: [{ type: "text", text: "Hello from Alice" }],
							actor: { id: "usr_alice", name: "Alice", kind: "user" },
						},
					],
				})
				expect(sent.status).toBe(200)
				const receipt = (
					sent.body as {
						readonly data: ReadonlyArray<{
							readonly type: string
							readonly actor?: { readonly id: string; readonly name?: string }
						}>
					}
				).data[0]
				expect(receipt?.type).toBe("user.message")
				expect(receipt?.actor?.id).toBe("usr_alice")
				expect(receipt?.actor?.name).toBe("Alice")
			}),
		)
	})
})
