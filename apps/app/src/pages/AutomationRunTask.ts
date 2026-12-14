import { sessionsEventsList } from "@checkfu/sdk/fetch"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { apiRequest } from "../api.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { SignInNewTab } from "../effect-ui/SignInNewTab.ts"

const styles = stylex.create({
	text: {
		maxInlineSize: "76ch",
		maxBlockSize: "24rem",
		overflowY: "auto",
		overflowWrap: "anywhere",
	},
})
const key = { sessionId: Schema.String }
const Message = UiSchema.TaggedEnum({ Retry: {} })

class ReadTask extends Query.Service<ReadTask>()("dashboard/ReadOriginalAutomationTask", {
	args: key,
	success: Schema.NullOr(Schema.String),
	error: CollectionError,
	staleTime: 0,
	idleTimeToLive: 0,
}) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const options = { path: { session_id: sessionId }, signal }
				const {
					data: [start],
				} = await apiRequest(sessionsEventsList, {
					...options,
					query: { order: "asc", limit: 1, types: ["session.status_running"] },
				})
				if (start?.type !== "session.status_running" || start.turn !== 1) {
					return null
				}
				// Admission records the task immediately before turn one starts, after any incoming event.
				const {
					data: [event],
				} = await apiRequest(sessionsEventsList, {
					...options,
					query: { order: "desc", limit: 1, page: String(start.seq), types: ["user.message"] },
				})
				return event?.type === "user.message" && event.seq === start.seq - 1
					? event.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n")
					: null
			},
			catch: collectionError,
		}),
	)
}

class ReloadTask extends Command.Service<ReloadTask>()("dashboard/ReloadOriginalAutomationTask", {
	args: key,
	invalidates: (args) => [ReadTask.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const AutomationRunTask = Html.component({
	name: "AutomationRunTask",
	props: Schema.Struct(key),
	model: Schema.Null,
	message: Message,
	restore: false,
	queries: { task: { query: ReadTask, args: ({ props }) => props, dropPrevious: true } },
})
	.make({
		init: () => null,
		update: { Retry: ($) => $.run(ReloadTask.make($.props)) },
		view: (h) => {
			const task = valueOf(h.queries.task)
			const problem = errorOf(h.queries.task)
			if (problem !== undefined) {
				return Callout(h, "error", [
					problem.signedOut
						? h.span.children("Sign in again to read the original task. ", SignInNewTab(h))
						: problem.message,
					" ",
					Button(h, { size: "sm", variant: "outline" })
						.disabled(h.queries.task.waiting)
						.on("click", Message.Retry())
						.children("Retry original task"),
				])
			}
			if (task === undefined) {
				return h.p.attrs({ role: "status", ...sx(ui.hint) }).children("Loading original task…")
			}
			return task === null
				? h.p.attrs(sx(ui.hint)).children("No original task was recorded.")
				: h.p.attrs({ tabindex: "0", ...sx(styles.text, ui.body, ui.preserveLines) }).children(task)
		},
	})
	.pipe(Component.provide([ReadTask.layer, ReloadTask.layer]))
