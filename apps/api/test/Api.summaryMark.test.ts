import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const TOOL_TURN = "Read the report."

it.each([
	{ what: "is written", refusals: 0, status: "completed", compacted: true },
	{ what: "is written on the second try", refusals: 1, status: "completed", compacted: true },
	{ what: "is refused", refusals: Infinity, status: "failed", compacted: false },
])(
	"says that the turn summarized the conversation only when it did: the summary $what",
	async ({ refusals, status, compacted }) => {
		let full = false
		let summaries = 0
		const world = makePiDurableTestLayer(
			async (model, context) => {
				const text = JSON.stringify(context.messages)
				if (text.includes("You summarize prior conversation history")) {
					return makeAssistantReply(model, null, "What came before.", 100, 10)
				}
				const last = context.messages.at(-1)
				if (last?.role !== "user" || !JSON.stringify(last.content).includes(TOOL_TURN)) {
					return makeAssistantReply(model, null, "ok", 100, 10)
				}
				const reply = makeAssistantReply(model, null, "Reading.", 120_000, 10)
				return {
					...reply,
					stopReason: "toolUse",
					content: [
						...reply.content,
						{ type: "toolCall", id: "call_1", name: "bash", arguments: { command: "cat report" } },
					],
				}
			},
			{
				metered: true,
				mcpTools: [],
				builtinTools: {
					name: "workspace",
					tools: [
						{
							name: "bash",
							description: "Runs a command.",
							parameters: { type: "object", properties: { command: { type: "string" } } },
							replay: "safe",
							execute: () => {
								full = true
								return Promise.resolve({ output: [{ type: "text", text: "The report." }] })
							},
						},
					],
				},
				providerStatus: () => (full && summaries++ < refusals ? 429 : 200),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const call = (method: "GET" | "POST", path: string, body?: unknown) =>
						Effect.gen(function* () {
							const response = yield* sendRequest(fetch, {
								method,
								path,
								headers: AUTH_HEADERS,
								...(body === undefined ? {} : { body }),
							})
							return (yield* Effect.promise(() => response.json())) as {
								readonly id: string
								readonly status: string
							}
						})
					const agent = yield* call("POST", "/v1/agents", {
						name: "Reader",
						model: "gpt-4o-mini",
						tools: [{ type: "agent_toolset" }],
					})
					const session = yield* call("POST", "/v1/sessions", { agent: agent.id })
					const run = (prompt: string) =>
						call("POST", `/v1/sessions/${session.id}/runs`, { prompt, wait: true })
					for (let turn = 1; turn <= 7; turn += 1) {
						expect(yield* run("p".repeat(16_000))).toMatchObject({ status: "completed" })
					}
					expect(yield* run(TOOL_TURN)).toMatchObject({ status })
					expect(
						yield* call(
							"GET",
							`/v1/sessions/${session.id}/events?types=session.status_idle&order=desc&limit=1`,
						),
					).toMatchObject({ data: [{ turn: 8, context: { compacted } }] })
				}).pipe(Effect.scoped, Effect.provide(world.layer)),
			)
		} finally {
			await world.closeAll()
		}
	},
)
