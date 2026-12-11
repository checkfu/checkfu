import { schemaChild } from "@checkfu/authoring/openapi"
import { isWorkflowListReference } from "@checkfu/domain/Automation/Graph"
import {
	AutomationArgumentType,
	MAX_AUTOMATION_TEMPLATE_LENGTH,
	matchesAutomationArgumentTypes,
} from "@checkfu/sdk/Schemas"
import { Field, Input, Select } from "@checkfu/ui/controls"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import { Schema } from "effect"
import type { Html } from "effect/ui/html"

export interface WorkflowSampleField {
	readonly path: string
	readonly value: Schema.Json
}

const isArgumentType = Schema.is(AutomationArgumentType)

export const workflowArgumentTypes = (schema: Schema.Json | undefined) => {
	const type = schemaChild(schema, "type")
	const candidates: ReadonlyArray<unknown> = Array.isArray(type) ? type : [type]
	return [...new Set(candidates.filter(isArgumentType))]
}

const styles = stylex.create({ fields: { display: "grid", gap: space.sm } })

export const workflowArgumentFields = <M>(
	h: Html.H<M>,
	fields: ReadonlyArray<ReturnType<typeof workflowSampleArgument<M>> | null>,
) => h.div.attrs(sx(styles.fields)).children(fields)

export const setArgument = (
	group: Schema.JsonObject | undefined,
	key: string,
	value: Schema.Json | undefined,
): Schema.JsonObject => {
	const entries = Object.entries<Schema.Json>(group ?? {}).filter(([name]) => name !== key)
	if (value !== undefined) {
		entries.push([key, value])
	}
	return Object.fromEntries(entries)
}

const workflowSamplePath = (value: Schema.Json | undefined) =>
	typeof value === "string" && isWorkflowListReference(value)
		? value.slice(2, -2).trim()
		: undefined

const sampleValueType = (value: Schema.Json): string =>
	value === null ? "null" : Array.isArray(value) ? "array" : typeof value

export const workflowSampleFieldLabel = ({ path, value }: WorkflowSampleField) =>
	`${path} · ${sampleValueType(value)}`

export function workflowSampleArgument<M>(
	h: Html.H<M>,
	{
		id,
		label,
		current,
		samples: candidates,
		argumentTypes = [],
		busy,
		edit,
	}: {
		readonly id: string
		readonly label: string
		readonly current: Schema.Json | undefined
		readonly samples: ReadonlyArray<WorkflowSampleField>
		readonly argumentTypes?: ReadonlyArray<typeof AutomationArgumentType.Type>
		readonly busy: boolean
		readonly edit: (reference: string | undefined) => M | undefined
	},
) {
	const selected = workflowSamplePath(current) ?? ""
	const samples =
		argumentTypes.length === 0
			? candidates
			: candidates.filter(
					({ path, value }) =>
						selected === path || matchesAutomationArgumentTypes(value, argumentTypes),
				)
	const missing = selected !== "" && !samples.some(({ path }) => path === selected)
	return Field(h, { id, label }, (attrs) => [
		Select(h)
			.attrs(attrs)
			.value(selected)
			.disabled(busy || (selected === "" && samples.length === 0))
			.on("change", ({ value }) => {
				if (value === "" ? selected === "" : !samples.some(({ path }) => path === value)) {
					return undefined
				}
				return edit(value === "" ? undefined : `{{${value}}}`)
			})
			.children(
				h.option
					.attr("value", "")
					.children(
						selected !== ""
							? "Clear sample mapping"
							: samples.length === 0
								? "No matching sample fields"
								: "Select a sample field",
					),
				missing
					? h.option
							.attr("value", selected)
							.attr("disabled", "")
							.children(selected, " · unavailable in sample")
					: null,
				samples.map((field) =>
					h.option
						.key(field.path)
						.attr("value", field.path)
						.children(workflowSampleFieldLabel(field)),
				),
			),
	])
}

function workflowLiteralArgument<M>(
	h: Html.H<M>,
	id: string,
	label: string,
	type: "string" | "number" | "integer" | "boolean",
	current: Schema.Json | undefined,
	mapped: boolean,
	busy: boolean,
	edit: (value: string | number | boolean | undefined) => M,
) {
	const placeholder = mapped ? "Mapped from a sample" : ""
	if (type === "boolean") {
		return Field(h, { id, label }, (attrs) => [
			Select(h)
				.attrs(attrs)
				.value(typeof current === "boolean" ? String(current) : "")
				.disabled(busy)
				.on("change", ({ value }) => edit(value === "" ? undefined : value === "true"))
				.children(
					h.option.attr("value", "").children(mapped ? placeholder : "Choose a value"),
					h.option.attr("value", "true").children("True"),
					h.option.attr("value", "false").children("False"),
				),
		])
	}
	const text = type === "string"
	const visible = !mapped && (text ? typeof current === "string" : typeof current === "number")
	return Field(h, { id, label }, (attrs) => [
		Input(h)
			.attrs({
				...attrs,
				type: text ? "text" : "number",
				...(text ? {} : { step: type === "integer" ? "1" : "any" }),
				placeholder,
			})
			.value(visible ? String(current) : "")
			.disabled(busy)
			.on("input", ({ value }) => {
				if (value === "" || text) {
					return edit(value === "" ? undefined : value)
				}
				const number = Number(value)
				return Number.isFinite(number) ? edit(number) : undefined
			}),
	])
}

export function workflowArgumentInput<M>(
	h: Html.H<M>,
	{
		field,
		path,
		label,
		mappingLabel = `Map ${label}`,
		current,
		samples,
		types,
		busy,
		edit,
	}: {
		readonly field: string
		readonly path: string
		readonly label: string
		readonly mappingLabel?: string
		readonly current: Schema.Json | undefined
		readonly samples: ReadonlyArray<WorkflowSampleField>
		readonly types: ReadonlyArray<typeof AutomationArgumentType.Type>
		readonly busy: boolean
		readonly edit: (value: string | number | boolean | undefined) => M
	},
) {
	const mapped = workflowSamplePath(current) !== undefined
	const type = types.length === 1 ? types[0] : undefined
	const literal =
		type === "string" || type === "integer" || type === "number" || type === "boolean"
			? workflowLiteralArgument(
					h,
					`${field}-value-${path}`,
					label,
					type,
					current,
					mapped,
					busy,
					edit,
				)
			: null
	const mapping =
		samples.length === 0 && !mapped
			? null
			: workflowSampleArgument(h, {
					id: `${field}-map-${path}`,
					label: mappingLabel,
					current,
					samples,
					argumentTypes: types,
					busy,
					edit,
				})
	return literal === null && mapping === null
		? null
		: workflowArgumentFields(h, [literal, mapping]).key(path)
}

export function workflowTextSample<M>(
	h: Html.H<M>,
	id: string,
	label: string,
	text: string,
	samples: ReadonlyArray<WorkflowSampleField>,
	busy: boolean,
	edit: (text: string) => M,
) {
	if (samples.length === 0) {
		return null
	}
	const prefix = text === "" || /\s$/u.test(text) ? text : text + " "
	return workflowSampleArgument(h, {
		id,
		label,
		current: undefined,
		samples: samples.filter(
			({ path }) => prefix.length + path.length + 4 <= MAX_AUTOMATION_TEMPLATE_LENGTH,
		),
		busy,
		edit: (reference) => (reference === undefined ? undefined : edit(prefix + reference)),
	})
}
