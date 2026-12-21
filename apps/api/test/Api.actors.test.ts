import type { AssistantMessage, TranscriptContext } from "@earendil-works/pi-ai"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

type ApiFetch = Parameters<typeof sendRequest>[0]

interface Event {
	readonly id: string
	readonly type: string
	readonly actor?: string
	readonly stop_reason?: { readonly type: string }
}

interface Run {
	readonly turn: number
	readonly status: string
	readonly actor: string | null
}

const call = <A>(apiFetch: ApiFetch, method: "GET" | "POST", path: string, body?: unknown) =>
	Effect.gen(function* () {
		const res = yield* sendRequest(apiFetch, {
			method,
			path,
			headers: AUTH_HEADERS,
			...(body === undefined ? {} : { body }),
		})
		return { status: res.status, body: (yield* Effect.promise(() => res.json())) as A }
	})

const QUESTION = {
	question: "Which region?",
	options: [
		{ label: "Europe", value: "eu" },
		{ label: "Asia", value: "asia" },
	],
}

const answered = (context: TranscriptContext): boolean =>
	context.messages.some((message) => message.role === "toolResult")

describe("actors", () => {
	it("records the actor on a message and its run, and refuses another person's answer to its question (KIR-882)", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			(model, context) => {
				const first = context.messages.findLast((message) => message.role === "user")
				const asks =
					!answered(context) &&
					first?.role === "user" &&
					JSON.stringify(first.content).includes("Pick")
				if (!asks) {
					return Promise.resolve(makeAssistantReply(model, null, "Done", 3, 2))
				}
				const asking: AssistantMessage = {
					...makeAssistantReply(model, null, "", 3, 2),
					content: [{ type: "toolCall", id: "ask-1", name: "ask_user", arguments: QUESTION }],
					stopReason: "toolUse",
				}
				return Promise.resolve(asking)
			},
			{ mcpTools: [] },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Picker",
						model: "gpt-4o-mini",
						tools: [{ type: "agent_toolset", configs: [{ name: "ask_user", enabled: true }] }],
					})
					const env = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/environments", {
						name: "Env",
					})
					const session = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: env.body.id,
						initial_events: [
							{ type: "user.message", content: [{ type: "text", text: "Hello" }], actor: "carol" },
						],
					})
					const id = session.body.id
					const events = () =>
						Effect.map(
							call<{ readonly data: ReadonlyArray<Event> }>(
								apiFetch,
								"GET",
								`/v1/sessions/${id}/events`,
							),
							({ body }) => body.data,
						)
					const runs = () =>
						Effect.map(
							call<{ readonly data: ReadonlyArray<Run> }>(
								apiFetch,
								"GET",
								`/v1/sessions/${id}/runs?order=asc`,
							),
							({ body }) => body.data,
						)
					const settled = (turn: number) =>
						runs().pipe(
							Effect.repeat({
								until: (all) =>
									all.some(
										(run) =>
											run.turn === turn && run.status !== "running" && run.status !== "queued",
									),
								schedule: Schedule.spaced("20 millis"),
								times: 200,
							}),
						)
					const send = (event: unknown) =>
						call<unknown>(apiFetch, "POST", `/v1/sessions/${id}/events`, { events: [event] })

					expect((yield* settled(1))[0]?.actor).toBe("carol")

					const run = yield* call<Run>(apiFetch, "POST", `/v1/sessions/${id}/runs`, {
						prompt: "Again",
						actor: "dave",
						wait: true,
					})
					expect(run.body).toMatchObject({ turn: 2, actor: "dave" })

					yield* send({ type: "user.message", content: [{ type: "text", text: "Plain" }] })
					expect((yield* settled(3))[2]?.actor).toBeNull()

					yield* send({
						type: "user.message",
						content: [{ type: "text", text: "Pick a region" }],
						actor: "alice",
					})
					const paused = yield* events().pipe(
						Effect.repeat({
							until: (all) => all.some((event) => event.stop_reason?.type === "requires_action"),
							schedule: Schedule.spaced("20 millis"),
							times: 200,
						}),
					)
					expect(paused.findLast((event) => event.type === "user.message")?.actor).toBe("alice")
					const asked = paused.find((event) => event.type === "agent.custom_tool_use")
					expect((yield* runs())[3]).toMatchObject({ status: "requires_action", actor: "alice" })

					const answer = { type: "user.answer", question_id: asked?.id, selection: ["eu"] }
					const refused = yield* send({ ...answer, actor: "bob" })
					expect(refused).toMatchObject({
						status: 403,
						body: {
							error: {
								type: "permission_error",
								message:
									"events[0] answers for bob, but the turn waiting for it was started for another person.",
							},
						},
					})
					expect((yield* send({ ...answer, actor: "alice" })).status).toBe(200)
					expect((yield* settled(4))[3]?.actor).toBe("alice")

					yield* (yield* SessionClient).forSession(id).flushTenantOutbox()
					const byActor = yield* call<{
						readonly data: ReadonlyArray<{ readonly turn: number; readonly actor: string | null }>
						readonly groups: ReadonlyArray<{ readonly key: string | null; readonly runs: number }>
					}>(apiFetch, "GET", "/v1/runs?group_by=actor")
					expect(byActor.body.data.map(({ turn, actor }) => [turn, actor])).toEqual([
						[4, "alice"],
						[3, null],
						[2, "dave"],
						[1, "carol"],
					])
					expect(
						byActor.body.groups
							.map(({ key, runs }) => `${key ?? ""}:${runs}`)
							.toSorted((a, b) => a.localeCompare(b)),
					).toEqual([":1", "alice:1", "carol:1", "dave:1"])
					interface People {
						readonly data: ReadonlyArray<{
							readonly actor: string
							readonly runs: number
							readonly first_seen_at: string
							readonly last_seen_at: string
						}>
						readonly next_page: string | null
					}
					const firstPage = yield* call<People>(apiFetch, "GET", "/v1/people?limit=2")
					expect(firstPage.status).toBe(200)
					expect(firstPage.body.data.map(({ actor, runs }) => [actor, runs])).toEqual([
						["alice", 1],
						["carol", 1],
					])
					for (const person of firstPage.body.data) {
						expect(person.first_seen_at).toEqual(expect.any(String))
						expect(person.last_seen_at).toBe(person.first_seen_at)
					}
					const lastPage = yield* call<People>(
						apiFetch,
						"GET",
						`/v1/people?page=${firstPage.body.next_page}`,
					)
					expect(lastPage.body).toMatchObject({
						data: [{ actor: "dave", runs: 1 }],
						next_page: null,
					})
					expect((yield* call(apiFetch, "GET", "/v1/people?page=!")).status).toBe(400)
					const alices = yield* call<{ readonly data: ReadonlyArray<{ readonly turn: number }> }>(
						apiFetch,
						"GET",
						"/v1/runs?actor=alice",
					)
					expect(alices.body.data.map(({ turn }) => turn)).toEqual([4])
					const sessions = yield* call(apiFetch, "GET", "/v1/sessions?actor=alice")
					expect(sessions.status).toBe(400)
					expect(JSON.stringify(sessions.body)).toContain("/v1/runs?actor")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("tells the turn's tool servers whom it is for, so the caller token can name them (KIR-882)", async () => {
		const harness = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "Done", 3, 2),
			{ mcpTools: [{ server: "docs", name: "lookup", run: () => "found" }] },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Reader",
						model: "gpt-4o-mini",
						mcp_servers: [{ type: "url", name: "docs", url: "https://docs.mcp.example/mcp" }],
					})
					const env = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/environments", {
						name: "Env",
					})
					const session = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: env.body.id,
					})
					const run = yield* call<Run>(apiFetch, "POST", `/v1/sessions/${session.body.id}/runs`, {
						prompt: "Look it up",
						actor: "alice",
						wait: true,
					})
					expect(run.body.actor).toBe("alice")
					expect(harness.requests.find((request) => request.turn === 1)?.mcp?.caller).toEqual({
						workspace_id: expect.any(String),
						agent_id: agent.body.id,
						actor: "alice",
					})
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	})
})
