import { GenerationTask, LiveDoc, defineExtension, hook } from "@earendil-works/pi-durable"
import { withRunningTurnMarked } from "../Providers/FinishedTurnThinking.ts"

/** Tells the provider request which message opened the running turn when a later message was sent into it. */
export const runningTurnExtension = defineExtension({
	name: "checkfu.running-turn",
	hooks: [
		hook(GenerationTask, {
			async beforeRequest({ messages }, api, context) {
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
