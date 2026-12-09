import { actions } from "@checkfu/integrations/api"
import { catalogByKind } from "@checkfu/integrations/catalog"
import { OpenApiOperation } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Select } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { OpenApiSourceFields, PreviewOpenApi } from "../effect-ui/OpenApiPreview.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { catalogApiPreset } from "./CatalogApiPreset.ts"

const apps = catalogByKind.connector.flatMap(({ id, name, apiTools }) => {
	if (apiTools !== true) {
		return []
	}
	const available = actions(id).flatMap(({ name, description }) => {
		const source = catalogApiPreset(id, { source: "curated", action: name })
		return source === undefined ? [] : [{ name, description, source }]
	})
	const linked = catalogApiPreset(id, { source: "linked" })
	return available.length === 0 && linked === undefined ? [] : [{ id, name, available, linked }]
})

const Selection = { url: Schema.String, operation: Schema.toEncoded(OpenApiOperation) }
const Message = UiSchema.TaggedEnum({
	App: { app: Schema.String },
	Action: { action: Schema.String },
	Use: Selection,
	UseLinked: { fields: OpenApiSourceFields },
})
const Events = UiSchema.TaggedEnum({
	Selected: Selection,
	Linked: { fields: OpenApiSourceFields },
})
const appOf = (app: string) => apps.find(({ id }) => id === app)
const styles = stylex.create({
	stack: { display: "grid", gap: space.sm },
	action: { justifySelf: "start" },
})

export const WorkflowCatalogActionPicker = Html.component({
	name: "WorkflowCatalogActionPicker",
	props: Schema.Struct({ field: Schema.String, busy: Schema.Boolean }),
	model: Schema.Struct({ app: Schema.String, action: Schema.String, attempt: Schema.Int }),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		preview: {
			query: PreviewOpenApi,
			args: ({ model }) => {
				const source = appOf(model.app)?.available.find(({ name }) => name === model.action)?.source
				return source === undefined ? undefined : { ...source, attempt: model.attempt }
			},
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => ({ app: "", action: "", attempt: 0 }),
		update: {
			App: ($, { app }) => $.evolve({ app, action: "" }),
			Action: ($, { action }) => $.evolve({ action, attempt: $.model.attempt + 1 }),
			Use: ($, { url, operation }) => $.emit(Events.Selected({ url, operation })),
			UseLinked: ($, { fields }) => $.emit(Events.Linked({ fields })),
		},
		view: (h, { app, action }) => {
			const { field, busy } = h.props
			const selectedApp = appOf(app)
			const choices = selectedApp?.available ?? []
			const linked = selectedApp?.linked
			const preview = h.queries.preview
			const waiting = action !== "" && preview.waiting
			const result = action !== "" && !waiting ? valueOf(preview) : undefined
			const toolset = result?.ok === true ? result.toolset : undefined
			const operation = toolset?.operations.length === 1 ? toolset.operations[0] : undefined
			const issue =
				action === "" || waiting
					? undefined
					: (errorOf(preview) ?? (result?.ok === false ? result.message : undefined))
			return h.div.attrs(sx(styles.stack)).children(
				Field(h, { id: `${field}-app`, label: "App" }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value(app)
						.disabled(busy)
						.on("change", ({ value }) => Message.App({ app: value }))
						.children(
							h.option.attr("value", "").attr("disabled", "").children("Choose an app"),
							...apps.map(({ id, name }) => h.option.key(id).attr("value", id).children(name)),
						),
				]),
				choices.length === 0
					? null
					: Field(h, { id: `${field}-app-action`, label: "Action" }, (attrs) => [
							Select(h)
								.attrs(attrs)
								.value(action)
								.disabled(busy)
								.on("change", ({ value }) => Message.Action({ action: value }))
								.children(
									h.option.attr("value", "").attr("disabled", "").children("Choose an action"),
									...choices.map(({ name, description }) =>
										h.option.key(name).attr("value", name).children(description),
									),
								),
						]),
				waiting ? h.p.attr("role", "status").children("Loading action…") : null,
				issue === undefined ? null : Callout(h, "error", [issue]),
				toolset === undefined
					? null
					: operation?.name !== action
						? Callout(h, "error", ["The catalog action did not resolve to its expected operation."])
						: Button(h, { size: "sm", variant: "outline", style: styles.action })
								.disabled(busy)
								.on("click", Message.Use({ url: toolset.base_url, operation }))
								.children("Use catalog action"),
				linked === undefined
					? null
					: Button(h, { size: "sm", variant: "ghost", style: styles.action })
							.disabled(busy || waiting)
							.on("click", Message.UseLinked({ fields: linked }))
							.children("Use linked OpenAPI document"),
			)
		},
	})
	.pipe(Component.provide([PreviewOpenApi.layer]))
