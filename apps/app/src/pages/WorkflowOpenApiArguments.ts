import { schemaChild } from "@checkfu/authoring/openapi"
import type { OpenApiOperation } from "@checkfu/sdk/Schemas"
import { ui } from "@checkfu/ui/layout-styles"
import { sx } from "@checkfu/ui/sx"
import type { Schema } from "effect"
import type { Html } from "effect/ui/html"

import {
	workflowArgumentFields,
	workflowSampleArgument,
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
		const existing = schemaChild(args, group)
		const members = isGroup(existing) ? existing : undefined
		if (name !== undefined && existing !== undefined && members === undefined) {
			return null
		}
		return workflowSampleArgument(h, {
			id: `${field}-map-${group}${name === undefined ? "" : `-${encodeURIComponent(name.toWellFormed())}`}`,
			label: name === undefined ? "Map request body" : `Map ${name} (${group})`,
			current: name === undefined ? existing : schemaChild(members, name),
			samples,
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
	return workflowArgumentFields(h, fields)
}
