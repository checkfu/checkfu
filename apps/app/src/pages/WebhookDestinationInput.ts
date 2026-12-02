import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { Field, Input } from "@checkfu/ui/controls"
import type { Html } from "@effect/ui/html"

export const DestinationInput = <M>(
	h: Html.H<M>,
	value: string,
	disabled: boolean,
	onChange: (value: string) => M,
) =>
	Field(
		h,
		{
			id: "webhook-destination",
			label: "Destination URL",
			...(value.trim() !== "" && parsePublicHttpsWebhookUrl(value) === null
				? { error: "Enter a public HTTPS URL." }
				: {}),
		},
		(attrs) => [
			Input(h)
				.attrs({
					...attrs,
					value,
					placeholder: "https://hooks.example.com/checkfu",
				})
				.disabled(disabled)
				.on("input", ({ value }) => onChange(value)),
		],
	)
