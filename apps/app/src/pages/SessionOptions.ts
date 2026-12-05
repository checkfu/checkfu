import { Field, Input } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { screen, space } from "@checkfu/ui/tokens.stylex"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"

const styles = stylex.create({
	fields: {
		display: "grid",
		alignItems: "start",
		gap: space.lg,
		gridTemplateColumns: { default: "1fr", [screen.sm]: "repeat(2, minmax(0, 1fr))" },
	},
})

const Message = UiSchema.TaggedEnum({
	ChangedTitle: { value: Schema.String },
	ChangedSpendLimit: { value: Schema.String },
})

export const SessionOptions = Html.component({
	name: "SessionOptions",
	props: Schema.Struct({
		formId: Schema.String,
		title: Schema.String,
		titleError: Schema.NullOr(Schema.String),
		spendLimit: Schema.String,
		spendLimitInvalid: Schema.Boolean,
		disabled: Schema.Boolean,
	}),
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { formId, title, titleError, spendLimit, spendLimitInvalid, disabled } = h.props
		return h.div.attrs(sx(styles.fields)).children(
			Field(
				h,
				{
					id: "session-title",
					label: "Title",
					...(titleError === null ? {} : { error: titleError }),
				},
				(attrs) => [
					Input(h, { invalid: titleError !== null })
						.attrs({ ...attrs, form: formId })
						.disabled(disabled)
						.value(title)
						.on("input", ({ value }) => Message.ChangedTitle({ value })),
				],
			),
			Field(
				h,
				{
					id: "session-start-spend-limit",
					label: "Model spend limit (USD)",
					description: "Applies to managed model requests.",
					...(spendLimitInvalid
						? { error: "Enter a dollar amount with at most six decimal places." }
						: {}),
				},
				(attrs) => [
					Input(h, { invalid: spendLimitInvalid })
						.attrs({ ...attrs, form: formId, inputmode: "decimal" })
						.disabled(disabled)
						.value(spendLimit)
						.on("input", ({ value }) => Message.ChangedSpendLimit({ value })),
				],
			),
		)
	},
})
