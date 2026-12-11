import { actions, apiSetup } from "@checkfu/integrations/api"
import { catalogByKind } from "@checkfu/integrations/catalog"
import { OpenApiToolset } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { OpenApiSourceFields, PreviewOpenApi } from "../effect-ui/OpenApiPreview.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { catalogApiPreset } from "./CatalogApiPreset.ts"

const searchable = (text: string) => text.toLowerCase().replaceAll(/[_-]+/gu, " ")

const apps = catalogByKind.connector.flatMap(
	({ id, name, apiTools, namedApiActions, configuredApiActions }) => {
		if (apiTools !== true && namedApiActions !== true && configuredApiActions === undefined) {
			return []
		}
		const fields = configuredApiActions === undefined ? [] : (apiSetup(id)?.settings ?? [])
		const available = actions(id).flatMap(({ name, description }) => {
			const source = catalogApiPreset(id, { source: "curated", action: name })
			const declared = configuredApiActions?.find((action) => action.name === name)?.settings ?? []
			const settings = fields.filter(
				(field) => field.secret !== true && declared.includes(field.id),
			)
			return source === undefined && (settings.length === 0 || settings.length !== declared.length)
				? []
				: [{ name, description, source, settings }]
		})
		const linked = catalogApiPreset(id, { source: "linked" })
		if (available.length === 0 && linked === undefined) {
			return []
		}
		const app = `${id} ${name}`
		const searchTexts = [
			app,
			...available.map(({ name, description }) => `${app} ${name} ${description}`),
			...(linked?.operationIds.split(",") ?? []).map((operation) => `${app} ${operation}`),
		].map(searchable)
		return [{ id, name, available, linked, searchTexts }]
	},
)

const Selection = { toolset: Schema.toEncoded(OpenApiToolset) }
const Message = UiSchema.TaggedEnum({
	Search: { query: Schema.String },
	App: { app: Schema.String },
	Action: { action: Schema.String },
	Setting: { id: Schema.String, value: Schema.String },
	Use: Selection,
	UseLinked: { fields: OpenApiSourceFields },
})
const Events = UiSchema.TaggedEnum({
	Selected: Selection,
	Linked: { fields: OpenApiSourceFields },
})
const appOf = (app: string) => apps.find(({ id }) => id === app)
const actionOf = (app: string, action: string) =>
	appOf(app)?.available.find(({ name }) => name === action)
const settingsReady = (
	selection: ReturnType<typeof actionOf>,
	values: Readonly<Record<string, string>>,
) => selection?.settings.every(({ id }) => (values[id] ?? "").trim() !== "") === true

function previewSource(app: string, action: string, values: Readonly<Record<string, string>>) {
	const selection = actionOf(app, action)
	return (
		selection?.source ??
		(settingsReady(selection, values)
			? catalogApiPreset(app, { source: "curated", action, settings: values })
			: undefined)
	)
}
const styles = stylex.create({
	stack: { display: "grid", gap: space.sm },
	action: { justifySelf: "start" },
})

export const CatalogActionPicker = Html.component({
	name: "CatalogActionPicker",
	props: Schema.Struct({
		field: Schema.String,
		busy: Schema.Boolean,
		service: Schema.optional(Schema.String),
	}),
	model: Schema.Struct({
		search: Schema.String,
		app: Schema.String,
		action: Schema.String,
		settings: Schema.Record(Schema.String, Schema.String),
		attempt: Schema.Int,
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		preview: {
			query: PreviewOpenApi,
			args: ({ props, model }) => {
				const source = previewSource(props.service ?? model.app, model.action, model.settings)
				return source === undefined ? undefined : { ...source, attempt: model.attempt }
			},
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => ({ search: "", app: "", action: "", settings: {}, attempt: 0 }),
		update: {
			Search: ($, { query }) => $.evolve({ search: query }),
			App: ($, { app }) => $.evolve({ app, action: "", settings: {} }),
			Action: ($, { action }) =>
				$.evolve({
					action,
					settings: Object.fromEntries(
						(actionOf($.props.service ?? $.model.app, action)?.settings ?? []).map(
							({ id, default: value }) => [id, value ?? ""],
						),
					),
					attempt: $.model.attempt + 1,
				}),
			Setting: ($, { id, value }) =>
				$.evolve({ settings: { ...$.model.settings, [id]: value }, attempt: $.model.attempt + 1 }),
			Use: ($, { toolset }) => $.emit(Events.Selected({ toolset })),
			UseLinked: ($, { fields }) => $.emit(Events.Linked({ fields })),
		},
		view: (h, { search, app: selected, action, settings }) => {
			const { field, busy, service } = h.props
			const app = service ?? selected
			const selectedApp = appOf(app)
			const available = selectedApp?.available ?? []
			const choices =
				service === undefined ? available : available.filter(({ settings }) => settings.length > 0)
			const linked = service === undefined ? selectedApp?.linked : undefined
			if (service !== undefined && choices.length === 0) {
				return h.span.attr("hidden", "").children()
			}
			const terms = searchable(search).trim().split(/\s+/u)
			const matching =
				service === undefined
					? apps.filter(({ searchTexts }) =>
							searchTexts.some((text) => terms.every((term) => text.includes(term))),
						)
					: []
			const appOptions =
				selectedApp === undefined || matching.includes(selectedApp)
					? matching
					: [selectedApp, ...matching]
			const selection = actionOf(app, action)
			const source = previewSource(app, action, settings)
			const preview = h.queries.preview
			const waiting = source !== undefined && preview.waiting
			const result = source !== undefined && !waiting ? valueOf(preview) : undefined
			const toolset = result?.ok === true ? result.toolset : undefined
			const operation = toolset?.operations.length === 1 ? toolset.operations[0] : undefined
			const issue =
				source === undefined
					? settingsReady(selection, settings)
						? "Check the catalog settings."
						: undefined
					: waiting
						? undefined
						: (errorOf(preview) ?? (result?.ok === false ? result.message : undefined))
			return h.div.attrs(sx(styles.stack)).children(
				service !== undefined
					? null
					: Field(h, { id: `${field}-app-search`, label: "Search apps and actions" }, (attrs) => [
							Input(h)
								.attrs({ ...attrs, type: "search" })
								.value(search)
								.disabled(busy)
								.on("input", ({ value }) => Message.Search({ query: value })),
						]),
				service === undefined && matching.length === 0
					? h.p.attr("role", "status").children("No apps match your search.")
					: null,
				service !== undefined
					? null
					: Field(h, { id: `${field}-app`, label: "App" }, (attrs) => [
							Select(h)
								.attrs(attrs)
								.value(app)
								.disabled(busy)
								.on("change", ({ value }) => Message.App({ app: value }))
								.children(
									h.option.attr("value", "").attr("disabled", "").children("Choose an app"),
									...appOptions.map(({ id, name }) =>
										h.option.key(id).attr("value", id).children(name),
									),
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
				...(selection?.settings ?? []).map(({ id, label, help, choices }) =>
					Field(
						h,
						{ id: `${field}-setting-${id}`, label, ...(help === undefined ? {} : { help }) },
						(attrs) => [
							choices === undefined
								? Input(h)
										.attrs(attrs)
										.value(settings[id] ?? "")
										.disabled(busy)
										.on("input", ({ value }) => Message.Setting({ id, value }))
								: Select(h)
										.attrs(attrs)
										.value(settings[id] ?? "")
										.disabled(busy)
										.on("change", ({ value }) => Message.Setting({ id, value }))
										.children(
											h.option.attr("value", "").children(`Choose ${label.toLowerCase()}`),
											...choices.map(({ value, label }) =>
												h.option.key(value).attr("value", value).children(label),
											),
										),
						],
					),
				),
				waiting ? h.p.attr("role", "status").children("Loading action…") : null,
				issue === undefined ? null : Callout(h, "error", [issue]),
				toolset === undefined
					? null
					: operation?.name !== action
						? Callout(h, "error", ["The catalog action did not resolve to its expected operation."])
						: Button(h, { size: "sm", variant: "outline", style: styles.action })
								.disabled(busy)
								.on("click", Message.Use({ toolset }))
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
