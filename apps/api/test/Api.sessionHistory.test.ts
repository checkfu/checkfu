import { historyExtension } from "@checkfu/pi/pi"
import { conversationName } from "@checkfu/pi/session-protocol"
import { createPiTestRegistry } from "@checkfu/pi/testing/pi"
import type { AssistantMessage, Api, Model, TranscriptContext } from "@earendil-works/pi-ai"
import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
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
