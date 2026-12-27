import type { JsonSessionEvent } from "@checkfu/sdk/client"
import { CopyButton } from "@checkfu/ui/clipboard"
import { Button } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, font, radius, space } from "@checkfu/ui/tokens.stylex"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"
import { LiveEvent } from "../effect-ui/SessionData.ts"
import { sessionPath, sessionRequestAnchor } from "../session-navigation.ts"
import { modelRequestsOf } from "../session-model-requests.ts"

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
	linkedRequest: {
		outlineColor: color.focus,
		outlineOffset: space.xs,
		outlineStyle: "solid",
		outlineWidth: 1,
		scrollMarginBlock: space.xl,
	},
	requestHeading: {
		display: "flex",
		alignItems: "center",
		justifyContent: "space-between",
		flexWrap: "wrap",
		gap: space.sm,
	},
	output: {
		display: "grid",
		gap: space.sm,
		marginBlock: space.sm,
		minWidth: 0,
		overflowWrap: "anywhere",
	},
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

type SavedOutput = Extract<
	JsonSessionEvent,
	{ type: "agent.message" | "agent.tool_use" | "agent.mcp_tool_use" | "agent.custom_tool_use" }
>

const savedOutputsOf = (events: ReadonlyArray<JsonSessionEvent>) => {
	const saved = new Map<string, ReadonlyArray<SavedOutput>>()
	let request: { id: string; output: Array<SavedOutput> } | undefined
	for (const event of events) {
		switch (event.type) {
			case "span.model_request_start":
				request = { id: event.model_request_start_id, output: [] }
				break
			case "span.model_request_end":
				if (request?.id === event.model_request_start_id && request.output.length > 0) {
					saved.set(request.id, request.output)
				}
				request = undefined
				break
			case "agent.message":
			case "agent.tool_use":
			case "agent.mcp_tool_use":
			case "agent.custom_tool_use":
				request?.output.push(event)
				break
			default:
				break
		}
	}
	return saved
}

const activityOf = (
	events: ReadonlyArray<JsonSessionEvent>,
	turn: number,
	endSeq: number,
	hasEarlier: boolean,
) => {
	const end = events.findIndex(({ seq }) => seq === endSeq)
	if (end === -1) {
		return { complete: false, events: [], context: undefined }
	}
	const ended = events[end]
	const earlier = events.slice(0, end)
	const previous = earlier.findLastIndex(
		(event) =>
			event.type === "session.status_idle" &&
			event.turn < turn &&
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
		events: activity.slice(Math.max(0, start)),
		context: ended?.type === "session.status_idle" ? ended.context : undefined,
	}
}

const Event = UiSchema.TaggedEnum({ Earlier: {} })

const showSavedOutput = (h: Html.H<typeof Event.Type>, output: ReadonlyArray<SavedOutput>) =>
	h.details.children(
		h.summary.attrs(sx(ui.hint, styles.disclosure)).children("Saved output"),
		output.map((event) =>
			h.div
				.key(String(event.seq))
				.attrs(sx(styles.output))
				.children(
					event.type === "agent.message"
						? [
								h.p.attrs(sx(ui.label)).children("Reply"),
								h.p
									.attrs({ "aria-label": "Saved reply", ...sx(ui.body, ui.preserveLines) })
									.children(event.content.map(({ text }) => text).join("")),
							]
						: [
								h.p.attrs(sx(ui.label)).children("Tool call"),
								h.p
									.attrs(sx(ui.body))
									.children(
										event.type === "agent.mcp_tool_use" ? `${event.mcp_server_name} · ` : null,
										h.span.attr("aria-label", "Tool name").children(event.name),
									),
								h.pre
									.attrs({ "aria-label": "Tool input", ...sx(styles.record) })
									.children(JSON.stringify(event.input, null, 2)),
							],
					"truncated" in event && event.truncated === true
						? h.p.attrs(sx(ui.hint)).children("Saved output is truncated.")
						: null,
				),
		),
	)

export const SessionTurnInspector = Html.component({
	name: "SessionTurnInspector",
	props: Schema.Struct({
		sessionId: Schema.String,
		turn: Schema.Int,
		endSeq: Schema.Int,
		request: Schema.optionalKey(Schema.Int),
		locatingRequest: Schema.Boolean,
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
		const {
			sessionId,
			turn,
			endSeq,
			request: linkedSeq,
			locatingRequest,
			events,
			hasEarlier,
			canLoadEarlier,
			loadingEarlier,
			focus,
		} = h.props
		const activity = activityOf(events, turn, endSeq, hasEarlier)
		const { complete, context } = activity
		const requests = modelRequestsOf(activity.events)
		const savedOutputs = savedOutputsOf(activity.events)
		return h.section
			.attrs({
				id: `session-turn-${turn}`,
				tabindex: "-1",
				"aria-label": `Turn ${turn} activity`,
				...sx(styles.panel),
			})
			.onMount(FocusOnMount({ enabled: focus && linkedSeq === undefined }))
			.children(
				h.h3.attrs(sx(ui.label)).children(`Turn ${turn} activity`),
				context === undefined
					? null
					: h.p
							.attrs(sx(ui.hint))
							.children(
								`Context after this turn: ${context.used_tokens.toLocaleString()}`,
								context.window_tokens === undefined || context.window_tokens === null
									? null
									: ` of ${context.window_tokens.toLocaleString()}`,
								" tokens",
								context.compacted ? " · Earlier messages were summarized" : null,
							),
				linkedSeq === undefined || requests.some(({ start }) => start.seq === linkedSeq)
					? null
					: h.p
							.attrs({ role: "status", ...sx(ui.hint) })
							.children(
								locatingRequest
									? "Finding model request…"
									: "This model request is unavailable in this turn.",
							),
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
								const label = `Model request ${index + 1}`
								const selected = linkedSeq === request.start.seq
								const usage = request.end?.model_usage
								const output = savedOutputs.get(request.id)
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
									.attrs({
										id: sessionRequestAnchor(request.start.seq),
										"aria-label": label,
										"aria-current": selected ? "location" : undefined,
										tabindex: selected ? "-1" : undefined,
										...sx(styles.request, selected && styles.linkedRequest),
									})
									.onMount(FocusOnMount({ enabled: selected && focus }))
									.children(
										h.div.attrs(sx(styles.requestHeading)).children(
											h.p.attrs(sx(ui.label)).children(label),
											CopyButton(h, {
												props: {
													value: sessionPath(sessionId, { turn, request: request.start.seq }),
													label: `Copy link to model request ${index + 1}`,
													link: true,
												},
											}),
										),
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
										output === undefined ? null : showSavedOutput(h, output),
										h.details.attr("open", selected ? "" : undefined).children(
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
