import { Button } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import type { Html } from "effect/ui/html"
import { color, radius, space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"

const styles = stylex.create({
	row: {
		display: "inline-flex",
		gap: space.xs,
		borderRadius: radius.lg,
		borderStyle: "solid",
		borderWidth: 1,
		borderColor: color.border,
		backgroundColor: `color-mix(in oklab, ${color.muted} 60%, transparent)`,
		padding: space.half,
	},
})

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
