import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { SignInNewTab } from "../effect-ui/SignInNewTab.ts"

const CopyReply = Component.lazy("CopyReply", () =>
	import("@checkfu/ui/clipboard").then(({ CopyButton }) => CopyButton),
)

const styles = stylex.create({
	panel: {
		display: "grid",
		gap: space.md,
		minWidth: 0,
		backgroundColor: `color-mix(in oklab, ${color.muted} 60%, transparent)`,
		borderRadius: radius.lg,
		padding: space.xl,
	},
	heading: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		gap: space.sm,
	},
	reply: {
		maxInlineSize: "76ch",
		maxBlockSize: "24rem",
		overflowY: "auto",
		overflowWrap: "anywhere",
	},
})
const key = { sessionId: Schema.String, endSeq: Schema.Int }
const Reply = Schema.NullOr(Schema.Struct({ text: Schema.String, truncated: Schema.Boolean }))
const Message = UiSchema.TaggedEnum({ Retry: {} })

class ReadReply extends Query.Service<ReadReply>()("dashboard/ReadRunTaskReply", {
	args: key,
	success: Reply,
	error: CollectionError,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer(({ sessionId, endSeq }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const {
					data: [event],
				} = await apiRequest("sessions.events.list", {
					path: { session_id: sessionId },
					query: { order: "desc", limit: 1, page: String(endSeq), types: ["agent.message"] },
					signal,
				})
				return event?.type === "agent.message"
					? {
							text: event.content.map(({ text }) => text).join(""),
							truncated: event.truncated === true,
						}
					: null
			},
			catch: collectionError,
		}),
	)
}

class ReloadReply extends Command.Service<ReloadReply>()("dashboard/ReloadRunTaskReply", {
	args: key,
	invalidates: (args) => [ReadReply.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const AutomationRunReply = Html.component({
	name: "AutomationRunReply",
	props: Schema.Struct(key),
	model: Schema.Null,
	message: Message,
	restore: false,
	queries: { reply: { query: ReadReply, args: ({ props }) => props, dropPrevious: true } },
})
	.make({
		init: () => null,
		update: { Retry: ($) => $.run(ReloadReply.make($.props)) },
		view: (h) => {
			const reply = valueOf(h.queries.reply)
			const problem = errorOf(h.queries.reply)
			const canCopy =
				problem === undefined && reply !== undefined && reply !== null && reply.text.trim() !== ""
			return h.section.attrs({ "aria-label": "Task reply", ...sx(styles.panel) }).children(
				h.div.attrs(sx(styles.heading)).children(
					h.h2.attrs(sx(ui.medium)).children("Task reply"),
					canCopy
						? CopyReply(h, {
								props: {
									value: reply.text,
									label: reply.truncated ? "Copy partial task reply" : "Copy task reply",
								},
							})
						: null,
				),
				problem !== undefined
					? Callout(h, "error", [
							problem.signedOut
								? h.span.children("Sign in again to read the reply. ", SignInNewTab(h))
								: problem.message,
							" ",
							Button(h, { size: "sm", variant: "outline" })
								.disabled(h.queries.reply.waiting)
								.on("click", Message.Retry())
								.children("Retry reply"),
						])
					: reply === undefined
						? h.p.attrs({ role: "status", ...sx(ui.hint) }).children("Loading reply…")
						: reply === null
							? h.p.attrs(sx(ui.hint)).children("No reply is available for this task.")
							: h.p
									.attrs({ tabindex: "0", ...sx(styles.reply, ui.body, ui.preserveLines) })
									.children(reply.text),
				reply?.truncated === true
					? h.p.attrs(sx(ui.hint)).children("The reply reached the output limit.")
					: null,
			)
		},
	})
	.pipe(Component.provide([ReadReply.layer, ReloadReply.layer]))
