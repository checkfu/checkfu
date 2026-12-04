import { PageHeader } from "@checkfu/ui/compact-page-header"
import { Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { artifactMountPath, artifactMountRow, readArtifactMount } from "../artifact-mount-setup.ts"
import { routeLink } from "../effect-ui/Collection.ts"
import { hrefWith, Navigate } from "../effect-ui/Navigation.ts"
import { automationMountSearch } from "../effect-ui/routes.ts"
import { AutomationForm } from "./AutomationForm.ts"

const Message = UiSchema.TaggedEnum({
	Saved: { id: Schema.String },
	OpenAutomations: {},
	OpenBlank: {},
})

export const MountAutomationDraft = Html.component({
	name: "MountAutomationDraft",
	props: Schema.Struct({ ...automationMountSearch, hasOtherSource: Schema.Boolean }),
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
		const { file, artifact, artifact_version, artifact_use, hasOtherSource } = h.props
		const pin = readArtifactMount(h.props)
		const conflicting =
			hasOtherSource ||
			(file !== undefined &&
				(artifact !== undefined || artifact_version !== undefined || artifact_use !== undefined))
		const mountSetup =
			file !== undefined && file.trim() !== ""
				? {
						mount: { type: "file" as const, key: file, fileId: file, mountPath: "" },
						href: hrefWith("/automations/new", { file }),
					}
				: pin === undefined
					? undefined
					: {
							mount: artifactMountRow(pin),
							href: artifactMountPath("/automations/new", pin),
						}
		return h.div.children(
			PageHeader(h, {
				title: "New automation",
				breadcrumb: [
					routeLink(h, "/automations", Message.OpenAutomations())
						.attrs(sx(ui.underlined))
						.children("Automations"),
				],
			}),
			conflicting || mountSetup === undefined
				? Callout(h, "error", [
						h.p.children(
							conflicting
								? "Open one resource on its own to start an Automation draft."
								: file !== undefined
									? "Choose a saved file."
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
							mountSetup,
						},
						onEmit: (event) =>
							event._tag === "Saved" ? Message.Saved({ id: event.id }) : undefined,
					}),
		)
	},
})
