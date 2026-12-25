import { MAX_TITLE_LENGTH } from "@checkfu/sdk/Limits"
import { Button, Callout, Field, Input } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import { Html, HtmlCommand } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { focusWhenLost } from "../effect-ui/FocusOnMount.ts"
import { lengthError } from "../text-limits.ts"

const styles = stylex.create({
	form: {
		display: "flex",
		flexDirection: "column",
		gap: space.md,
		maxWidth: "28rem",
		padding: space.lg,
		borderRadius: radius.lg,
		backgroundColor: color.muted,
	},
	actions: { display: "flex", flexWrap: "wrap", gap: space.sm },
})
const events = { Edited: { title: Schema.String }, Saved: {}, Cancelled: {} }
const Events = UiSchema.TaggedEnum(events)
const Message = UiSchema.TaggedEnum({ ...events, Refused: {} })
const TitleInput = Html.ref("SessionRename.title", "input")
const focusTitle = HtmlCommand.focus(TitleInput, () => Component.noop)

export const SessionRename = Html.component({
	name: "SessionRename",
	props: Schema.Struct({
		id: Schema.String,
		saved: Schema.String,
		title: Schema.String,
		pending: Schema.Boolean,
		error: Schema.NullOr(Schema.String),
	}),
	model: Schema.Null,
	message: Message,
	events: Events,
	restore: false,
}).make({
	init: ($) => $.set(null).run(focusTitle),
	onPropsChange: ({ pending }, previous) =>
		previous.pending && !pending ? Message.Refused() : undefined,
	update: ($, message) =>
		message._tag === "Refused" ? $.run(focusWhenLost(TitleInput)) : $.emit(message),
	view: (h) => {
		const { id, saved, title, pending, error } = h.props
		const titleError = lengthError(title.trim(), MAX_TITLE_LENGTH)
		return h.form
			.attrs({ id, "aria-label": "Rename session", ...sx(styles.form) })
			.on("submit", Message.Saved())
			.on("keydown", ({ key, composing }) =>
				key === "Escape" && !composing ? Message.Cancelled() : undefined,
			)
			.children(
				Field(
					h,
					{
						id: "session-title",
						label: "Session title",
						description: "Leave blank to show Untitled session.",
						...(titleError === undefined ? {} : { error: titleError }),
					},
					(attrs) => [
						Input(h)
							.ref(TitleInput)
							.attrs({
								...attrs,
								maxlength: String(MAX_TITLE_LENGTH),
								readonly: pending ? "" : undefined,
							})
							.value(title)
							.on("input", ({ value }) => Message.Edited({ title: value })),
					],
				),
				error === null ? null : Callout(h, "error", [error]),
				h.div.attrs(sx(styles.actions)).children(
					Button(h, { type: "submit", size: "sm" })
						.disabled(pending || title.trim() === saved || titleError !== undefined)
						.children(pending ? "Saving…" : "Save title"),
					Button(h, { variant: "ghost", size: "sm" })
						.disabled(pending)
						.on("click", Message.Cancelled())
						.children("Cancel"),
				),
			)
	},
})
