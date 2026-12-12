import { forms } from "@checkfu/integrations/validate"
import { CustomWebhookVerificationKind } from "@checkfu/sdk/InboundSources"
import { Field, Input } from "@checkfu/ui/controls"
import { Schema } from "effect"
import { Html } from "effect/ui/html"
import { GuidedIntegrationField } from "./GuidedIntegrationField.ts"

const endpointFields = new Set(["id", "name", "domain"])

export const CustomWebhookFields = Html.component({
	name: "CustomWebhookFields",
	props: Schema.Struct({ kind: CustomWebhookVerificationKind }),
	model: Schema.Void,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => undefined,
	update: ($) => $.model,
	view: (h) =>
		h.div.children(
			forms.webhook[h.props.kind].fields
				.filter(({ id }) => !endpointFields.has(id))
				.map((field) =>
					GuidedIntegrationField(h, field, {
						id: `incoming-${h.props.kind === "hmac_header" ? "hmac" : "token"}-${field.id}`,
						name: `verification.${field.id}`,
						required: field.required === true || field.id === "id_path",
					}),
				),
			Field(h, { id: "incoming-hmac-event", label: "Event to accept (optional)" }, (attrs) => [
				Input(h).attrs({ ...attrs, name: "event", placeholder: "task.changed" }),
			]),
		),
})
