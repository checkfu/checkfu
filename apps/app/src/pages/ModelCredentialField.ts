import type { ProviderCredentialId } from "@checkfu/sdk/Schemas"
import { Button, Field, Select } from "@checkfu/ui/controls"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { credentialLabels, isProviderCredentialId } from "../model-provider-credentials.ts"
import type { CredentialChoice } from "../model-provider-credentials.ts"

interface ModelCredentialFieldOptions<Message> {
	readonly id: string
	readonly selected: string | null | undefined
	readonly creating: boolean
	readonly model: string
	readonly keys: ReadonlyArray<CredentialChoice>
	readonly waiting: boolean
	readonly description: string
	readonly change: (id: ProviderCredentialId | null | undefined) => Message
	readonly refresh: Message
	readonly keyAction: View.Input<Message>
}

export function ModelCredentialField<Message>(
	h: Html.H<Message>,
	{
		id,
		selected,
		creating,
		model,
		keys,
		waiting,
		description,
		change,
		refresh,
		keyAction,
	}: ModelCredentialFieldOptions<Message>,
) {
	const labelFor = credentialLabels(keys)
	const workspace = model.trim() === "workspace-default" || model.trim() === "workspace-fast"
	const automatic = creating && !workspace
	const unavailable = typeof selected === "string" && !keys.some(({ id }) => id === selected)
	return Field(
		h,
		{
			id,
			label: "Model credential",
			description: workspace
				? "The workspace model supplies its credential. Clear any saved key selected here."
				: automatic
					? description +
						" Automatic uses the deployment key when configured, or a single matching saved key."
					: description,
		},
		(attrs) => [
			Select(h)
				.attrs(attrs)
				.value(selected ?? (automatic && selected === null ? "deployment" : ""))
				.on("change", ({ value }) =>
					value === ""
						? change(automatic ? undefined : null)
						: automatic && value === "deployment"
							? change(null)
							: isProviderCredentialId(value)
								? change(value)
								: undefined,
				)
				.children(
					h.option
						.attr("value", "")
						.children(
							workspace
								? "Workspace model credential"
								: automatic
									? "Automatic"
									: "Deployment credentials",
						),
					automatic
						? h.option.attr("value", "deployment").children("Deployment credentials")
						: null,
					unavailable ? h.option.attr("value", selected).children("Unavailable credential") : null,
					keys.map((key) => h.option.key(key.id).attr("value", key.id).children(labelFor(key))),
				),
			h.div.children(
				keyAction,
				Button(h, { type: "button", size: "sm", variant: "ghost" })
					.disabled(waiting)
					.on("click", refresh)
					.children("Refresh keys"),
			),
		],
	)
}
