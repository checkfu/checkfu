import { PageHeader } from "@checkfu/ui/compact-page-header"
import { Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { artifactMountPath, artifactMountRow, readArtifactMount } from "../artifact-mount-setup.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { Navigate } from "../effect-ui/Navigation.ts"
import { artifactSetupSearch } from "../effect-ui/routes.ts"
import { AutomationForm } from "./AutomationForm.ts"

const Message = UiSchema.TaggedEnum({
	Saved: { id: Schema.String },
	OpenAutomations: {},
	OpenBlank: {},
})

export const ArtifactAutomationDraft = Html.component({
	name: "ArtifactAutomationDraft",
	props: Schema.Struct({ ...artifactSetupSearch, hasOtherSource: Schema.Boolean }),
	model: Schema.Null,
	message: Message,
	restore: false,
}).make({
	init: () => null,
	update: {
		OpenBlank: ($) => $.run(Navigate.make({ href: "/automations/new" })),
		OpenAutomations: ($) => $.run(Navigate.make({ href: "/automations" })),
		Saved: ($, { id }) => $.run(Navigate.make({ href: `/automations/${encodeURIComponent(id)}` })),
	},
	view: (h) => {
		const pin = readArtifactMount(h.props)
		return h.div.children(
			PageHeader(h, {
				title: "New automation",
				breadcrumb: [
					routeLink(h, "/automations", Message.OpenAutomations())
						.attrs(sx(ui.underlined))
						.children("Automations"),
				],
			}),
			!pin || h.props.hasOtherSource
				? Callout(h, "error", [
						h.p.children(
							pin
								? "Open the Artifact on its own to start an Automation draft."
								: "Choose an Artifact and a positive version number.",
						),
						routeLink(h, "/automations/new", Message.OpenBlank())
							.attrs(sx(ui.underlined))
							.children("Open automation setup"),
					])
				: AutomationForm(h, {
						props: {
							initial: null,
							seed: null,
							artifactSetup: {
								mount: artifactMountRow(pin),
								href: artifactMountPath("/automations/new", pin),
							},
						},
						onEmit: (event) =>
							event._tag === "Saved" ? Message.Saved({ id: event.id }) : undefined,
					}),
		)
	},
})
