import { forms } from "@checkfu/integrations/validate"
import { Field, Input } from "@checkfu/ui/controls"
import { Schema } from "effect"
import { Html } from "effect/ui/html"
import { GuidedIntegrationField } from "./GuidedIntegrationField.ts"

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
				GuidedIntegrationField(h, field, {
					id: `incoming-hmac-${field.id}`,
					name: `verification.${field.id}`,
					required: field.required === true || field.id === "id_path",
				}),
			),
			Field(h, { id: "incoming-hmac-event", label: "Event to accept (optional)" }, (attrs) => [
				Input(h).attrs({ ...attrs, name: "event", placeholder: "task.changed" }),
			]),
		),
})
