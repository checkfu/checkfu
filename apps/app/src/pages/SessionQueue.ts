import { sessionsInputsCancel, sessionsInputsList, sessionsInputsSteer } from "@checkfu/sdk/fetch"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Record, Schema } from "effect"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { apiRequest, withSignal } from "../api.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { SessionKey, SessionQueueChanged } from "../effect-ui/SessionCache.ts"

const styles = stylex.create({
	queue: { display: "flex", flexDirection: "column", rowGap: space.md },
	row: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		columnGap: space.lg,
	},
	text: { minWidth: 0, overflowWrap: "anywhere", whiteSpace: "pre-wrap" },
	actions: { display: "flex", flexShrink: 0, columnGap: space.md },
})

const Waiting = Schema.Struct({
	id: Schema.String,
	text: Schema.String,
	images: Schema.Int,
	reason: Schema.NullOr(Schema.String),
	steerable: Schema.Boolean,
})

class ReadSessionQueue extends Query.Service<ReadSessionQueue>()("dashboard/ReadSessionQueue", {
	args: SessionKey,
	success: Schema.Array(Waiting),
	error: CollectionError,
	staleTime: 0,
	tags: [SessionQueueChanged],
}) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const { data } = await apiRequest(sessionsInputsList, {
					path: { session_id: sessionId },
					...withSignal(signal),
				})
				return data.flatMap(
					({ id, content, scheduled_for, queue_reason, queue_position, can_steer }) => {
						if (scheduled_for !== null) {
							return []
						}
						const images = content.filter(({ type }) => type === "image").length
						return [
							{
								id,
								text: content
									.flatMap((part) => (part.type === "text" ? [part.text] : []))
									.join("\n"),
								images,
								reason:
									queue_reason === "held"
										? "Waiting for another message to continue."
										: queue_reason === "running_session_limit"
											? "Waiting for a running slot" +
												(queue_position === null || queue_position === undefined
													? ""
													: " · Position " + queue_position)
											: null,
								steerable: can_steer === true,
							},
						]
					},
				)
			},
			catch: collectionError,
		}),
	)
}

/** Take a waiting message back, or hand it to the running turn. */
const Action = Schema.Literals(["take_back", "steer"])

/** A message was taken back or handed over, so its buttons cannot keep the focus. */
const Events = UiSchema.TaggedEnum({ Acted: {} })

const Message = UiSchema.TaggedEnum({
	Change: { id: Schema.String, action: Action },
	Changed: { id: Schema.String },
	Refused: { id: Schema.String, error: CollectionError },
	Reload: {},
})

class ChangeWaitingMessage extends Command.Service<ChangeWaitingMessage>()(
	"dashboard/ChangeWaitingMessage",
	{
		args: { ...SessionKey, id: Schema.String, action: Action },
		success: Message,
		mode: "concurrent",
		invalidates: () => [SessionQueueChanged],
	},
) {
	static readonly layer = this.toLayer(({ sessionId, id, action }) =>
		Effect.promise(async () => {
			const path = { session_id: sessionId, input_id: id }
			try {
				await (action === "steer"
					? apiRequest(sessionsInputsSteer, { path })
					: apiRequest(sessionsInputsCancel, { path }))
				return Message.Changed({ id })
			} catch (error) {
				return Message.Refused({ id, error: collectionError(error) })
			}
		}),
	)
}

class ReloadSessionQueue extends Command.Service<ReloadSessionQueue>()(
	"dashboard/ReloadSessionQueue",
	{ invalidates: () => [SessionQueueChanged] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The messages waiting behind a session's turn, each with a button that takes it back and one that hands it to the running turn. */
export const SessionQueue = Html.component({
	name: "SessionQueue",
	props: Schema.Struct({
		...SessionKey,
		writable: Schema.Boolean,
		/** Who sent each message, by its event ID, when the message names them. */
		senders: Schema.Record(Schema.String, Schema.String),
	}),
	model: Schema.Struct({
		changing: Schema.Record(Schema.String, Action),
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		queue: {
			query: ReadSessionQueue,
			args: ({ props: { sessionId } }) => ({ sessionId }),
			restore: false,
		},
	},
})
	.make({
		init: () => ({ changing: {}, error: null }),
		update: {
			Change: ($, { id, action }) =>
				!$.props.writable ||
				$.model.changing[id] !== undefined ||
				(action === "steer" &&
					!valueOf($.queries.queue)?.some((row) => row.id === id && row.steerable))
					? $.model
					: $.evolve({ changing: { ...$.model.changing, [id]: action }, error: null })
							.emit(Events.Acted())
							.run(ChangeWaitingMessage.make({ sessionId: $.props.sessionId, id, action })),
			Changed: ($, { id }) => $.evolve({ changing: Record.remove($.model.changing, id) }),
			Refused: ($, { id, error }) =>
				$.evolve({ changing: Record.remove($.model.changing, id), error: error.message }),
			Reload: ($) => $.run(ReloadSessionQueue.make()),
		},
		view: (h, { changing, error }) => {
			const waiting = valueOf(h.queries.queue) ?? []
			const problem = errorOf(h.queries.queue)
			const refused = error === null ? null : Callout(h, "error", [error])
			if (problem !== undefined) {
				return Callout(h, "error", [
					`The waiting messages could not be loaded: ${problem.message} `,
					Button(h, { size: "sm", variant: "outline" })
						.on("click", Message.Reload())
						.children("Try again"),
				])
			}
			if (waiting.length === 0) {
				return h.div.children(refused)
			}
			return h.section.attrs({ "aria-label": "Waiting messages", ...sx(styles.queue) }).children(
				h.p.attrs(sx(ui.eyebrow)).children("Waiting"),
				h.ul.attrs(sx(styles.queue)).children(
					waiting.map(({ id, text, images, reason, steerable }) => {
						const sender = h.props.senders[id]
						const pictures = images === 0 ? [] : [images === 1 ? "1 image" : `${images} images`]
						const from = sender === undefined ? [] : [`Sent by ${sender}`]
						const details = [...from, ...pictures].join(" · ")
						const action = changing[id]
						const change = (to: typeof Action.Type, label: string, doing: string) =>
							Button(h, { variant: "outline", size: "sm" })
								.attr("aria-label", `${label}: ${text.slice(0, 60)}`)
								.disabled(action !== undefined)
								.on("click", Message.Change({ id, action: to }))
								.children(action === to ? doing : label)
						return h.li
							.key(id)
							.attrs(sx(styles.row))
							.children(
								h.div
									.attrs(sx(styles.text))
									.children(
										text,
										reason === null ? null : h.p.attrs(sx(ui.controlHint)).children(reason),
										details === "" ? null : h.p.attrs(sx(ui.controlHint)).children(details),
									),
								!h.props.writable
									? null
									: h.div
											.attrs(sx(styles.actions))
											.children(
												steerable ? change("steer", "Send now", "Sending…") : null,
												change("take_back", "Take back", "Taking back…"),
											),
							)
					}),
				),
				refused,
			)
		},
	})
	.pipe(
		Component.provide([
			ReadSessionQueue.layer,
			ChangeWaitingMessage.layer,
			ReloadSessionQueue.layer,
		]),
	)
