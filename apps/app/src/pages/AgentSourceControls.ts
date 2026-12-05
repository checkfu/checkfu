import { Button } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import type { Html } from "effect/ui/html"
import { sourceStyles as styles } from "../agent-styles.ts"

export function ModeControl<M>(
	h: Html.H<M>,
	formLabel: "Form" | "Details",
	yaml: boolean,
	loading: boolean,
	disableForm: boolean,
	toggle: (yaml: boolean) => M,
) {
	return h.div
		.attrs({ role: "group", "aria-label": "Agent configuration view", ...sx(styles.row) })
		.children(
			Button(h, { size: "sm", variant: yaml ? "ghost" : "outline" })
				.attr("aria-pressed", !yaml ? "true" : "false")
				.disabled(loading || disableForm)
				.on("click", toggle(false))
				.children(formLabel),
			Button(h, { size: "sm", variant: yaml ? "outline" : "ghost" })
				.attr("aria-pressed", yaml ? "true" : "false")
				.disabled(loading)
				.on("click", toggle(true))
				.children("YAML"),
		)
}
