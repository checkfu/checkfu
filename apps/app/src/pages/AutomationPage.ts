import { Schema } from "effect"
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { DashboardRoute } from "../effect-ui/routes.ts"

const Overview = Component.lazy("Automation", () =>
	import("./Automation.ts").then(({ Automation }) => Automation),
)
const SavedVersion = Component.lazy("AutomationVersion", () =>
	import("./AutomationVersionHistory.ts").then(({ AutomationVersion }) => AutomationVersion),
)

export const AutomationPage = Html.component({
	name: "AutomationPage",
	props: DashboardRoute.cases.Automation,
	model: Schema.Null,
	message: Schema.Never,
	restore: false,
}).make({
	init: () => null,
	update: {},
	view: (h) => {
		const {
			params: { id },
			search: { version, run, draft, poll_source, ...history },
		} = h.props
		const loading = () => h.p.attr("role", "status").children("Loading Automation…")
		return version === undefined
			? Overview(h, {
					key: id,
					props: {
						id,
						...history,
						...(draft === undefined ? {} : { draft }),
						...(poll_source === undefined ? {} : { poll_source }),
					},
					fallback: loading,
				})
			: SavedVersion(h, {
					key: version,
					props: { id, ...history, version, ...(run === undefined ? {} : { run }) },
					fallback: loading,
				})
	},
})
