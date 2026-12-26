import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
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

it("lists and streams a system message and a tool result at their documented length in any script", async () => {
	const { layer, closeAll } = makePiDurableTestLayer(
		async (model, context) => {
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
				const listed = yield* call("GET", `/v1/sessions/${id}/events?limit=100`)
				const { data } = (yield* Effect.promise(() => listed.json())) as {
					readonly data: ReadonlyArray<Event>
				}
				for (const events of [data, frames.map((frame) => frame.data as Event)]) {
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
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}, 30_000)
