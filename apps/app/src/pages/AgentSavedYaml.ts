import { CopyButton } from "@checkfu/ui/clipboard"
import { Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Schema } from "effect"
import { Html } from "effect/ui/html"
import { sourceStyles } from "../agent-definition-styles.ts"

export const AgentSavedYaml = Html.component({
	name: "AgentSavedYaml",
	props: Schema.Struct({
		text: Schema.NullOr(Schema.String),
		error: Schema.NullOr(Schema.String),
		loading: Schema.Boolean,
	}),
	model: Schema.Void,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => undefined,
	update: ($) => $.model,
	view: (h) => {
		const { text, error, loading } = h.props
		return h.section
			.attrs({ "aria-label": "Agent YAML", ...sx(sourceStyles.section) })
			.children(
				error === null ? null : Callout(h, "error", [error]),
				text === null
					? loading
						? h.p
								.attrs({ role: "status", ...sx(sourceStyles.description) })
								.children("Loading YAML…")
						: null
					: [
							h.div
								.attrs(sx(sourceStyles.toolbar))
								.children(
									h.span.attrs(sx(ui.label)).children("Agent definition"),
									CopyButton(h, { props: { value: text, label: "Copy agent YAML" } }),
								),
							h.pre.attrs(sx(sourceStyles.preview)).children(h.code.children(text)),
						],
			)
	},
})
