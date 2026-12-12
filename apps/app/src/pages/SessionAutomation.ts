import { Description, DescriptionList } from "@checkfu/ui/collection"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { automationPath, automationRunPathOf } from "../automation-run-path.ts"
import { routeLink } from "../effect-ui/Collection.ts"

const Message = UiSchema.TaggedEnum({ Link: { href: Schema.String } })

export const SessionAutomation = Html.component({
	name: "SessionAutomation",
	props: Schema.Struct({
		automationId: Schema.String,
		runId: Schema.String,
		origin: Schema.String,
	}),
	model: Schema.Void,
	message: Message,
	events: Message,
	restore: false,
}).make({
	init: () => undefined,
	update: ($, message) => $.emit(message),
	view: (h) => {
		const { automationId, runId, origin } = h.props
		const runPath = automationRunPathOf({ automation_id: automationId, run_id: runId })
		const run = origin.split(/[?#]/u, 1)[0] === runPath ? origin : runPath
		const link = (href: string, label: string) =>
			routeLink(h, href, Message.Link({ href })).attrs(sx(ui.underlined)).children(label)
		return DescriptionList(h, [
			...Description(h, "Automation", [link(automationPath(automationId), "Open automation")]),
			...(run === undefined ? [] : Description(h, "Run", [link(run, "Open run")])),
		])
	},
})
