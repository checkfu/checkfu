import { AutomationNodeId, MAX_AUTOMATION_CONNECTIONS, OpenApiBaseUrl } from "@checkfu/sdk/Schemas"
import { Button, Field, Input } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"

const styles = stylex.create({
	rows: { display: "grid", gap: space.sm, marginBlockStart: space.sm },
	row: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.sm },
})
const Entries = Schema.Record(Schema.String, Schema.String)
const Events = UiSchema.TaggedEnum({
	Changed: { name: Schema.String, url: Schema.NullOr(Schema.String) },
})
const Message = UiSchema.TaggedEnum({
	Name: { text: Schema.String },
	Url: { text: Schema.String },
	Save: {},
	Remove: { name: Schema.String },
})
const Model = Schema.Struct({ name: Schema.String, url: Schema.String })
const validName = Schema.is(AutomationNodeId)
const validUrl = Schema.is(OpenApiBaseUrl)
const editing = { name: "", url: "" }

export const WorkflowConnectionsEditor = Html.component({
	name: "WorkflowConnectionsEditor",
	props: Schema.Struct({ connections: Entries, busy: Schema.Boolean }),
	model: Model,
	message: Message,
	events: Events,
	restore: false,
}).make({
	init: () => editing,
	update: {
		Name: ($, { text }) => $.evolve({ name: text }),
		Url: ($, { text }) => $.evolve({ url: text }),
		Save: ($) => {
			const name = $.model.name.trim()
			const url = $.model.url.trim()
			return validName(name) && validUrl(url) && !$.props.busy
				? $.evolve(editing).emit(Events.Changed({ name, url }))
				: $.model
		},
		Remove: ($, { name }) => $.emit(Events.Changed({ name, url: null })),
	},
	view: (h, model) => {
		const { connections, busy } = h.props
		const name = model.name.trim()
		const url = model.url.trim()
		const existing = Object.hasOwn(connections, name)
		const nameError = name !== "" && !validName(name)
		const urlError = url !== "" && !validUrl(url)
		return h.details.children(
			h.summary.attrs(sx(ui.label)).children("Named connections"),
			h.div.attrs(sx(styles.rows)).children(
				Object.entries(connections).map(([name, url]) =>
					h.div
						.key(name)
						.attrs(sx(styles.row))
						.children(
							h.code.attrs(sx(ui.code)).children(`connection:${name}`),
							h.span.attrs(sx(ui.body, ui.breakAnywhere)).children(url),
							Button(h, { size: "sm", variant: "outline" })
								.disabled(busy)
								.attr("aria-label", `Remove connection ${name}`)
								.on("click", Message.Remove({ name }))
								.children("Remove"),
						),
				),
				Field(
					h,
					{
						id: "workflow-connection-name",
						label: "Connection name",
						...(nameError
							? {
									error:
										"Start with a lowercase letter. Use lowercase letters, digits or underscores.",
								}
							: {}),
					},
					(attrs) => [
						Input(h)
							.attrs({ ...attrs, spellcheck: "false" })
							.value(model.name)
							.disabled(busy)
							.on("input", ({ value }) => Message.Name({ text: value })),
					],
				),
				Field(
					h,
					{
						id: "workflow-connection-url",
						label: "Server URL",
						...(urlError
							? { error: "Enter a public HTTPS address without a query or fragment." }
							: {}),
					},
					(attrs) => [
						Input(h)
							.attrs({ ...attrs, spellcheck: "false", inputmode: "url" })
							.value(model.url)
							.disabled(busy)
							.on("input", ({ value }) => Message.Url({ text: value })),
					],
				),
				Button(h, { size: "sm", variant: "outline" })
					.disabled(
						busy ||
							!validName(name) ||
							!validUrl(url) ||
							(!existing && Object.keys(connections).length >= MAX_AUTOMATION_CONNECTIONS),
					)
					.on("click", Message.Save())
					.children(existing ? "Update connection" : "Add connection"),
			),
		)
	},
})
