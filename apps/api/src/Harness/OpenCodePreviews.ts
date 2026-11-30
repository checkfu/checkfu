import type { OpenCodeHarness, OpenCodeSessionId } from "agents/harness/opencode"
import type { RuntimeResponsePreview, StartRuntimePreview } from "./TurnPreviews.ts"

export const watchOpenCodePreviews = (
	harness: OpenCodeHarness,
	session: OpenCodeSessionId,
	inputMessage: string,
	start: (timestamp: number) => ReturnType<StartRuntimePreview>,
	signal: AbortSignal,
) => {
	const attached = Promise.withResolvers<void>()
	let running = false
	let current: { readonly id: string; readonly response: RuntimeResponsePreview } | undefined
	// The raw SDK provides the delivered input ID and assistant ID without reading message history.
	void harness
		.use(async ({ events }) => {
			for await (const event of events.subscribe({ signal })) {
				if (event.type === "server.connected") {
					attached.resolve()
				}
				const data = event.data
				if (
					signal.aborted ||
					typeof data !== "object" ||
					data === null ||
					!("sessionID" in data) ||
					data.sessionID !== session
				) {
					continue
				}
				if (event.type === "session.inbox.delivered") {
					running = event.data.inboxID === inputMessage
				}
				if (!running) {
					continue
				}
				if (event.type === "session.step.started") {
					const response = start(event.data.started)
					current =
						response === undefined ? undefined : { id: event.data.assistantMessageID, response }
				} else if (
					event.type === "session.text.delta" &&
					current?.id === event.data.assistantMessageID
				) {
					current.response.text(event.data.ordinal, event.data.delta)
				} else if (
					event.type === "session.reasoning.delta" &&
					current?.id === event.data.assistantMessageID
				) {
					current.response.thinking()
				} else if (
					event.type === "session.execution.failed" ||
					event.type === "session.execution.interrupted" ||
					event.type === "session.execution.succeeded"
				) {
					current = undefined
					running = false
				}
			}
		})
		.catch(() => undefined)
		.finally(attached.resolve)
	return attached.promise
}
