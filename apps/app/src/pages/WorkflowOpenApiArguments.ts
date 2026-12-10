import { schemaChild } from "@checkfu/authoring/openapi"
import type { OpenApiOperation } from "@checkfu/sdk/Schemas"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import type { Schema } from "effect"
import type { Html } from "effect/ui/html"

import {
	workflowArgumentFields,
	workflowArgumentTypes,
	workflowSampleArgument,
	workflowSamplePath,
	setArgument,
} from "./WorkflowSampleArgument.ts"
import type { WorkflowSampleField } from "./WorkflowSampleArgument.ts"

interface ArgumentField {
	readonly group: string
	readonly name?: string
}

const MAX_VISUAL_BODY_FIELDS = 32

const isGroup = (value: Schema.Json | undefined): value is Schema.JsonObject =>
	value !== null && typeof value === "object" && !Array.isArray(value)

type QueryScalar = string | number | boolean

const isQueryScalar = (value: unknown): value is QueryScalar =>
	typeof value === "string" ||
	typeof value === "boolean" ||
	(typeof value === "number" && Number.isFinite(value))

const fixedQueryValue = (schema: Schema.Json | undefined): QueryScalar | undefined => {
	const constant = schemaChild(schema, "const")
	if (isQueryScalar(constant)) {
		return constant
	}
	const values = schemaChild(schema, "enum")
	return Array.isArray(values) && values.length === 1 && isQueryScalar(values[0])
		? values[0]
		: undefined
}

const requiredFixedQuery = (
	operation: typeof OpenApiOperation.Encoded,
): Readonly<Record<string, QueryScalar>> => {
	const query = schemaChild(schemaChild(operation.input_schema, "properties"), "query")
	const properties = schemaChild(query, "properties")
	return Object.fromEntries(
		operation.parameters.flatMap(({ in: location, name, required }) => {
			if (location !== "query" || !required) {
				return []
			}
			const value = fixedQueryValue(schemaChild(properties, name))
			return value === undefined ? [] : [[name, value] as const]
		}),
	)
}

export const withRequiredFixedOpenApiQuery = (
	operation: typeof OpenApiOperation.Encoded,
	args: Schema.JsonObject,
): Schema.JsonObject => {
	const query = args["query"]
	if (query !== undefined && !isGroup(query)) {
		return args
	}
	const missing = Object.entries(requiredFixedQuery(operation)).filter(
		([name]) => query === undefined || !Object.hasOwn(query, name),
	)
	return missing.length === 0
		? args
		: Object.fromEntries([
				...Object.entries(args),
				["query", Object.fromEntries([...Object.entries(query ?? {}), ...missing])],
			])
}

const operationFields = (
	operation: typeof OpenApiOperation.Encoded,
	fixed: Readonly<Record<string, QueryScalar>>,
): ReadonlyArray<ArgumentField> => {
	const parameters = operation.parameters
		.filter(({ in: location, name }) => location !== "query" || !Object.hasOwn(fixed, name))
		.map(({ in: location, name }) => ({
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
	const fixed = requiredFixedQuery(operation)
	const fixedFields = Object.entries(fixed)
	const fixedSummary =
		fixedFields.length === 0
			? null
			: h.div
					.attrs(sx(ui.controlHint))
					.children(
						h.p.children("Fixed query values"),
						h.ul.children(
							fixedFields.map(([name, value]) =>
								h.li
									.key(name)
									.children(h.code.children(name), " = ", h.code.children(String(value))),
							),
						),
					)
	const destinations = operationFields(operation, fixed)
	if (destinations.length === 0) {
		return fixedSummary
	}
	const inputGroups = schemaChild(operation.input_schema, "properties")
	const fields = destinations.map(({ group, name }) => {
		const existing = schemaChild(args, group)
		const members = isGroup(existing) ? existing : undefined
		if (name !== undefined && existing !== undefined && members === undefined) {
			return null
		}
		const current = name === undefined ? existing : schemaChild(members, name)
		if (samples.length === 0 && workflowSamplePath(current) === undefined) {
			return null
		}
		const groupSchema = schemaChild(inputGroups, group)
		const inputSchema =
			name === undefined ? groupSchema : schemaChild(schemaChild(groupSchema, "properties"), name)
		return workflowSampleArgument(h, {
			id: `${field}-map-${group}${name === undefined ? "" : `-${encodeURIComponent(name.toWellFormed())}`}`,
			label: name === undefined ? "Map request body" : `Map ${name} (${group})`,
			current,
			samples,
			argumentTypes: workflowArgumentTypes(inputSchema),
			busy,
			edit: (reference) =>
				edit(
					setArgument(
						args,
						group,
						name === undefined ? reference : setArgument(members, name, reference),
					),
				),
		})
	})
	if (samples.length === 0 && fields.every((field) => field === null)) {
		const hint = h.p
			.attrs(sx(ui.controlHint))
			.children("Load a sample delivery or earlier step output in Try it to map fields.")
		return fixedSummary === null ? hint : h.div.children(fixedSummary, hint)
	}
	const mapping = workflowArgumentFields(h, fields)
	return fixedSummary === null ? mapping : h.div.children(fixedSummary, mapping)
}
