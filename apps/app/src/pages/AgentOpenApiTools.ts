import { configuredToolPermission } from "@checkfu/domain/Mcp"
import { MAX_OPENAPI_TOOLSETS, McpServerName } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Schema } from "effect"
import { toolStyles as styles } from "../agent-tool-styles.ts"
import { OpenApiInput } from "../effect-ui/AgentData.ts"
import { OpenApiToolset } from "../effect-ui/AgentReads.ts"
import {
	OpenApiSourceFields as SourceFields,
	OpenApiSourceKind as Source,
	PreviewOpenApi as Preview,
} from "../effect-ui/OpenApiPreview.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { catalogApiPreset } from "./CatalogApiPreset.ts"

const CatalogActionPicker = Component.lazy("CatalogActionPicker", () =>
	import("./CatalogActionPicker.ts").then(({ CatalogActionPicker }) => CatalogActionPicker),
)

const Permission = Schema.Literals(["excluded", "always_ask", "review", "always_allow"])
const Selection = Schema.Struct({ name: Schema.String, policy: Permission })
const Selections = Schema.Array(Selection)
const initialSource: typeof SourceFields.Type = {
	name: "",
	source: "json",
	address: "",
	json: "",
	base: "",
	operationIds: "",
}
const validName = Schema.is(McpServerName)

const Inputs = Schema.Array(OpenApiInput)
const Events = UiSchema.TaggedEnum({ Changed: { apis: Inputs } })
const Message = UiSchema.TaggedEnum({
	Edit: { name: Schema.String },
	Remove: { name: Schema.String },
	New: {},
	Field: {
		key: Schema.Literals(["name", "address", "json", "base", "operationIds"]),
		value: Schema.String,
	},
	Source: { source: Source },
	CatalogDocument: { fields: SourceFields },
	CatalogAction: { toolset: OpenApiToolset },
	Preview: {},
	Choose: { selection: Selection },
	Apply: { toolset: OpenApiToolset },
})
const idle = {
	fields: initialSource,
	current: null,
	saved: null,
	requested: false,
	selections: [],
}

function selectedToolset(
	toolset: typeof OpenApiToolset.Type,
	selections: typeof Selections.Type,
): typeof OpenApiToolset.Type {
	const operations = toolset.operations.filter(({ name }) =>
		selections.some((entry) => entry.name === name && entry.policy !== "excluded"),
	)
	const configs = selections.flatMap(({ name, policy }) =>
		(policy === "always_allow" || policy === "review") &&
		operations.some((operation) => operation.name === name)
			? [{ name, permission_policy: { type: policy } }]
			: [],
	)
	return {
		type: "openapi_toolset",
		name: toolset.name,
		base_url: toolset.base_url,
		operations,
		default_config: { permission_policy: { type: "always_ask" } },
		configs,
	}
}

export const AgentOpenApiTools = Html.component({
	name: "AgentOpenApiTools",
	props: Schema.Struct({
		apis: Inputs,
		serverNames: Schema.Array(Schema.String),
		service: Schema.optional(Schema.String),
	}),
	model: Schema.Struct({
		fields: SourceFields,
		current: Schema.NullOr(Schema.String),
		saved: Schema.NullOr(OpenApiToolset),
		requested: Schema.Boolean,
		attempt: Schema.Int,
		selections: Selections,
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		preview: {
			query: Preview,
			args: ({ model }) =>
				model.requested ? { ...model.fields, attempt: model.attempt } : undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: ({ props }) => {
			const fields = props.service === undefined ? undefined : catalogApiPreset(props.service)
			return { ...idle, attempt: 0, ...(fields === undefined ? {} : { fields, requested: true }) }
		},
		update: {
			Edit: ($, { name }) => {
				const tool = $.props.apis.find((api) => api.name === name)
				const saved = Schema.decodeUnknownOption(OpenApiToolset)(tool)
				if (saved._tag === "None") {
					return $.model
				}
				return $.evolve({
					...idle,
					current: name,
					fields: { ...initialSource, name, base: saved.value.base_url },
					saved: saved.value,
					selections: saved.value.operations.map(({ name, method }) => {
						const permission = configuredToolPermission(saved.value, name, method)
						return {
							name,
							policy:
								permission === "allow"
									? "always_allow"
									: permission === "review"
										? "review"
										: permission === "ask"
											? "always_ask"
											: "excluded",
						}
					}),
				})
			},
			Remove: ($, { name }) =>
				$.evolve($.model.current === name ? idle : {}).emit(
					Events.Changed({ apis: $.props.apis.filter((api) => api.name !== name) }),
				),
			New: ($) => $.evolve(idle),
			Field: ($, { key, value }) =>
				$.evolve({
					fields: {
						...$.model.fields,
						...(key === "address" || key === "json"
							? { responseSchemas: true, pathItem: undefined, omitQueryParameters: undefined }
							: {}),
						[key]: value,
					},
					saved: null,
					requested: false,
					selections: [],
				}),
			Source: ($, { source }) =>
				$.evolve({
					fields: {
						...$.model.fields,
						source,
						responseSchemas: true,
						pathItem: undefined,
						omitQueryParameters: undefined,
					},
					saved: null,
					requested: false,
					selections: [],
				}),
			CatalogDocument: ($, { fields }) =>
				$.evolve({
					fields,
					requested: true,
					attempt: $.model.attempt + 1,
					saved: null,
					selections: [],
				}),
			CatalogAction: ($, { toolset }) =>
				$.evolve({
					...idle,
					fields: { ...initialSource, name: toolset.name, base: toolset.base_url },
					saved: toolset,
				}),
			Preview: ($) =>
				$.evolve({ requested: true, attempt: $.model.attempt + 1, saved: null, selections: [] }),
			Choose: ($, { selection }) =>
				$.evolve({
					selections: [
						...$.model.selections.filter(({ name }) => name !== selection.name),
						selection,
					],
				}),
			Apply: ($, { toolset }) => {
				const next = selectedToolset(toolset, $.model.selections)
				if (next.operations.length === 0) {
					return $.model
				}
				const apis =
					$.model.current === null
						? [...$.props.apis, next]
						: $.props.apis.map((api) => (api.name === $.model.current ? next : api))
				return $.evolve(idle).emit(Events.Changed({ apis }))
			},
		},
		view: (h, model) => {
			const { apis, serverNames } = h.props
			const { fields, current, saved, selections } = model
			const result = model.requested ? valueOf(h.queries.preview) : undefined
			const waiting = h.queries.preview.waiting
			const toolset = waiting
				? undefined
				: (saved ?? (result?.ok === true ? result.toolset : undefined))
			const error = model.requested
				? (errorOf(h.queries.preview) ?? (result?.ok === false ? result.message : undefined))
				: undefined
			const name = fields.name.trim()
			const nameTaken =
				serverNames.includes(name) || apis.some((api) => api.name === name && name !== current)
			const nameProblem = nameTaken
				? "That name is already in use."
				: name !== "" && !validName(name)
					? "Use up to 32 letters, digits, hyphens and single underscores."
					: undefined
			const room = current !== null || apis.length < MAX_OPENAPI_TOOLSETS
			const service = h.props.service
			const linked =
				current === null &&
				service !== undefined &&
				fields.name === service &&
				fields.source === "json"
					? catalogApiPreset(service, { source: "linked" })
					: undefined
			const canPreview =
				room &&
				validName(name) &&
				!nameTaken &&
				(fields.source === "json" ? fields.json.trim() !== "" : fields.address.trim() !== "")
			const textField = (
				key: "name" | "address" | "base" | "operationIds",
				label: string,
				problem?: string,
			) =>
				Field(
					h,
					{ id: `openapi-${key}`, label, ...(problem === undefined ? {} : { error: problem }) },
					(attrs) => [
						Input(h)
							.attrs(attrs)
							.value(fields[key])
							.on("input", ({ value }) => Message.Field({ key, value })),
					],
				)
			return h.div.attrs(sx(styles.stack)).children(
				apis.map((api) =>
					h.div
						.key(api.name)
						.attrs(sx(styles.row))
						.children(
							h.span.attrs(sx(ui.label)).children(api.name),
							"operations" in api
								? Button(h, { type: "button", size: "sm", variant: "outline" })
										.on("click", Message.Edit({ name: api.name }))
										.children(`Review ${api.name}`)
								: null,
							Button(h, { type: "button", size: "sm", variant: "ghost" })
								.on("click", Message.Remove({ name: api.name }))
								.children(`Remove ${api.name}`),
						),
				),
				!room
					? h.p
							.attrs(sx(ui.controlHint))
							.children(`This Agent already has ${MAX_OPENAPI_TOOLSETS} OpenAPI toolsets.`)
					: h.div.attrs(sx(styles.toolCard)).children(
							service === undefined || current !== null
								? null
								: h.div.key(service).children(
										CatalogActionPicker(h, {
											props: { field: "agent-catalog", busy: waiting, service },
											onEmit: { Selected: Message.CatalogAction, Linked: () => undefined },
										}),
									),
							textField("name", "Toolset name", nameProblem),
							Field(h, { id: "openapi-source", label: "Document source" }, (attrs) => [
								Select(h)
									.attrs(attrs)
									.value(fields.source)
									.on("change", ({ value }) =>
										Message.Source({ source: value === "url" ? "url" : "json" }),
									)
									.children(
										h.option.attr("value", "json").children("Paste JSON or YAML"),
										h.option.attr("value", "url").children("Public HTTPS URL"),
									),
							]),
							fields.source === "url"
								? textField("address", "Document URL")
								: Field(h, { id: "openapi-json", label: "OpenAPI document" }, (attrs) => [
										Textarea(h, { style: ui.code })
											.attrs({ ...attrs, rows: "6" })
											.value(fields.json)
											.on("input", ({ value }) => Message.Field({ key: "json", value })),
									]),
							h.details.children(
								h.summary.attrs(sx(styles.operationsToggle)).children("Import options"),
								textField("base", "API base URL (optional)"),
								textField("operationIds", "Operation IDs (optional, comma-separated)"),
							),
							h.div.attrs(sx(styles.row)).children(
								linked === undefined || nameTaken || !validName(name)
									? null
									: Button(h, { type: "button", size: "sm", variant: "ghost" })
											.on("click", Message.CatalogDocument({ fields: linked }))
											.children("Use linked OpenAPI document"),
								Button(h, { type: "button", size: "sm", variant: "outline" })
									.disabled(waiting || !canPreview)
									.on("click", Message.Preview())
									.children(waiting ? "Reading document…" : "Preview operations"),
								current === null
									? null
									: Button(h, { type: "button", size: "sm", variant: "ghost" })
											.on("click", Message.New())
											.children("Add another toolset"),
							),
							error === undefined ? null : Callout(h, "error", [error]),
							toolset === undefined
								? null
								: h.div.attrs(sx(styles.stack)).children(
										h.code.attrs(sx(ui.codeSmall)).children(toolset.base_url),
										h.ul.attrs(sx(styles.previewList)).children(
											toolset.operations.map(({ name, method, path, parameters, body }) => {
												const policy =
													selections.find((entry) => entry.name === name)?.policy ?? "excluded"
												const inputs = parameters.map(
													(parameter) =>
														`${parameter.name} (${parameter.in}${parameter.required ? ", required" : ""})`,
												)
												if (body !== undefined) {
													inputs.push(
														`${body.content_type} body${body.required ? " (required)" : ""}`,
													)
												}
												return h.li
													.key(name)
													.attrs(sx(styles.previewItem))
													.children(
														h.div
															.attrs(sx(styles.stack))
															.children(
																h.span.attrs(sx(ui.label)).children(name),
																h.code
																	.attrs(sx(ui.codeSmall))
																	.children(`${method.toUpperCase()} ${path}`),
																inputs.length === 0
																	? null
																	: h.span.attrs(sx(ui.controlHint)).children(inputs.join(" · ")),
															),
														Select(h)
															.attrs({
																id: `openapi-policy-${name}`,
																"aria-label": `Permission for ${name}`,
															})
															.value(policy)
															.on("change", ({ value }) =>
																Message.Choose({
																	selection: {
																		name,
																		policy:
																			value === "always_allow" ||
																			value === "always_ask" ||
																			value === "review"
																				? value
																				: "excluded",
																	},
																}),
															)
															.children(
																h.option.attr("value", "excluded").children("Excluded"),
																h.option.attr("value", "always_ask").children("Ask first"),
																h.option
																	.attr("value", "review")
																	.children("Review first (fail closed)"),
																h.option.attr("value", "always_allow").children("Always run"),
															),
													)
											}),
										),
										Button(h, { type: "button", size: "sm", variant: "outline" })
											.disabled(
												nameTaken || !selections.some(({ policy }) => policy !== "excluded"),
											)
											.on("click", Message.Apply({ toolset }))
											.children("Use selected operations"),
									),
						),
			)
		},
	})
	.pipe(Component.provide([Preview.layer]))
