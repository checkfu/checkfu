import type { ProviderCredentialId, ProviderCredentialProvider } from "@checkfu/sdk/Schemas"
import { Button, Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { credentialLabels, isProviderCredentialId } from "../model-provider-credentials.ts"

interface ModelCredentialFieldOptions<Message> {
	readonly id: string
	readonly selected: string
	readonly keys: ReadonlyArray<{
		readonly id: string
		readonly display_name: string
		readonly provider: ProviderCredentialProvider
	}>
	readonly waiting: boolean
	readonly description: string
	readonly change: (id: ProviderCredentialId | null) => Message
	readonly refresh: Message
	readonly keyAction?: View.Input<Message>
}

export function ModelCredentialField<Message>(
	h: Html.H<Message>,
	{
		id,
		selected,
		keys,
		waiting,
		description,
		change,
		refresh,
		keyAction,
	}: ModelCredentialFieldOptions<Message>,
) {
	const labelFor = credentialLabels(keys)
	const unavailable = selected !== "" && !keys.some(({ id }) => id === selected)
	return Field(h, { id, label: "Model credential", description }, (attrs) => [
		Select(h)
			.attrs(attrs)
			.value(selected)
			.on("change", ({ value }) =>
				value === "" || isProviderCredentialId(value) ? change(value || null) : undefined,
			)
			.children(
				h.option.attr("value", "").children("Deployment credentials"),
				unavailable ? h.option.attr("value", selected).children("Unavailable credential") : null,
				keys.map((key) => h.option.key(key.id).attr("value", key.id).children(labelFor(key))),
			),
		h.div.children(
			keyAction ??
				h.a
					.attrs({
						href: "/vaults#provider-credentials",
						target: "_blank",
						rel: "noopener",
						...sx(ui.link),
					})
					.children("Manage provider keys (new tab)"),
			Button(h, { type: "button", size: "sm", variant: "ghost" })
				.disabled(waiting)
				.on("click", refresh)
				.children("Refresh keys"),
		),
	])
}
