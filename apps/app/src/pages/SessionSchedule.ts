import { sessionsInputsCancel, sessionsInputsList } from "@checkfu/sdk/fetch"
import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { Command, Component, Query, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import { apiRequest, errorMessage, withSignal } from "../api.ts"
import { firingLabel } from "../automation-firing-label.ts"
import { schedulePresetLabel } from "../automation-schedule-preset.ts"
import { CollectionError, collectionError } from "../effect-ui/Collection.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { SessionKey } from "../effect-ui/SessionCache.ts"

const styles = stylex.create({
	stack: { display: "flex", flexDirection: "column", rowGap: space.md },
	summary: { cursor: "pointer", fontWeight: 500 },
	row: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		columnGap: space.lg,
	},
	text: { minWidth: 0, overflowWrap: "anywhere", whiteSpace: "pre-wrap" },
})

const Scheduled = Schema.Struct({
	id: Schema.String,
	text: Schema.String,
	at: Schema.String,
	/** When a repeating message is sent, in words where they are short, and the time zone of that. */
	repeats: Schema.NullOr(Schema.Struct({ times: Schema.String, zone: Schema.String })),
})

/** The scheduled messages of a session may have changed. */
export const ScheduleChanged = Query.Tag("dashboard/SessionScheduleChanged")

class ReadSchedule extends Query.Service<ReadSchedule>()("dashboard/ReadSessionSchedule", {
	args: { ...SessionKey, seen: Schema.String },
	success: Schema.Array(Scheduled),
	error: CollectionError,
	staleTime: 0,
	tags: [ScheduleChanged],
}) {
	static readonly layer = this.toLayer(({ sessionId }) =>
		Effect.tryPromise({
			try: async (signal) => {
				const { data } = await apiRequest(sessionsInputsList, {
					path: { session_id: sessionId },
					...withSignal(signal),
				})
				return data.flatMap(({ id, content, scheduled_for, repeat }) =>
					scheduled_for === null
						? []
						: [
								{
									id,
									text: content
										.map((part) => (part.type === "text" ? part.text : "Image"))
										.join("\n"),
									at: scheduled_for,
									repeats:
										repeat === undefined
											? null
											: {
													times: schedulePresetLabel(repeat.expression) ?? repeat.expression,
													zone: repeat.timezone,
												},
								},
							],
				)
			},
			catch: collectionError,
		}),
	)
}

const Message = UiSchema.TaggedEnum({
	Toggle: { open: Schema.Boolean },
	Cancel: { id: Schema.String },
	Cancelled: { error: Schema.NullOr(Schema.String) },
	Reload: {},
})

class CancelScheduled extends Command.Service<CancelScheduled>()(
	"dashboard/CancelScheduledMessage",
	{
		args: { ...SessionKey, id: Schema.String },
		success: Message,
		invalidates: () => [ScheduleChanged],
	},
) {
	static readonly layer = this.toLayer(({ sessionId, id }) =>
		Effect.promise(async () => {
			try {
				await apiRequest(sessionsInputsCancel, { path: { session_id: sessionId, input_id: id } })
				return Message.Cancelled({ error: null })
			} catch (error) {
				return Message.Cancelled({ error: errorMessage(error) })
			}
		}),
	)
}

class ReloadSchedule extends Command.Service<ReloadSchedule>()("dashboard/ReloadSessionSchedule", {
	invalidates: () => [ScheduleChanged],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const Summary = Html.ref("SessionSchedule.summary", "summary")
const EndButton = Html.ref("SessionSchedule.end", "button")
const silent = () => Component.noop
const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

/** The messages a session holds for later, read when opened, each with a button that ends it. */
export const SessionSchedule = Html.component({
	name: "SessionSchedule",
	props: Schema.Struct({ ...SessionKey, turn: Schema.Int, status: Schema.String }),
	model: Schema.Struct({
		open: Schema.Boolean,
		cancelling: Schema.NullOr(Schema.String),
		error: Schema.NullOr(Schema.String),
	}),
	message: Message,
	restore: false,
	queries: {
		schedule: {
			query: ReadSchedule,
			// A message that was sent started a turn, so the list is read again when the session moves on.
			args: ({ model, props: { sessionId, turn, status } }) =>
				model.open ? { sessionId, seen: `${turn} ${status}` } : undefined,
			restore: false,
		},
	},
})
	.make({
		init: () => ({ open: false, cancelling: null, error: null }),
		update: {
			Toggle: ($, { open }) => $.evolve({ open }),
			Cancel: ($, { id }) =>
				$.model.cancelling === null
					? $.evolve({ cancelling: id, error: null }).run(
							CancelScheduled.make({ sessionId: $.props.sessionId, id }),
						)
					: $.model,
			Cancelled: ($, { error }) => {
				const { cancelling } = $.model
				return $.evolve({ cancelling: null, error }).run(
					error === null || cancelling === null
						? HtmlCommand.focus(Summary, silent)
						: HtmlCommand.focus(EndButton.at(cancelling), silent),
				)
			},
			Reload: ($) => $.run(ReloadSchedule.make(), HtmlCommand.focus(Summary, silent)),
		},
		view: (h, { open, cancelling, error }) => {
			const scheduled = valueOf(h.queries.schedule)
			const problem = errorOf(h.queries.schedule)
			const list = () => {
				if (problem !== undefined) {
					return Callout(h, "error", [
						`The scheduled messages could not be loaded: ${problem.message} `,
						Button(h, { size: "sm", variant: "outline" })
							.on("click", Message.Reload())
							.children("Try again"),
					])
				}
				if (scheduled === undefined) {
					return h.p.attr("role", "status").children("Loading scheduled messages…")
				}
				if (scheduled.length === 0) {
					return h.p.attrs(sx(ui.hint)).children("No messages are scheduled.")
				}
				return h.ul.attrs({ "aria-label": "Scheduled messages", ...sx(styles.stack) }).children(
					scheduled.map(({ id, text, at, repeats }) => {
						const label = repeats === null ? "Cancel" : "Stop"
						return h.li
							.key(id)
							.attrs(sx(styles.row))
							.children(
								h.div
									.attrs(sx(styles.text))
									.children(
										text,
										h.p
											.attrs(sx(ui.controlHint))
											.children(
												repeats === null
													? "Sends at "
													: `Repeats: ${repeats.times} · ${repeats.zone}. Next at `,
												h.time
													.attr("datetime", at)
													.children(firingLabel(at, repeats?.zone ?? localZone())),
											),
									),
								Button(h, { variant: "outline", size: "sm" })
									.ref(EndButton.at(id))
									.attr("aria-label", `${label}: ${text.slice(0, 60)}`)
									.disabled(cancelling !== null)
									.on("click", Message.Cancel({ id }))
									.children(label),
							)
					}),
				)
			}
			return h.details
				.attrs(sx(styles.stack))
				.attr("open", open ? "" : undefined)
				.on("toggle", ({ open }) => Message.Toggle({ open }))
				.children(
					h.summary.ref(Summary).attrs(sx(styles.summary)).children("Scheduled messages"),
					open ? list() : null,
					error === null ? null : Callout(h, "error", [error]),
				)
		},
	})
	.pipe(Component.provide([ReadSchedule.layer, CancelScheduled.layer, ReloadSchedule.layer]))
