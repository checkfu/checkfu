import { parsePublicHttpsWebhookUrl } from "@checkfu/sdk/WebhookUrl"
import { Field, Input } from "@checkfu/ui/controls"
import type { Html } from "effect/ui/html"
import { FocusOnMount } from "../effect-ui/FocusOnMount.ts"

export const DestinationInput = <M>(
	h: Html.H<M>,
	{
		value,
		disabled,
		focus = false,
		onChange,
	}: {
		readonly value: string
		readonly disabled: boolean
		readonly focus?: boolean
		readonly onChange: (value: string) => M
	},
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
				.onMount(FocusOnMount({ enabled: focus, preserveFormFocus: true }))
				.attrs({
					...attrs,
					value,
					placeholder: "https://hooks.example.com/checkfu",
				})
				.disabled(disabled)
				.on("input", ({ value }) => onChange(value)),
		],
	)
