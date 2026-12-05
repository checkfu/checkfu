import { Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { screen, space } from "@checkfu/ui/tokens.stylex"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { SessionOverrideChange, SessionOverrideDraft } from "../session-agent-settings.ts"
import { SessionAgentSettings } from "./SessionAgentSettings.ts"

const styles = stylex.create({
	options: { display: "grid", gap: space.xl },
	group: { display: "grid", gap: space.sm, minWidth: 0 },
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
	ChangedOverride: SessionOverrideChange,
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
		agent: Schema.NullOr(
			Schema.Struct({
				harness: Schema.String,
				model: Schema.Struct({
					id: Schema.String,
					provider_credential_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
				}),
			}),
		),
		overrides: SessionOverrideDraft,
		overrideError: Schema.NullOr(Schema.String),
	}),
	model: Schema.Null,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: () => null,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const {
			formId,
			title,
			titleError,
			spendLimit,
			spendLimitInvalid,
			disabled,
			agent,
			overrides,
			overrideError,
		} = h.props
		const fields = h.div.attrs(sx(styles.fields)).children(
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
		return h.div.attrs(sx(styles.options)).children(
			fields,
			agent === null
				? null
				: h.fieldset
						.attrs(sx(styles.group))
						.disabled(disabled)
						.children(
							h.legend.attrs(sx(ui.label)).children("Agent settings"),
							SessionAgentSettings(h, {
								props: {
									harness: agent.harness,
									defaultModel: agent.model.id,
									draft: overrides,
									usesSavedCredential: Boolean(agent.model.provider_credential_id),
									instructionsError: overrideError,
								},
								onEmit: { Changed: ({ changes }) => Message.ChangedOverride({ changes }) },
							}),
						),
		)
	},
})
