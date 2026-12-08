import { automationGraphYaml } from "@checkfu/authoring/document"
import { AutomationGraph } from "@checkfu/sdk/Schemas"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Schema } from "effect"
import { Html } from "effect/ui/html"
import { WorkflowOverview } from "../workflow-overview.ts"

const decodeGraph = Schema.decodeUnknownSync(Schema.toEncoded(AutomationGraph))

export const AutomationVersionYaml = Html.component({
	name: "AutomationVersionYaml",
	props: WorkflowOverview.fields.definition,
	model: Schema.String,
	message: Schema.Never,
	restore: false,
}).make({
	init: ({ props }) => automationGraphYaml(decodeGraph(props)),
	update: {},
	view: (h, yaml) => h.pre.attrs(sx(ui.code, ui.preserveLines, ui.breakAnywhere)).children(yaml),
})
