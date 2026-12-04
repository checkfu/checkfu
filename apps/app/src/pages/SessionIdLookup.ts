import { SessionId } from "@checkfu/sdk/Schemas"
import { Button, Field, Input } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"

const styles = stylex.create({
	form: {
		display: "flex",
		flexWrap: "wrap",
		alignItems: "start",
		gap: space.md,
		maxWidth: "34rem",
		borderRadius: radius.lg,
		backgroundColor: `color-mix(in oklab, ${color.muted} 60%, transparent)`,
		padding: space.lg,
	},
	field: { flex: "1 1 14rem", minWidth: 0 },
	actions: { display: "flex", flexWrap: "wrap", gap: space.sm, alignSelf: "end" },
})
const Message = UiSchema.TaggedEnum({
	Changed: { text: Schema.String },
	Submitted: {},
	Cancelled: {},
})
const Event = UiSchema.TaggedEnum({ Opened: { id: Schema.String }, Closed: {} })
const isSessionId = Schema.is(SessionId)

export const SessionIdLookup = Html.component({
	name: "SessionIdLookup",
	props: Schema.Struct({}),
	model: Schema.String,
	message: Message,
	events: Event,
	restore: false,
}).make({
	init: () => "",
	update: {
		Changed: (_$, { text }) => text,
		Submitted: ($) => {
			const id = $.model.trim()
			return isSessionId(id) ? $.emit(Event.Opened({ id })) : $.model
		},
		Cancelled: ($) => $.emit(Event.Closed()),
	},
	view: (h, draft) => {
		const id = draft.trim()
		const valid = isSessionId(id)
		const error = !valid && id !== "" ? "Enter a valid Session ID." : undefined
		return h.form
			.attrs({
				id: "session-id-lookup",
				"aria-label": "Open a session by ID",
				...sx(styles.form),
			})
			.on("submit", Message.Submitted())
			.children(
				Field(
					h,
					{
						id: "session-id-value",
						label: "Session ID",
						style: styles.field,
						...(error === undefined ? {} : { error }),
					},
					(attrs) => [
						Input(h, { invalid: error !== undefined })
							.attrs({
								...attrs,
								name: "session_id",
								autocapitalize: "none",
								autocomplete: "off",
								spellcheck: "false",
							})
							.onMount(FocusOnMount({ enabled: true }))
							.value(draft)
							.on("input", ({ value }) => Message.Changed({ text: value })),
					],
				),
				h.div
					.attrs(sx(styles.actions))
					.children(
						Button(h, { type: "submit" }).disabled(!valid).children("Open session"),
						Button(h, { variant: "ghost" }).on("click", Message.Cancelled()).children("Cancel"),
					),
			)
	},
})
