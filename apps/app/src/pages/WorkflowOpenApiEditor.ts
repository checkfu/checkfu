import { resolveWorkflowToolUrl } from "@checkfu/domain/Automation"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import type { AutomationGraph } from "@checkfu/sdk/Schemas"
import { AutomationToolNode, OpenApiOperation, WorkflowToolUrl } from "@checkfu/sdk/Schemas"
import { Button, Callout, Field, Input, Select, Textarea } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import {
	OpenApiSourceFields,
	OpenApiSourceKind,
	PreviewOpenApi,
} from "../effect-ui/OpenApiPreview.ts"
import { errorOf, valueOf } from "../effect-ui/query-result.ts"
import { WorkflowCredentialPicker } from "./WorkflowCredentialPicker.ts"
import {
	withRequiredFixedOpenApiArguments,
	workflowOpenApiArguments,
} from "./WorkflowOpenApiArguments.ts"
import type { WorkflowSampleField } from "./WorkflowSampleArgument.ts"
import {
	ToolRetryFields,
	workflowRetrySettings,
	workflowToolRetryFields,
} from "./WorkflowRetryFields.ts"
import { loadingPart } from "../effect-ui/loadingPart.ts"

const CatalogActionPicker = Component.lazy("CatalogActionPicker", () =>
	import("./CatalogActionPicker.ts").then(({ CatalogActionPicker }) => CatalogActionPicker),
)

const Target = Schema.Struct({
	type: Schema.Literal("openapi"),
	url: Schema.String,
	operation: Schema.toEncoded(OpenApiOperation),
})
type Target = typeof Target.Type
type ToolNode = typeof AutomationToolNode.Encoded
export type OpenApiNode = Omit<ToolNode, "target"> & { readonly target: Target }

export const OpenApiDraft = Schema.Struct({
	...ToolRetryFields,
	target: Schema.NullOr(Target),
	credential: Schema.NullOr(
		Schema.Struct({ vault_id: Schema.String, credential_id: Schema.String }),
	),
	arguments: Schema.String,
})
type OpenApiDraft = typeof OpenApiDraft.Type
export const emptyOpenApiDraft: OpenApiDraft = { target: null, credential: null, arguments: "{}" }

export const sameOpenApiTarget = (before: Target | null, after: Target | null) =>
	before === after ||
	(before !== null &&
		after !== null &&
		before.url === after.url &&
		canonicalJson(before.operation) === canonicalJson(after.operation))

const retargetOpenApi = (
	draft: OpenApiDraft,
	target: Target,
	args = draft.arguments,
): OpenApiDraft => {
	const { idempotent: _idempotent, retry: _retry, ...other } = draft
	const sameRoute =
		draft.target?.url === target.url && draft.target.operation.path === target.operation.path
	return {
		...other,
		...(sameOpenApiTarget(draft.target, target) ? workflowRetrySettings(draft) : {}),
		target,
		credential: sameRoute ? draft.credential : null,
		arguments: args,
	}
}

export const openApiDraftOf = (node: OpenApiNode): OpenApiDraft => ({
	...workflowRetrySettings(node),
	target: node.target,
	credential: { vault_id: node.vault_id, credential_id: node.credential_id },
	arguments: JSON.stringify(node.arguments, null, 2),
})

const readArguments = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))
const validUrl = Schema.is(WorkflowToolUrl)
const validNode = Schema.is(Schema.toEncoded(AutomationToolNode))

export function openApiNodeOf(draft: OpenApiDraft): OpenApiNode | undefined {
	const { target, credential } = draft
	const args = readArguments(draft.arguments)
	if (target === null || credential === null || args._tag === "None") {
		return undefined
	}
	const node = {
		type: "tool",
		target,
		...credential,
		arguments: args.value,
		...workflowRetrySettings(draft),
		then: { out: null, error: null },
	} as const
	return validNode(node) ? node : undefined
}

const styles = stylex.create({
	stack: { display: "grid", minWidth: 0, gap: space.sm },
	schema: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" },
	action: { justifySelf: "start" },
})
const documentFields = {
	name: "workflow",
	source: "json",
	address: "",
	json: "",
	base: "",
	operationIds: "",
} as const
const Message = UiSchema.TaggedEnum({
	Field: { field: Schema.Literals(["address", "json", "base"]), value: Schema.String },
	Source: { source: OpenApiSourceKind },
	Read: {},
	Linked: { fields: OpenApiSourceFields },
	ToggleApps: {},
	Select: { target: Target },
})
const Events = UiSchema.TaggedEnum({ Selected: { target: Target } })

const WorkflowOpenApiPicker = Html.component({
	name: "WorkflowOpenApiPicker",
	props: Schema.Struct({
		field: Schema.String,
		target: Schema.NullOr(Target),
		busy: Schema.Boolean,
	}),
	model: Schema.Struct({
		fields: OpenApiSourceFields,
		requested: Schema.Boolean,
		attempt: Schema.Int,
		showApps: Schema.Boolean,
	}),
	message: Message,
	events: Events,
	restore: false,
	queries: {
		preview: {
			query: PreviewOpenApi,
			args: ({ model }) =>
				model.requested ? { ...model.fields, attempt: model.attempt } : undefined,
			dropPrevious: true,
		},
	},
})
	.make({
		init: () => ({
			fields: documentFields,
			requested: false,
			attempt: 0,
			showApps: false,
		}),
		update: {
			Field: ($, { field, value }) =>
				$.evolve({
					fields: {
						...$.model.fields,
						...(field === "base"
							? {}
							: {
									name: documentFields.name,
									operationIds: "",
									responseSchemas: true,
									pathItem: undefined,
									omitQueryParameters: undefined,
								}),
						[field]: value,
					},
					requested: false,
				}),
			Source: ($, { source }) =>
				$.evolve({
					fields: {
						...$.model.fields,
						name: documentFields.name,
						source,
						operationIds: "",
						responseSchemas: true,
						pathItem: undefined,
						omitQueryParameters: undefined,
					},
					requested: false,
				}),
			Read: ($) => $.evolve({ requested: true, attempt: $.model.attempt + 1 }),
			Linked: ($, { fields }) =>
				$.evolve({ fields, requested: true, attempt: $.model.attempt + 1, showApps: false }),
			ToggleApps: ($) => $.evolve({ showApps: !$.model.showApps }),
			Select: ($, { target }) => $.emit(Events.Selected({ target })),
		},
		view: (h, { fields, requested, showApps }) => {
			const { field, target, busy } = h.props
			const preview = h.queries.preview
			const waiting = requested && preview.waiting
			const result = requested && !waiting ? valueOf(preview) : undefined
			const issue = !requested
				? undefined
				: (errorOf(preview) ?? (result?.ok === false ? result.message : undefined))
			const api = result?.ok === true ? result.toolset : undefined
			const prior =
				target === null || api === undefined || target.url !== api.base_url
					? undefined
					: api.operations.find(({ name }) => name === target.operation.name)
			const selected =
				target !== null &&
				prior !== undefined &&
				canonicalJson(prior) === canonicalJson(target.operation)
					? prior.name
					: ""
			const canRead = (fields.source === "json" ? fields.json : fields.address).trim() !== ""
			const input = (key: "address" | "base", label: string) =>
				Field(h, { id: `${field}-${key}`, label }, (attrs) => [
					Input(h)
						.attrs({ ...attrs, inputmode: "url", spellcheck: "false" })
						.value(fields[key])
						.disabled(busy)
						.on("input", ({ value }) => Message.Field({ field: key, value })),
				])
			return h.div.attrs(sx(styles.stack)).children(
				target === null
					? null
					: h.p
							.attrs(sx(ui.body))
							.children(
								h.code
									.attrs(sx(ui.code, ui.breakAnywhere))
									.children(`${target.operation.method.toUpperCase()} ${target.operation.path}`),
							),
				Button(h, { size: "sm", variant: "outline", style: styles.action })
					.disabled(busy)
					.attr("aria-expanded", showApps ? "true" : "false")
					.on("click", Message.ToggleApps())
					.children(showApps ? "Hide apps" : "Browse apps"),
				showApps
					? CatalogActionPicker(h, {
							props: { field, busy: busy || waiting },
							onEmit: {
								Selected: ({ toolset }) => {
									const operation = toolset.operations[0]
									return operation === undefined
										? undefined
										: Message.Select({
												target: { type: "openapi", url: toolset.base_url, operation },
											})
								},
								Linked: ({ fields }) => Message.Linked({ fields }),
							},
							fallback: (result) => loadingPart(h, result, "apps"),
						})
					: null,
				h.details.attrs(sx(ui.body)).children(
					h.summary
						.attrs(sx(ui.label))
						.children(
							target === null ? "Import an OpenAPI document" : "Choose a different operation",
						),
					h.div.attrs(sx(styles.stack)).children(
						Field(h, { id: `${field}-source`, label: "Document source" }, (attrs) => [
							Select(h)
								.attrs(attrs)
								.value(fields.source)
								.disabled(busy)
								.on("change", ({ value }) =>
									Message.Source({ source: value === "url" ? "url" : "json" }),
								)
								.children(
									h.option.attr("value", "json").children("Paste JSON or YAML"),
									h.option.attr("value", "url").children("Public HTTPS URL"),
								),
						]),
						fields.source === "url"
							? input("address", "Document URL")
							: Field(h, { id: `${field}-json`, label: "OpenAPI document" }, (attrs) => [
									Textarea(h, { style: ui.code })
										.attrs({ ...attrs, rows: "5", spellcheck: "false" })
										.value(fields.json)
										.disabled(busy)
										.on("input", ({ value }) => Message.Field({ field: "json", value })),
								]),
						input("base", "API base URL (optional)"),
						Button(h, { size: "sm", variant: "outline", style: styles.action })
							.disabled(busy || waiting || !canRead)
							.on("click", Message.Read())
							.children("List operations"),
					),
				),
				waiting ? h.p.attr("role", "status").children("Loading operations…") : null,
				issue === undefined ? null : Callout(h, "error", [issue]),
				api === undefined
					? null
					: Field(h, { id: `${field}-operation`, label: "Operation" }, (attrs) => [
							Select(h)
								.attrs(attrs)
								.value(selected)
								.disabled(busy)
								.on("change", ({ value }) => {
									const operation = api.operations.find(({ name }) => name === value)
									return operation === undefined
										? undefined
										: Message.Select({
												target: { type: "openapi", url: api.base_url, operation },
											})
								})
								.children(
									h.option.attr("value", "").attr("disabled", "").children("Select an operation"),
									api.operations.map(({ name, method, path }) =>
										h.option
											.key(name)
											.attr("value", name)
											.children(`${method.toUpperCase()} ${path} · ${name}`),
									),
								),
						]),
			)
		},
	})
	.pipe(Component.provide([PreviewOpenApi.layer]))

export function workflowOpenApiFields<M>(
	h: Html.H<M>,
	field: string,
	draft: OpenApiDraft,
	busy: boolean,
	edit: (draft: OpenApiDraft) => M,
	showArguments = true,
	samples?: ReadonlyArray<WorkflowSampleField>,
	connections?: AutomationGraph["connections"],
) {
	const { target, credential } = draft
	const args = readArguments(draft.arguments)
	const badArguments = args._tag === "None"
	const destination = target === null ? undefined : resolveWorkflowToolUrl(target.url, connections)
	const urlError =
		target === null || (destination !== undefined && validUrl(target.url))
			? undefined
			: destination === undefined
				? "Choose an existing named connection."
				: "Enter a public HTTPS URL or a named connection."
	return [
		WorkflowOpenApiPicker(h, {
			key: field,
			props: { field, target, busy },
			onEmit: {
				Selected: ({ target: next }) => {
					const original = args._tag === "Some" ? args.value : undefined
					const populated =
						original === undefined
							? undefined
							: withRequiredFixedOpenApiArguments(next.operation, original, target?.operation)
					return edit(
						retargetOpenApi(
							draft,
							next,
							populated === original ? draft.arguments : JSON.stringify(populated, null, 2),
						),
					)
				},
			},
		}),
		target === null
			? null
			: Field(
					h,
					{
						id: `${field}-endpoint`,
						label: "OpenAPI server URL",
						description:
							"Use the operation's HTTPS URL or a named connection such as connection:tracker.",
						...(urlError === undefined ? {} : { error: urlError }),
					},
					(attrs) => [
						Input(h, { invalid: urlError !== undefined })
							.attrs({ ...attrs, spellcheck: "false" })
							.disabled(busy)
							.value(target.url)
							.on("input", ({ value }) =>
								edit(retargetOpenApi(draft, { ...target, url: value.trim() })),
							),
					],
				),
		target === null
			? null
			: WorkflowCredentialPicker(h, {
					key: field,
					props: {
						field,
						url:
							destination === undefined
								? ""
								: destination.replace(/\/+$/u, "") + target.operation.path,
						parameterized: target.operation.parameters.some(
							({ in: location }) => location !== "header",
						),
						busy,
						...(credential === null ? {} : { credential }),
					},
					onEmit: { Changed: ({ credential }) => edit({ ...draft, credential }) },
				}),
		target === null
			? null
			: h.details.children(
					h.summary.children("Input schema"),
					h.pre
						.attrs(sx(styles.schema))
						.children(JSON.stringify(target.operation.input_schema, null, 2)),
				),
		showArguments && target !== null && samples !== undefined && args._tag === "Some"
			? workflowOpenApiArguments(h, {
					field,
					operation: target.operation,
					args: args.value,
					samples,
					busy,
					edit: (mapped) => edit({ ...draft, arguments: JSON.stringify(mapped, null, 2) }),
				})
			: null,
		showArguments
			? Field(
					h,
					{
						id: `${field}-arguments`,
						label: "Operation arguments",
						description:
							"A JSON object. Use templates inside string values to pass data from the run.",
						...(badArguments ? { error: "Enter a JSON object for the operation arguments." } : {}),
					},
					(attrs) => [
						Textarea(h, { invalid: badArguments, style: ui.code })
							.attrs({ ...attrs, rows: "4", spellcheck: "false" })
							.value(draft.arguments)
							.disabled(busy)
							.on("input", ({ value }) => edit({ ...draft, arguments: value })),
					],
				)
			: null,
		...(showArguments
			? workflowToolRetryFields(
					h,
					field,
					draft,
					busy,
					({ idempotent: _repeatable, retry: _retry, ...other }, settings) =>
						edit({ ...other, ...settings }),
				)
			: []),
	]
}
