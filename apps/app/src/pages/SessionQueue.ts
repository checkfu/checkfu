import { sessionsInputsCancel, sessionsInputsList } from "@checkfu/sdk/fetch"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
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
})

const Waiting = Schema.Struct({ id: Schema.String, text: Schema.String, images: Schema.Int })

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
				return data.flatMap(({ id, content, scheduled_for }) =>
					scheduled_for === null
						? [
								{
									id,
									text: content
										.flatMap((part) => (part.type === "text" ? [part.text] : []))
										.join("\n"),
									images: content.filter(({ type }) => type === "image").length,
								},
							]
						: [],
				)
			},
			catch: collectionError,
		}),
	)
}

const Message = UiSchema.TaggedEnum({
	TakeBack: { id: Schema.String },
	TakenBack: {},
	Refused: { id: Schema.String, error: CollectionError },
	Reload: {},
})

class TakeBackMessage extends Command.Service<TakeBackMessage>()("dashboard/TakeBackMessage", {
	args: { ...SessionKey, id: Schema.String },
	success: Message,
	mode: "concurrent",
	invalidates: () => [SessionQueueChanged],
}) {
	static readonly layer = this.toLayer(({ sessionId, id }) =>
		Effect.promise(async () => {
			try {
				await apiRequest(sessionsInputsCancel, {
					path: { session_id: sessionId, input_id: id },
				})
				return Message.TakenBack()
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

/** The messages waiting behind a session's turn, each with a button that takes it back. */
export const SessionQueue = Html.component({
	name: "SessionQueue",
	props: Schema.Struct({
		...SessionKey,
		/** Who sent each message, by its event ID, when the message names them. */
		senders: Schema.Record(Schema.String, Schema.String),
	}),
	model: Schema.Struct({
		taking: Schema.Array(Schema.String),
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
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
		init: () => ({ taking: [], error: null }),
		update: {
			TakeBack: ($, { id }) =>
				$.model.taking.includes(id)
					? $.model
					: $.evolve({ taking: [...$.model.taking, id], error: null }).run(
							TakeBackMessage.make({ sessionId: $.props.sessionId, id }),
						),
			// The message stays marked: it leaves the list with the next read.
			TakenBack: ($) => $.model,
			Refused: ($, { id, error }) =>
				$.evolve({ taking: $.model.taking.filter((other) => other !== id), error: error.message }),
			Reload: ($) => $.run(ReloadSessionQueue.make()),
		},
		view: (h, { taking, error }) => {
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
					waiting.map(({ id, text, images }) => {
						const sender = h.props.senders[id]
						const pictures = images === 0 ? [] : [images === 1 ? "1 image" : `${images} images`]
						const from = sender === undefined ? [] : [`Sent by ${sender}`]
						const details = [...from, ...pictures].join(" · ")
						return h.li
							.key(id)
							.attrs(sx(styles.row))
							.children(
								h.div
									.attrs(sx(styles.text))
									.children(
										text,
										details === "" ? null : h.p.attrs(sx(ui.controlHint)).children(details),
									),
								Button(h, { variant: "outline", size: "sm" })
									.attr("aria-label", `Take back: ${text.slice(0, 60)}`)
									.disabled(taking.includes(id))
									.on("click", Message.TakeBack({ id }))
									.children(taking.includes(id) ? "Taking back…" : "Take back"),
							)
					}),
				),
				refused,
			)
		},
	})
	.pipe(
		Component.provide([ReadSessionQueue.layer, TakeBackMessage.layer, ReloadSessionQueue.layer]),
	)
