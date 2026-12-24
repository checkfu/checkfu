import { sharedHistoryTool } from "../src/Session/SharedHistory.ts"
import { historyExtension } from "@checkfu/pi/pi"
import { conversationName } from "@checkfu/pi/session-protocol"
import { createPiTestRegistry } from "@checkfu/pi/testing/pi"
import type { AssistantMessage, Api, Model, TranscriptContext } from "@earendil-works/pi-ai"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	sendRequest,
	createIdleSession,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
} from "./helpers/ApiHarness.ts"

const textOf = (message: TranscriptContext["messages"][number]): string =>
	typeof message.content === "string"
		? message.content
		: message.content.map((part) => (part.type === "text" ? part.text : "")).join("")

const call = (
	model: Model<Api>,
	id: string,
	name: string,
	args: Readonly<Record<string, string | number>>,
): AssistantMessage => ({
	...makeAssistantReply(model, null, "", 2, 1),
	content: [{ type: "toolCall", id, name, arguments: args }],
	stopReason: "toolUse",
})

describe("history tools", () => {
	it.live(
		"find and read an earlier turn the model's context no longer holds, from the session's log",
		() => {
			let sessionId = ""
			const contexts: Array<string> = []
			const results: Array<string> = []
			const harness = makePiDurableTestLayer(
				async (model, context) => {
					contexts.push(context.messages.map(textOf).join("\n"))
					if (extractLastUserText(context).startsWith("Remember")) {
						return makeAssistantReply(model, null, "Noted: the launch code is PAPAYA-7.", 3, 2)
					}
					const lastUser = context.messages.findLastIndex((message) => message.role === "user")
					const toolResults = context.messages
						.slice(lastUser)
						.filter((message) => message.role === "toolResult")
					if (toolResults.length === 0) {
						return call(model, "call-search", "search_history", { query: "Launch code" })
					}
					if (toolResults.length === 1) {
						return call(model, "call-read", "read_history", { turn: 1 })
					}
					results.push(...toolResults.map(textOf))
					return makeAssistantReply(model, null, "It was PAPAYA-7.", 3, 2)
				},
				{
					registry: () => {
						const registry = createPiTestRegistry()
						const session = () => harness.sessionClient.controllerFor(sessionId)
						registry.install(
							historyExtension({
								search: (input) => Effect.runPromise(session().searchHistory(input)),
								read: (input) => Effect.runPromise(session().readHistory(input)),
							}),
						)
						return registry
					},
				},
			)

			return Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const session = yield* createIdleSession(apiFetch)
				sessionId = session.id
				yield* sendAndSettle(apiFetch, session.id, ["Remember the launch code PAPAYA-7."], 1)
				yield* Effect.promise(() => harness.forgetPiState(conversationName(session.id)))
				yield* sendAndSettle(apiFetch, session.id, ["What was the launch code?"], 2)

				expect(contexts[1]).toContain("What was the launch code?")
				expect(contexts[1]).not.toContain("PAPAYA")
				const [search, read] = results
				expect(search).toContain("[turn 1, event 1, user] Remember the launch code PAPAYA-7.")
				expect(search).toContain("Noted: the launch code is PAPAYA-7.")
				expect(search).toContain("The whole history has been searched.")
				expect(search).not.toContain("What was the launch code?")
				expect(read).toContain("[turn 1, event 1, user]\nRemember the launch code PAPAYA-7.")
				expect(read).toMatch(/\[turn 1, event \d+, agent\]\nNoted: the launch code is PAPAYA-7\./u)
				expect(read).toContain("End of turn 1.")
				const again = yield* harness.sessionClient
					.controllerFor(session.id)
					.searchHistory({ terms: ["papaya"], author: "tool" })
				expect(again.matches).toEqual([])
			}).pipe(Effect.scoped, Effect.provide(harness.layer))
		},
	)
})

it.live("searches and reads only the granted person's earlier member messages", () => {
	let reader = ""
	let source = ""
	let readerTurn = 1
	const seen: Array<string> = []
	const touched = new Set<string>()
	const harness = makePiDurableTestLayer(
		async (model, context) => {
			if (!extractLastUserText(context).startsWith("Recall")) {
				return makeAssistantReply(model, null, "Saved.", 3, 2)
			}
			const messages = context.messages.slice(
				context.messages.findLastIndex((message) => message.role === "user"),
			)
			const results = messages.filter((m) => m.role === "toolResult")
			if (results.length === 0) {
				return call(model, "find" + readerTurn, "history_search", { query: "zebra" })
			}
			if (results.length === 1) {
				return call(model, "read" + readerTurn, "history_read", { session: source, seq: 1 })
			}
			seen.push(...results.map(textOf))
			return makeAssistantReply(model, null, "Done", 3, 2)
		},
		{
			registry: () => {
				const registry = createPiTestRegistry()
				const session = () => harness.sessionClient.controllerFor(reader)
				registry.install(
					historyExtension({
						search: (input) => Effect.runPromise(session().searchHistory(input)),
						read: (input) => Effect.runPromise(session().readHistory(input)),
						shared: (request) =>
							Effect.runPromise(
								sharedHistoryTool(session().historyScope(readerTurn), request, (id, input) => {
									touched.add(id)
									return harness.sessionClient.controllerFor(id).historyPassages(input)
								}),
							),
					}),
				)
				return registry
			},
		},
	)
	return Effect.gen(function* () {
		const { fetch } = yield* makeApiHandler
		const request = (method: string, path: string, body?: unknown) =>
			Effect.gen(function* () {
				const res = yield* sendRequest(fetch, {
					method,
					path,
					headers: AUTH_HEADERS,
					...(body === undefined ? {} : { body }),
				})
				return { status: res.status, body: yield* Effect.promise(() => res.json()) }
			})
		const turn = (id: string, actor: string, prompt: string) =>
			Effect.gen(function* () {
				const result = yield* request("POST", `/v1/sessions/${id}/runs`, {
					actor,
					prompt,
					wait: true,
				})
				expect(result.status, JSON.stringify(result.body)).toBeLessThan(300)
				yield* harness.sessionClient.controllerFor(id).flushTenantOutbox()
			})
		source = (yield* createIdleSession(fetch)).id
		const other = (yield* createIdleSession(fetch)).id
		reader = (yield* createIdleSession(fetch, undefined, {
			tools: [
				{
					type: "agent_toolset",
					configs: [
						{ name: "history_search", enabled: true },
						{ name: "history_read", enabled: true },
					],
				},
			],
		})).id
		yield* turn(source, "alice", "zebra crossing is blue")
		yield* turn(source, "bob", "zebra secret")
		yield* turn(other, "alice", "zebra outside")
		const path = "/v1/history_stores/" + reader
		const config = {
			name: "Notes",
			actor: "alice",
			members: [
				{ type: "session", id: source },
				{ type: "session", id: "sess_absent" },
			],
		}
		expect(yield* request("PUT", path, config)).toMatchObject({ status: 200, body: config })
		const found = yield* request("POST", path + "/search", { query: "zebra" })
		expect(found).toMatchObject({
			status: 200,
			body: {
				matches: [{ session_id: source, seq: 1, text: "zebra crossing is blue" }],
				skipped: ["sess_absent"],
			},
		})
		expect(yield* request("POST", path + "/read", { session_id: other, seq: 1 })).toMatchObject({
			status: 404,
		})
		const secret = (yield* harness.sessionClient.controllerFor(source).readHistory({ turn: 2 }))
			.messages[0]!
		expect(
			yield* request("POST", path + "/read", { session_id: source, seq: secret.seq }),
		).toMatchObject({ status: 404 })
		yield* turn(reader, "alice", "Recall it")
		expect(seen).toHaveLength(2)
		for (const result of seen) {
			expect(result).toContain("zebra crossing is blue")
			expect(result).not.toContain("secret")
		}
		expect([...touched]).toEqual([source])
		seen.length = 0
		touched.clear()
		readerTurn = 2
		yield* turn(reader, "bob", "Recall it again")
		expect(seen).toHaveLength(2)
		expect(touched.size).toBe(0)
		const { agentId } = yield* harness.sessionClient.controllerFor(source).getMeta()
		expect(
			(yield* request("PUT", path, { ...config, members: [{ type: "agent", id: agentId }] }))
				.status,
		).toBe(200)
		expect(yield* request("POST", path + "/read", { session_id: source, seq: 1 })).toMatchObject({
			status: 200,
			body: { text: "zebra crossing is blue" },
		})
		expect(
			yield* request("PUT", path, { ...config, members: [{ type: "agent", id: "agent_absent" }] }),
		).toMatchObject({
			status: 404,
			body: { error: { message: "Agent agent_absent not found.", resource_id: "agent_absent" } },
		})
		expect(yield* request("GET", path)).toMatchObject({
			body: { members: [{ type: "agent", id: agentId }] },
		})
		expect((yield* request("DELETE", path)).status).toBe(200)
		expect((yield* request("POST", path + "/read", { session_id: source, seq: 1 })).status).toBe(
			404,
		)
	}).pipe(Effect.scoped, Effect.provide(harness.layer))
})

it.live("shows the words a search matched, however they are written", () => {
	const harness = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Noted.", 3, 2),
	)
	return Effect.gen(function* () {
		const { fetch } = yield* makeApiHandler
		const { id } = yield* createIdleSession(fetch)
		const post = (method: string, path: string, body: unknown) =>
			Effect.gen(function* () {
				const response = yield* sendRequest(fetch, { method, path, headers: AUTH_HEADERS, body })
				const answer: unknown = yield* Effect.promise(() => response.json())
				expect(response.status, JSON.stringify(answer)).toBeLessThan(300)
				return answer
			})
		yield* post("POST", `/v1/sessions/${id}/runs`, {
			actor: "alice",
			prompt: `${"The day is 한국. ".repeat(60)}We deploy the Café menu, "refund" button and all, on Friday.`,
			wait: true,
		})
		yield* harness.sessionClient.controllerFor(id).flushTenantOutbox()
		const store = `/v1/history_stores/${(yield* createIdleSession(fetch)).id}`
		yield* post("PUT", store, {
			name: "Notes",
			actor: "alice",
			members: [{ type: "session", id }],
		})
		for (const query of ["deploy", "deploying", "cafe", "CAFÉ", "'refunds'", "the button!"]) {
			expect(yield* post("POST", `${store}/search`, { query }), query).toMatchObject({
				matches: [{ text: expect.stringContaining("We deploy the Café menu") }],
			})
			const own = yield* harness.sessionClient
				.controllerFor(id)
				.searchHistory({ terms: query.toLowerCase().split(" ") })
			expect(own.matches[0]?.snippet, query).toContain("We deploy the Café menu")
		}
	}).pipe(Effect.scoped, Effect.provide(harness.layer))
})
