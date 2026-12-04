import type { JsonSessionEvent } from "@checkfu/sdk/client"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Button } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, Mount, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Effect, Schema } from "effect"
import { LiveEvent } from "../effect-ui/SessionData.ts"
import { modelRequestsOf } from "../session-timing.ts"

const styles = stylex.create({
	panel: {
		display: "grid",
		gap: space.md,
		minWidth: 0,
		marginTop: space.sm,
		padding: space.lg,
		borderWidth: 1,
		borderStyle: "solid",
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 30%, transparent)`,
		borderRadius: radius.lg,
	},
	list: { display: "grid", gap: space.sm },
	request: { display: "grid", gap: space.xs },
	recordActions: { display: "flex", justifyContent: "flex-end" },
	record: {
		fontSize: font.control,
		whiteSpace: "pre-wrap",
		overflowWrap: "anywhere",
		backgroundColor: color.muted,
		padding: space.md,
		borderRadius: radius.md,
	},
	disclosure: { cursor: "pointer" },
})

const activityOf = (
	events: ReadonlyArray<JsonSessionEvent>,
	turn: number,
	endSeq: number,
	hasEarlier: boolean,
) => {
	const end = events.findIndex(({ seq }) => seq === endSeq)
	if (end === -1) {
		return { complete: false, requests: [] }
	}
	const earlier = events.slice(0, end)
	const previous = earlier.findLastIndex(
		(event) =>
			event.type === "session.status_idle" &&
			event.turn === turn - 1 &&
			event.stop_reason.type !== "requires_action",
	)
	const activity = earlier.slice(previous + 1)
	const start = activity.findIndex(
		(event) => event.type === "session.status_running" && event.turn === turn,
	)
	// A tool answer can resume the same turn with another running event.
	const preceding = start > 0 ? activity[start - 1] : undefined
	const startsWithPrompt =
		preceding?.type === "user.message" && preceding.seq + 1 === activity[start]?.seq
	return {
		complete: start !== -1 && (!hasEarlier || previous !== -1 || startsWithPrompt),
		requests: modelRequestsOf(activity.slice(Math.max(0, start))),
	}
}

const Event = UiSchema.TaggedEnum({ Earlier: {} })
const FocusTurn = Mount.make(
	"SessionTurnInspector.FocusTurn",
	{ args: { enabled: Schema.Boolean } },
	(element: HTMLElement, { enabled }) =>
		Effect.sync(() => {
			if (enabled) {
				element.ownerDocument.defaultView?.requestAnimationFrame(() => {
					if (element.isConnected) {
						element.focus()
					}
				})
			}
			return Component.noop
		}),
)

export const SessionTurnInspector = Html.component({
	name: "SessionTurnInspector",
	props: Schema.Struct({
		turn: Schema.Int,
		endSeq: Schema.Int,
		events: Schema.Array(LiveEvent),
		hasEarlier: Schema.Boolean,
		canLoadEarlier: Schema.Boolean,
		loadingEarlier: Schema.Boolean,
		focus: Schema.Boolean,
	}),
	model: Schema.Null,
	message: Event,
	events: Event,
	restore: false,
}).make({
	init: () => null,
	update: { Earlier: ($) => $.emit(Event.Earlier()) },
	view: (h) => {
		const { turn, endSeq, events, hasEarlier, canLoadEarlier, loadingEarlier, focus } = h.props
		const { complete, requests } = activityOf(events, turn, endSeq, hasEarlier)
		return h.section
			.attrs({
				id: `session-turn-${turn}`,
				tabindex: "-1",
				"aria-label": `Turn ${turn} activity`,
				...sx(styles.panel),
			})
			.onMount(FocusTurn({ enabled: focus }))
			.children(
				h.h3.attrs(sx(ui.label)).children(`Turn ${turn} activity`),
				complete
					? null
					: h.p
							.attrs(sx(ui.hint))
							.children(
								canLoadEarlier
									? "Earlier activity for this turn may still be on another page."
									: "The start of this turn is unavailable.",
							),
				complete || !canLoadEarlier
					? null
					: Button(h, { variant: "outline", size: "sm" })
							.disabled(loadingEarlier)
							.on("click", Event.Earlier())
							.children(loadingEarlier ? "Loading earlier activity…" : "Load earlier activity"),
				requests.length === 0
					? h.p
							.attrs(sx(ui.hint))
							.children(
								complete
									? "No model requests recorded."
									: "No request starts in the visible activity.",
							)
					: h.ol.attrs(sx(styles.list)).children(
							requests.map((request, index) => {
								const usage = request.end?.model_usage
								const record = JSON.stringify({ start: request.start, end: request.end }, null, 2)
								const outcome = !request.completed
									? "Completion unavailable"
									: request.failed === true
										? "Error recorded"
										: request.failed === false
											? "Completed"
											: "Outcome unavailable"
								return h.li
									.key(request.id)
									.attrs(sx(styles.request))
									.children(
										h.p.attrs(sx(ui.label)).children(`Model request ${index + 1}`),
										h.p
											.attrs(sx(ui.hint))
											.children(
												outcome,
												request.elapsed_ms === null
													? null
													: ` · ${request.elapsed_ms.toLocaleString()} ms`,
											),
										usage === undefined
											? null
											: h.p
													.attrs(sx(ui.body))
													.children(
														`${usage.input_tokens.toLocaleString()} input · ${usage.output_tokens.toLocaleString()} output tokens`,
													),
										h.details.children(
											h.summary.attrs(sx(ui.hint, styles.disclosure)).children("Recorded events"),
											h.div.attrs(sx(styles.recordActions)).children(
												CopyButton(h, {
													props: {
														value: record,
														label: `Copy events for model request ${index + 1}`,
													},
												}),
											),
											h.pre.attrs(sx(styles.record)).children(record),
										),
									)
							}),
						),
			)
	},
})
