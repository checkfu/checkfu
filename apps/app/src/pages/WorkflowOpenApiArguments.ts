import { requiredFixedOpenApiParameters, schemaChild } from "@checkfu/authoring/openapi"
import type { OpenApiOperation } from "@checkfu/sdk/Schemas"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import type { Schema } from "effect"
import type { Html } from "effect/ui/html"

import {
	workflowArgumentFields,
	workflowArgumentInput,
	workflowArgumentTypes,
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

type ArgumentScalar = string | number | boolean
const fixedGroups = ["query", "headers"] as const

export function withRequiredFixedOpenApiArguments(
	operation: typeof OpenApiOperation.Encoded,
	args: Schema.JsonObject,
	previousOperation?: typeof OpenApiOperation.Encoded,
): Schema.JsonObject {
	let result = args
	for (const group of fixedGroups) {
		const members = result[group]
		if (members !== undefined && !isGroup(members)) {
			continue
		}
		const previous =
			previousOperation === undefined
				? undefined
				: requiredFixedOpenApiParameters(previousOperation, group)
		const updates = Object.entries(requiredFixedOpenApiParameters(operation, group)).filter(
			([name, value]) => {
				if (members === undefined || !Object.hasOwn(members, name)) {
					return true
				}
				const inherited = schemaChild(previous, name)
				return members[name] === inherited && inherited !== value
			},
		)
		if (updates.length > 0) {
			result = Object.fromEntries([
				...Object.entries(result),
				[group, Object.fromEntries([...Object.entries(members ?? {}), ...updates])],
			])
		}
	}
	return result
}

const operationFields = (
	operation: typeof OpenApiOperation.Encoded,
	fixed: Readonly<Record<(typeof fixedGroups)[number], Readonly<Record<string, ArgumentScalar>>>>,
): ReadonlyArray<ArgumentField> => {
	const parameters = operation.parameters
		.filter(({ in: location, name }) => {
			if (location === "path") {
				return true
			}
			return !Object.hasOwn(fixed[location === "header" ? "headers" : "query"], name)
		})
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
	const fixed = {
		query: requiredFixedOpenApiParameters(operation, "query"),
		headers: requiredFixedOpenApiParameters(operation, "headers"),
	}
	const fixedSummaries = fixedGroups.flatMap((group) => {
		const entries = Object.entries(fixed[group])
		return entries.length === 0
			? []
			: [
					h.div
						.attrs(sx(ui.controlHint))
						.children(
							h.p.children(group === "query" ? "Fixed query values" : "Fixed header values"),
							h.ul.children(
								entries.map(([name, value]) =>
									h.li
										.key(name)
										.children(h.code.children(name), " = ", h.code.children(String(value))),
								),
							),
						),
				]
	})
	const fixedSummary = fixedSummaries.length === 0 ? null : h.div.children(fixedSummaries)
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
		const groupSchema = schemaChild(inputGroups, group)
		const inputSchema =
			name === undefined ? groupSchema : schemaChild(schemaChild(groupSchema, "properties"), name)
		const types = workflowArgumentTypes(inputSchema)
		const path = name === undefined ? group : `${group}-${encodeURIComponent(name.toWellFormed())}`
		const label = name === undefined ? "Request body" : `${name} (${group})`
		const update = (value: ArgumentScalar | undefined) =>
			edit(setArgument(args, group, name === undefined ? value : setArgument(members, name, value)))
		return workflowArgumentInput(h, {
			field,
			path,
			label,
			...(name === undefined ? { mappingLabel: "Map request body" } : {}),
			current,
			samples,
			types,
			busy,
			edit: update,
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
