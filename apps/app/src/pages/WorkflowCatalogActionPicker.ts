import { catalogByKind } from "@checkfu/integrations/catalog"
import { Field, Select } from "@checkfu/ui/controls"
import { Schema } from "effect"
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { OpenApiSourceFields } from "../effect-ui/OpenApiPreview.ts"
import { catalogApiPreset } from "./CatalogApiPreset.ts"

const apps = catalogByKind.connector.flatMap(({ id, name, apiTools }) => {
	const source = apiTools === true ? catalogApiPreset(id, { source: "curated" }) : undefined
	return source === undefined ? [] : [{ id, name, source }]
})
const Message = UiSchema.TaggedEnum({ Select: { app: Schema.String } })
const Events = UiSchema.TaggedEnum({ Selected: { source: OpenApiSourceFields } })

export const WorkflowCatalogActionPicker = Html.component({
	name: "WorkflowCatalogActionPicker",
	props: Schema.Struct({ field: Schema.String, busy: Schema.Boolean }),
	model: Schema.String,
	message: Message,
	events: Events,
	restore: false,
}).make({
	init: () => "",
	update: {
		Select: ($, { app }) => {
			const source = apps.find(({ id }) => id === app)?.source
			return source === undefined ? $.model : $.set(app).emit(Events.Selected({ source }))
		},
	},
	view: (h, app) =>
		Field(h, { id: `${h.props.field}-app`, label: "App" }, (attrs) => [
			Select(h)
				.attrs(attrs)
				.value(app)
				.disabled(h.props.busy)
				.on("change", ({ value }) => Message.Select({ app: value }))
				.children(
					h.option.attr("value", "").attr("disabled", "").children("Choose an app"),
					...apps.map(({ id, name }) => h.option.key(id).attr("value", id).children(name)),
				),
		]),
})
