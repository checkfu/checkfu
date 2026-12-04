import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { harnessLabel } from "../harness-labels.ts"

const Runtime = { harness: Schema.String, model: Schema.String }

export const AutomationRuntimeNotice = Html.component({
	name: "AutomationRuntimeNotice",
	props: Schema.Struct({
		source: Schema.Struct(Runtime),
		scheduled: Schema.Struct({ ...Runtime, version: Schema.Finite }),
	}),
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: ($) => $.model,
	view: (h) => {
		const { source, scheduled } = h.props
		return h.p
			.attrs(sx(ui.hint))
			.children(
				`The source session uses ${harnessLabel(source.harness)} with ${source.model}. Scheduled runs use agent v${scheduled.version} with ${harnessLabel(scheduled.harness)} and ${scheduled.model}.`,
			)
	},
})
