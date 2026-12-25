import { GenerationTask, LiveDoc, defineExtension, hook } from "@earendil-works/pi-durable"
import type { Message } from "@earendil-works/pi-ai"
import { withRunningTurnMarked } from "../Providers/FinishedTurnThinking.ts"

/** Whether the last user message may have been sent into the running turn: it follows a tool result. */
const mayHaveJoined = (messages: ReadonlyArray<Message>): boolean =>
	messages
		.slice(0, messages.findLastIndex(({ role }) => role === "user") + 1)
		.findLast(({ role }) => role !== "user" && role !== "system")?.role === "toolResult"

/** Tells the provider request which message opened the running turn when a later message was sent into it. */
export const runningTurnExtension = defineExtension({
	name: "checkfu.running-turn",
	hooks: [
		hook(GenerationTask, {
			async beforeRequest({ messages }, api, context) {
				if (!mayHaveJoined(messages)) {
					return undefined
				}
				const first = (await api.snapshot(LiveDoc, api.conversationId, context))?.run?.first
				const entry = first === undefined ? undefined : await api.entry(first, context)
				const opened = entry?.model?.find(({ role }) => role === "user")
				const marked =
					opened === undefined ? undefined : withRunningTurnMarked(messages, opened.timestamp)
				return marked === undefined ? undefined : { messages: marked }
			},
		}),
	],
})
