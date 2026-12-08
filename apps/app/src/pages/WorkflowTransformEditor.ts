import { isWorkflowListReference } from "@checkfu/domain/Automation/Graph"
import {
	AutomationComparison,
	AutomationTransformNode,
	MAX_AUTOMATION_TRANSFORM_FIELDS,
} from "@checkfu/sdk/Schemas"
import { Button, Field, Input, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { Schema } from "effect"
import type { Html } from "effect/ui/html"

type TransformNode = typeof AutomationTransformNode.Encoded
const MappingValue = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean, Schema.Null])

export const TransformDraft = Schema.Struct({
	items: Schema.String,
	mode: Schema.Literals(["map", "filter"]),
	fields: Schema.Array(Schema.Struct({ name: Schema.String, value: MappingValue })),
	match: Schema.Literals(["all", "any"]),
	comparisons: Schema.Array(AutomationComparison),
})
type TransformDraft = typeof TransformDraft.Type

export const emptyTransformDraft: TransformDraft = {
	items: "",
	mode: "map",
	fields: [{ name: "", value: "" }],
	match: "all",
	comparisons: [{ value: "{{trigger.item}}", op: "exists" }],
}

export const transformDraftOf = ({ items, operation }: TransformNode): TransformDraft => {
	const draft = { ...emptyTransformDraft, items, mode: operation.type }
	if (operation.type === "map") {
		return {
			...draft,
			fields: Object.entries(operation.fields).map(([name, value]) => ({ name, value })),
		}
	}
	const where = operation.where
	return "all" in where
		? { ...draft, match: "all", comparisons: where.all }
		: { ...draft, match: "any", comparisons: where.any }
}

const validTransform = Schema.is(AutomationTransformNode)
export const transformNodeOf = (draft: TransformDraft): TransformNode | undefined => {
	if (!isWorkflowListReference(draft.items)) {
		return undefined
	}
	const fields = Object.fromEntries(draft.fields.map(({ name, value }) => [name.trim(), value]))
	if (
		draft.mode === "map" &&
		(Object.keys(fields).length !== draft.fields.length ||
			Object.values(fields).some(
				(value) =>
					typeof value === "string" && value.includes("{{") && !isWorkflowListReference(value),
			))
	) {
		return undefined
	}
	const node: TransformNode = {
		type: "transform",
		items: draft.items,
		operation:
			draft.mode === "map"
				? { type: "map", fields }
				: {
						type: "filter",
						where: draft.match === "all" ? { all: draft.comparisons } : { any: draft.comparisons },
					},
		then: { out: null, error: null },
	}
	return validTransform(node) ? node : undefined
}

const valueTypes = [
	{ key: "string", label: "Text or a reference", value: "" },
	{ key: "number", label: "Number", value: 0 },
	{ key: "boolean", label: "True or false", value: false },
	{ key: "null", label: "Null", value: null },
] as const

export const workflowTransformFields = <M>(
	h: Html.H<M>,
	field: string,
	draft: TransformDraft,
	listPaths: ReadonlyArray<string>,
	itemPaths: ReadonlyArray<string>,
	busy: boolean,
	edit: (draft: TransformDraft) => M,
) => {
	const replaceField = (index: number, row: TransformDraft["fields"][number]) =>
		edit({ ...draft, fields: draft.fields.map((current, at) => (index === at ? row : current)) })
	const pick = (
		id: string,
		label: string,
		paths: ReadonlyArray<string>,
		use: (reference: string) => M,
	) =>
		paths.length === 0
			? null
			: Field(h, { id, label }, (attrs) => [
					Select(h)
						.attrs(attrs)
						.value("")
						.disabled(busy)
						.on("change", ({ value }) => (value === "" ? undefined : use(`{{${value}}}`)))
						.children(
							h.option.attr("value", "").children("Choose from the sample"),
							paths.map((path) => h.option.key(path).attr("value", path).children(path)),
						),
				])
	return [
		Field(h, { id: `${field}-items`, label: "Items reference" }, (attrs) => [
			Input(h)
				.attrs(attrs)
				.value(draft.items)
				.disabled(busy)
				.on("input", ({ value }) => edit({ ...draft, items: value })),
		]),
		pick(`${field}-list`, "Use a sample list", listPaths, (items) => edit({ ...draft, items })),
		Field(h, { id: `${field}-mode`, label: "Transform" }, (attrs) => [
			Select(h)
				.attrs(attrs)
				.value(draft.mode)
				.disabled(busy)
				.on("change", ({ value }) => edit({ ...draft, mode: value === "filter" ? value : "map" }))
				.children(
					h.option.attr("value", "map").children("Map fields"),
					h.option.attr("value", "filter").children("Filter items"),
				),
		]),
		draft.mode === "filter"
			? null
			: h.div.attrs(sx(ui.body)).children(
					...draft.fields.map((row, index) => {
						const id = `${field}-map-${index + 1}`
						const type = row.value === null ? "null" : typeof row.value
						const setValue = (value: typeof MappingValue.Type) =>
							replaceField(index, { ...row, value })
						return h.div
							.key(id)
							.attrs(sx(ui.body))
							.children(
								Field(h, { id: `${id}-name`, label: "Output field" }, (attrs) => [
									Input(h)
										.attrs(attrs)
										.value(row.name)
										.disabled(busy)
										.on("input", ({ value }) => replaceField(index, { ...row, name: value })),
								]),
								Field(h, { id: `${id}-type`, label: "Value type" }, (attrs) => [
									Select(h)
										.attrs(attrs)
										.value(type)
										.disabled(busy)
										.on("change", ({ value }) =>
											setValue(valueTypes.find(({ key }) => key === value)?.value ?? null),
										)
										.children(
											valueTypes.map(({ key, label }) =>
												h.option.key(key).attr("value", key).children(label),
											),
										),
								]),
								row.value === null
									? null
									: Field(h, { id: `${id}-value`, label: "Mapped value" }, (attrs) => [
											type === "boolean"
												? Select(h)
														.attrs(attrs)
														.value(String(row.value))
														.disabled(busy)
														.on("change", ({ value }) => setValue(value === "true"))
														.children(
															h.option.attr("value", "true").children("True"),
															h.option.attr("value", "false").children("False"),
														)
												: Input(h)
														.attrs(attrs)
														.attr("type", type === "number" ? type : "text")
														.attr("step", "any")
														.value(String(row.value))
														.disabled(busy)
														.on("input", ({ value }) => {
															const mapped = type === "number" ? Number(value) : value
															return typeof mapped === "number" &&
																(value.trim() === "" || !Number.isFinite(mapped))
																? undefined
																: setValue(mapped)
														}),
										]),
								pick(`${id}-source`, "Map from an item field", itemPaths, setValue),
								Button(h, { size: "sm", variant: "ghost" })
									.disabled(busy || draft.fields.length === 1)
									.on(
										"click",
										edit({ ...draft, fields: draft.fields.filter((_, at) => at !== index) }),
									)
									.children("Remove field"),
							)
					}),
					Button(h, { size: "sm", variant: "outline" })
						.disabled(busy || draft.fields.length >= MAX_AUTOMATION_TRANSFORM_FIELDS)
						.on("click", edit({ ...draft, fields: [...draft.fields, { name: "", value: "" }] }))
						.children("Add mapped field"),
				),
	]
}
