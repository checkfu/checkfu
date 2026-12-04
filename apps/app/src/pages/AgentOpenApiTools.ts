import { configuredToolPermission } from "@checkfu/domain/Mcp/ToolPermission"
import { MAX_OPENAPI_DOCUMENT_BYTES } from "@checkfu/sdk/Api"
import { MAX_OPENAPI_TOOLSETS, McpServerName } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { OpenApiPreview } from "../../../api/src/OpenApi/Preview.ts"
import { toolStyles as styles } from "../agent-styles.ts"
import { OpenApiInput } from "../effect-ui/AgentData.ts"
import { OpenApiToolset } from "../effect-ui/AgentReads.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"

const Source = Schema.Literals(["json", "url"])
const Permission = Schema.Literals(["excluded", "always_ask", "always_allow"])
const Selection = Schema.Struct({ name: Schema.String, policy: Permission })
const Selections = Schema.Array(Selection)
const SourceFields = Schema.Struct({
	name: Schema.String,
	source: Source,
	address: Schema.String,
	json: Schema.String,
	base: Schema.String,
	operationIds: Schema.String,
})
const initialSource: typeof SourceFields.Type = {
	name: "",
	source: "json",
	address: "",
	json: "",
	base: "",
	operationIds: "",
}
const systemError = "Operations could not be previewed. Try again."
const validName = Schema.is(McpServerName)
const decode = Schema.decodeUnknownSync(OpenApiPreview)
const readDocument = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

const loadPreview = async (
	{ name, source, address, json, base, operationIds }: typeof SourceFields.Type,
	signal: AbortSignal,
) => {
	if (source === "json" && new TextEncoder().encode(json).byteLength > MAX_OPENAPI_DOCUMENT_BYTES) {
		throw new Error("Use an OpenAPI document no larger than 4 MiB.")
	}
	const operations = operationIds
		.split(",")
		.map((id) => id.trim())
		.filter(Boolean)
	const document = source === "json" ? readDocument(json) : undefined
	if (document?._tag === "None") {
		throw new Error("Enter a JSON OpenAPI document.")
	}
	const body = JSON.stringify({
		type: "openapi_toolset",
		name: name.trim(),
		...(document?._tag === "Some"
			? { document: document.value }
			: { document_url: address.trim() }),
		...(base.trim() === "" ? {} : { base_url: base.trim() }),
		...(operations.length === 0 ? {} : { include: { operations } }),
	})
	if (new TextEncoder().encode(body).byteLength > MAX_OPENAPI_DOCUMENT_BYTES + 16 * 1024) {
		throw new Error("Use an OpenAPI document no larger than 4 MiB.")
	}
	const response = await fetch("/dashboard/openapi-preview", {
		method: "POST",
		body,
		headers: { "content-type": "application/json" },
		credentials: "same-origin",
		redirect: "error",
		signal,
	})
	if (response.status === 401) {
		throw new Error("Sign in again to preview operations.")
	}
	if (response.status === 413) {
		throw new Error("Use an OpenAPI document no larger than 4 MiB.")
	}
	const value: unknown = await response.json().catch(() => null)
	if (value === null) {
		throw new Error(systemError)
	}
	return decode(value)
}

class Preview extends Query.Service<Preview>()("dashboard/PreviewOpenApi", {
	args: Schema.Struct({ ...SourceFields.fields, attempt: Schema.Int }),
	success: OpenApiPreview,
	error: Schema.String,
	staleTime: 0,
}) {
	static readonly layer = this.toLayer((fields) =>
		Effect.tryPromise({
			try: (signal) => loadPreview(fields, signal),
			catch: (error) =>
				error instanceof Error && error.name === "Error" ? error.message : systemError,
		}),
	)
}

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
		policy === "always_allow" && operations.some((operation) => operation.name === name)
			? [{ name, permission_policy: { type: "always_allow" as const } }]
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
	props: Schema.Struct({ apis: Inputs, serverNames: Schema.Array(Schema.String) }),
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
		init: () => ({ ...idle, attempt: 0 }),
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
					selections: saved.value.operations.map(({ name }) => {
						const permission = configuredToolPermission(saved.value, name)
						return {
							name,
							policy:
								permission === "allow"
									? "always_allow"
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
					fields: { ...$.model.fields, [key]: value },
					saved: null,
					requested: false,
					selections: [],
				}),
			Source: ($, { source }) =>
				$.evolve({
					fields: { ...$.model.fields, source },
					saved: null,
					requested: false,
					selections: [],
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
							textField("name", "Toolset name", nameProblem),
							Field(h, { id: "openapi-source", label: "Document source" }, (attrs) => [
								Select(h)
									.attrs(attrs)
									.value(fields.source)
									.on("change", ({ value }) =>
										Message.Source({ source: value === "url" ? "url" : "json" }),
									)
									.children(
										h.option.attr("value", "json").children("Paste JSON"),
										h.option.attr("value", "url").children("Public HTTPS URL"),
									),
							]),
							fields.source === "url"
								? textField("address", "Document URL")
								: Field(h, { id: "openapi-json", label: "OpenAPI JSON" }, (attrs) => [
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
																			value === "always_allow" || value === "always_ask"
																				? value
																				: "excluded",
																	},
																}),
															)
															.children(
																h.option.attr("value", "excluded").children("Excluded"),
																h.option.attr("value", "always_ask").children("Ask first"),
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
