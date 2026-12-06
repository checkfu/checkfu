import { Button, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { color, screen, space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"

const styles = stylex.create({
	row: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: space.md },
	entry: {
		display: "flex",
		alignItems: "center",
		gap: space.sm,
		width: { default: "auto", [screen.beforeMd]: "100%" },
		maxWidth: "100%",
	},
	input: { width: "16rem", flexGrow: 1, minWidth: 0 },
	sticky: {
		position: "sticky",
		top: { default: 0, [screen.beforeMd]: "var(--dashboard-compact-header-height)" },
		zIndex: 1,
		paddingBlock: space.sm,
		backgroundColor: color.background,
	},
})
const Message = UiSchema.TaggedEnum({
	Changed: { text: Schema.String },
	Moved: { step: Schema.Literals([-1, 1]) },
	ToggledEarlier: {},
	Closed: {},
})
const SearchInput = Html.ref("SessionFind.input", "input")

export const SessionFind = Html.component({
	name: "SessionFind",
	props: Schema.Struct({
		text: Schema.String,
		index: Schema.Int,
		count: Schema.Int,
		scope: Schema.Literals(["complete", "partial", "searching", "unavailable"]),
	}),
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: ($) => $.set(null).run(HtmlCommand.focus(SearchInput, () => Component.noop)),
	update: ($, message) =>
		message._tag === "ToggledEarlier"
			? $.emit(message).run(HtmlCommand.focus(SearchInput, () => Component.noop))
			: $.emit(message),
	view: (h) => {
		const { text, index, count, scope } = h.props
		const searching = text.trim() !== ""
		return h.div
			.attrs({
				role: "search",
				"aria-label": "Transcript search",
				...sx(styles.row, searching && styles.sticky),
			})
			.children(
				h.div.attrs(sx(styles.entry)).children(
					Input(h, { style: styles.input })
						.ref(SearchInput)
						.attrs({
							type: "search",
							"aria-label": "Find in transcript",
							placeholder: "Find in transcript",
						})
						.value(text)
						.on("input", ({ value }) => Message.Changed({ text: value }))
						.on(
							"keydown",
							({ key, composing, shift }) => {
								if (composing) {
									return undefined
								}
								if (key === "Escape") {
									return text === "" ? Message.Closed() : Message.Changed({ text: "" })
								}
								return key === "Enter" ? Message.Moved({ step: shift ? -1 : 1 }) : undefined
							},
							{ preventDefault: true },
						),
					Button(h, { variant: "ghost", size: "sm" })
						.attr("aria-label", "Close transcript search")
						.on("click", Message.Closed())
						.children("Close"),
				),
				searching
					? h.span
							.attrs({ role: "status", ...sx(ui.controlHint) })
							.children(
								count === 0
									? scope === "searching"
										? "Searching earlier messages…"
										: scope === "complete"
											? "No matching messages"
											: "No matches in loaded messages"
									: `${index + 1} of ${count} matching messages`,
							)
					: null,
				count === 0
					? null
					: [
							Button(h, { variant: "outline", size: "sm" })
								.attr("aria-label", "Previous match")
								.on("click", Message.Moved({ step: -1 }))
								.children("Previous"),
							Button(h, { variant: "outline", size: "sm" })
								.attr("aria-label", "Next match")
								.on("click", Message.Moved({ step: 1 }))
								.children("Next"),
						],
				searching && (scope === "partial" || scope === "searching")
					? Button(h, { variant: "outline", size: "sm" })
							.on("click", Message.ToggledEarlier())
							.children(
								scope === "searching"
									? "Stop searching earlier messages"
									: "Search earlier messages",
							)
					: null,
			)
	},
})
