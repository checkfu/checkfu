import { Button, Callout } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { agentStyles as styles } from "../agent-styles.ts"
import { ApiAgentDraft } from "../effect-ui/AgentReads.ts"

const Events = UiSchema.TaggedEnum({ Publish: {} })

export const AgentPublish = Html.component({
	name: "AgentPublish",
	props: Schema.Struct({
		draft: ApiAgentDraft,
		version: Schema.Finite,
		changed: Schema.Boolean,
		disabled: Schema.Boolean,
	}),
	model: Schema.Null,
	message: Events,
	events: Events,
}).make({
	init: () => null,
	update: { Publish: ($) => $.emit(Events.Publish()) },
	view: (h) => {
		const { draft, version } = h.props
		return h.div
			.attrs(sx(styles.fields))
			.children(
				h.h2.attrs(sx(styles.sectionTitle)).children("Unpublished draft"),
				h.p
					.attrs(sx(ui.hint))
					.children(
						`Draft based on version ${draft.base_version}. Publishing applies these changes to version ${version}. The form below shows the published version. Save draft adds your edits to the draft.`,
					),
				...Object.entries(draft.changes).map(([field, value]) =>
					h.div.children(
						h.strong.children(field.replaceAll("_", " ")),
						h.pre
							.attrs(sx(styles.preformatted))
							.children(
								value === null
									? "Clear"
									: typeof value === "string"
										? value
										: JSON.stringify(value, null, 2),
							),
					),
				),
				h.props.changed
					? Callout(h, "info", ["The draft changed. Reopen the editor to review it."])
					: null,
				Button(h, { type: "button" })
					.disabled(h.props.disabled)
					.on("click", Events.Publish())
					.children("Publish"),
			)
	},
})
