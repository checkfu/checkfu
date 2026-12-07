import { forms } from "@checkfu/integrations/validate"
import { Field, Input, Select } from "@checkfu/ui/controls"
import { Schema } from "effect"
import { Html } from "effect/ui/html"

const endpointFields = new Set(["id", "name", "domain"])
const fields = forms.webhook.hmac_header.fields.filter(({ id }) => !endpointFields.has(id))

export const CustomWebhookFields = Html.component({
	name: "CustomWebhookFields",
	props: Schema.Struct({}),
	model: Schema.Void,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => undefined,
	update: ($) => $.model,
	view: (h) =>
		h.div.children(
			fields.map((field) =>
				Field(h, { id: `incoming-hmac-${field.id}`, label: field.label }, (attrs) => {
					const input = {
						...attrs,
						name: `verification.${field.id}`,
						...(field.required === true || field.id === "id_path" ? { required: "" } : {}),
					}
					return field.options === undefined
						? [
								Input(h).attrs({
									...input,
									...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
								}),
							]
						: [
								Select(h)
									.attrs(input)
									.children(
										h.option.attr("value", "").children("Choose a value"),
										field.options.map(({ value, label }) =>
											h.option.key(value).attr("value", value).children(label),
										),
									),
							]
				}),
			),
			Field(h, { id: "incoming-hmac-event", label: "Event to accept (optional)" }, (attrs) => [
				Input(h).attrs({ ...attrs, name: "event", placeholder: "task.changed" }),
			]),
		),
})
