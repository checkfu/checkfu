import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	extractSystemText,
	makeAssistantReply,
	makePiDurableTestLayer,
	readSseUntil,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Event {
	readonly type: string
	readonly content?: ReadonlyArray<{ readonly text: string }>
	readonly truncated?: boolean
}

// Three bytes a character in UTF-8, so both are stored apart from their rows.
const CONTEXT = "漢".repeat(60_000)
const RESULT = "字".repeat(100_000)

it("lists, streams and forks a large system message and tool result in any script", async () => {
	const systems: Array<string> = []
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model, context) => {
			systems.push(extractSystemText(context))
			const reply = makeAssistantReply(model, null, "Done", 1, 1)
			return context.messages.some(({ role }) => role === "toolResult")
				? reply
				: {
						...reply,
						content: [{ type: "toolCall", id: "c1", name: "mcp__docs__read", arguments: {} }],
						stopReason: "toolUse",
					}
		},
		{ mcpTools: [{ server: "docs", name: "read", run: () => RESULT }] },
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
				const made = (path: string, body: unknown) =>
					Effect.gen(function* () {
						const res = yield* call("POST", path, body)
						expect(res.status).toBe(201)
						return (yield* Effect.promise(() => res.json())) as { readonly id: string }
					})
				const agent = yield* made("/v1/agents", {
					name: "Reader",
					model: "gpt-4o-mini",
					mcp_servers: [{ type: "url", name: "docs", url: "https://docs.mcp.example/mcp" }],
					tools: [
						{
							type: "mcp_toolset",
							mcp_server_name: "docs",
							default_config: { permission_policy: { type: "always_allow" } },
						},
					],
				})
				const { id } = yield* made("/v1/sessions", { agent: agent.id })
				const stream = yield* call("GET", `/v1/sessions/${id}/events/stream`)
				const sent = yield* call("POST", `/v1/sessions/${id}/events`, {
					events: [{ type: "system.message", content: [{ type: "text", text: CONTEXT }] }],
				})
				expect(sent.status).toBe(200)
				yield* sendAndSettle(fetch, id, ["Read it"], 1)

				const frames = yield* Effect.promise(() =>
					readSseUntil(stream, (event) => event.type === "session.status_idle"),
				)
				const list = (session: string) =>
					Effect.gen(function* () {
						const res = yield* call("GET", `/v1/sessions/${session}/events?limit=100`)
						const page = yield* Effect.promise(() => res.json())
						return (page as { readonly data: ReadonlyArray<Event> }).data
					})
				const fork = yield* made(`/v1/sessions/${id}/fork`, {})
				expect(systems.map((system) => system.includes(CONTEXT))).toEqual([true, true])
				for (const events of [
					yield* list(id),
					frames.map((frame) => frame.data as Event),
					yield* list(fork.id),
				]) {
					const textOf = (type: string) =>
						events
							.filter((event) => event.type === type)
							.map(({ content, truncated }) => [
								content?.map(({ text }) => text).join(""),
								truncated,
							])
					expect(events.map(({ type }) => type)).not.toContain("session.error")
					expect(textOf("system.message")).toEqual([[CONTEXT, undefined]])
					expect(textOf("agent.mcp_tool_result")).toEqual([[RESULT, undefined]])
				}

				// The fork counts the characters it kept toward the limit of 100,000.
				const add = (length: number) =>
					Effect.map(
						call("POST", `/v1/sessions/${fork.id}/events`, {
							events: [
								{ type: "system.message", content: [{ type: "text", text: "x".repeat(length) }] },
							],
						}),
						({ status }) => status,
					)
				expect(yield* add(39_000)).toBe(200)
				expect(yield* add(2000)).toBe(400)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}, 30_000)
