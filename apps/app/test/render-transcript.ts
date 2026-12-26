import { UiSchema } from "effect/ui"
import type { JsonSession, JsonSessionEvent, SessionMessagePreview } from "@checkfu/sdk/client"
import { Html, HtmlServer } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { SessionTranscript } from "../src/pages/SessionTranscript.ts"
import { toolCallsOf } from "../src/tool-calls.ts"
import type { ToolCalls } from "../src/tool-calls.ts"

const Message = UiSchema.TaggedEnum({ Answer: {} })

export const renderTranscript = async (
	events: ReadonlyArray<JsonSessionEvent>,
	options: {
		readonly preview?: SessionMessagePreview | null
		readonly calls?: ToolCalls
		readonly answers?: boolean
		readonly accounts?: JsonSession["mcp_server_credentials"]
	} = {},
) => {
	const Transcript = Html.component({
		name: "TranscriptFixture",
		props: Schema.Null,
		model: Schema.Null,
		message: Message,
	}).make({
		init: () => null,
		update: { Answer: () => null },
		view: (h) =>
			SessionTranscript(
				h,
				events,
				options.preview ?? null,
				options.calls ?? toolCallsOf(events),
				() =>
					options.answers === true
						? {
								draft: "",
								failed: false,
								disabled: false,
								error: null,
								selection: [],
								fields: {},
								edited: () => Message.Answer(),
								send: () => Message.Answer(),
							}
						: undefined,
				null,
				undefined,
				options.accounts === undefined
					? undefined
					: {
							sessionId: "sesn_1",
							selected: null,
							locatingRequest: false,
							focusSelection: false,
							mcpAccounts: options.accounts,
							select: () => Message.Answer(),
							loadEarlier: Message.Answer(),
							hasEarlier: false,
							canLoadEarlier: false,
							loadingEarlier: false,
						},
			),
	})
	// This fixture asserts the resolved tool card, including its lazy module.
	return (
		await Effect.runPromise(HtmlServer.renderToHtml(Transcript, null, { budget: "5 seconds" }))
	).html
}
