import { schemaChild } from "@checkfu/authoring/openapi"
import type { OpenApiOperation } from "@checkfu/sdk/Schemas"
import { Field, Select } from "@checkfu/ui/controls"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import { space } from "@checkfu/ui/tokens.stylex"
import * as stylex from "@stylexjs/stylex"
import type { Schema } from "effect"
import type { Html } from "effect/ui/html"

export interface WorkflowSampleField {
	readonly path: string
	readonly value: Schema.Json
}

interface ArgumentField {
	readonly group: string
	readonly name?: string
}

const MAX_VISUAL_BODY_FIELDS = 32
const styles = stylex.create({ fields: { display: "grid", gap: space.sm } })

const isGroup = (value: Schema.Json | undefined): value is Schema.JsonObject =>
	value !== null && typeof value === "object" && !Array.isArray(value)

const setArgument = (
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

const operationFields = (
	operation: typeof OpenApiOperation.Encoded,
): ReadonlyArray<ArgumentField> => {
	const parameters = operation.parameters.map(({ in: location, name }) => ({
		group: location === "header" ? "headers" : location,
		name,
	}))
	if (operation.body === undefined) {
		return parameters
	}
	const body = schemaChild(schemaChild(operation.input_schema, "properties"), "body")
	const properties = schemaChild(body, "properties")
	const names = isGroup(properties) ? Object.keys(properties) : []
	return names.length === 0 || names.length > MAX_VISUAL_BODY_FIELDS
		? [...parameters, { group: "body" }]
		: [...parameters, ...names.map((name) => ({ group: "body", name }))]
}

const valueType = (value: Schema.Json): string =>
	value === null ? "null" : Array.isArray(value) ? "array" : typeof value

export function workflowOpenApiArguments<M>(
	h: Html.H<M>,
	{
		field,
		operation,
		args,
		samples,
		busy,
		edit,
	}: {
		readonly field: string
		readonly operation: typeof OpenApiOperation.Encoded
		readonly args: Schema.JsonObject
		readonly samples: ReadonlyArray<WorkflowSampleField>
		readonly busy: boolean
		readonly edit: (args: Schema.JsonObject) => M
	},
) {
	const destinations = operationFields(operation)
	if (destinations.length === 0) {
		return null
	}
	if (samples.length === 0) {
		return h.p
			.attrs(sx(ui.controlHint))
			.children("Load a sample delivery or earlier step output in Try it to map fields.")
	}
	const fields = destinations.map(({ group, name }) => {
		const id = `${field}-map-${group}${name === undefined ? "" : `-${encodeURIComponent(name.toWellFormed())}`}`
		const existing = schemaChild(args, group)
		const members = isGroup(existing) ? existing : undefined
		if (name !== undefined && existing !== undefined && members === undefined) {
			return null
		}
		const current = name === undefined ? existing : schemaChild(members, name)
		const selected = samples.find(({ path }) => current === `{{${path}}}`)?.path ?? ""
		return Field(
			h,
			{ id, label: name === undefined ? "Map request body" : `Map ${name} (${group})` },
			(attrs) => [
				Select(h)
					.attrs(attrs)
					.value(selected)
					.disabled(busy)
					.on("change", ({ value }) => {
						if (value === "" ? selected === "" : !samples.some(({ path }) => path === value)) {
							return undefined
						}
						const reference = value === "" ? undefined : `{{${value}}}`
						return edit(
							setArgument(
								args,
								group,
								name === undefined ? reference : setArgument(members, name, reference),
							),
						)
					})
					.children(
						h.option
							.attr("value", "")
							.children(selected === "" ? "Select a sample field" : "Clear sample mapping"),
						samples.map(({ path, value }) =>
							h.option
								.key(path)
								.attr("value", path)
								.children(`${path} · ${valueType(value)}`),
						),
					),
			],
		)
	})
	return h.div.attrs(sx(styles.fields)).children(fields)
}
