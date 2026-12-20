import { Option, Schema } from "effect"
import type { ToolCall } from "@checkfu/sdk/SessionFold"

const Property = Schema.Struct({
	type: Schema.Literals(["string", "integer", "number", "boolean"]),
	title: Schema.optionalKey(Schema.String),
	description: Schema.optionalKey(Schema.String),
	enum: Schema.optionalKey(Schema.Array(Schema.String)),
	minimum: Schema.optionalKey(Schema.Finite),
	maximum: Schema.optionalKey(Schema.Finite),
	minLength: Schema.optionalKey(Schema.Int),
	maxLength: Schema.optionalKey(Schema.Int),
})
const Request = Schema.Struct({
	method: Schema.Literal("elicitation/create"),
	params: Schema.Struct({
		mode: Schema.optionalKey(Schema.Literal("form")),
		message: Schema.String,
		requestedSchema: Schema.Struct({
			type: Schema.Literal("object"),
			properties: Schema.Record(Schema.String, Property),
			required: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
	}),
})
const decode = Schema.decodeUnknownOption(Schema.Record(Schema.String, Request))
export const asksForInput = (call: ToolCall) =>
	call.kind === "custom" && call.server !== undefined && Object.hasOwn(call.input, "input_requests")

export const serverForms = (call: ToolCall) => {
	const requests = Option.getOrUndefined(decode(call.input["input_requests"]))
	if (requests === undefined || call.inputTruncated || Object.keys(requests).length === 0) {
		return undefined
	}
	const forms = []
	for (const [key, { params }] of Object.entries(requests)) {
		const { properties, required = [] } = params.requestedSchema
		if (required.some((name) => !Object.hasOwn(properties, name))) {
			return undefined
		}
		const fields = Object.entries(properties).map(([name, schema]) => ({
			id: JSON.stringify([key, name]),
			name,
			schema,
			required: required.includes(name),
		}))
		forms.push({ key, message: params.message, fields })
	}
	return forms
}

type Forms = NonNullable<ReturnType<typeof serverForms>>
const fieldValue = (schema: typeof Property.Type, value: string) => {
	switch (schema.type) {
		case "boolean":
			return value === "true" ? true : value === "false" ? false : undefined
		case "number":
		case "integer": {
			const n = Number(value)
			return value.trim() !== "" &&
				Number.isFinite(n) &&
				(schema.type !== "integer" || Number.isSafeInteger(n)) &&
				n >= (schema.minimum ?? -Infinity) &&
				n <= (schema.maximum ?? Infinity)
				? n
				: undefined
		}
		case "string": {
			const size = Array.from(value).length
			return size >= (schema.minLength ?? 0) &&
				size <= (schema.maxLength ?? Infinity) &&
				(schema.enum === undefined || schema.enum.includes(value))
				? value
				: undefined
		}
	}
}

export const fieldHint = (schema: typeof Property.Type) => {
	const hints = []
	if (schema.type === "integer") {
		hints.push("Whole number")
	}
	if (schema.minimum !== undefined) {
		hints.push(`Minimum ${schema.minimum}`)
	}
	if (schema.maximum !== undefined) {
		hints.push(`Maximum ${schema.maximum}`)
	}
	if (schema.minLength !== undefined) {
		hints.push(`At least ${schema.minLength} characters`)
	}
	if (schema.maxLength !== undefined) {
		hints.push(`At most ${schema.maxLength} characters`)
	}
	return hints.join(" · ")
}

/** A single form takes one result. Multiple results use the server's own request keys. */
export const serverReply = (
	forms: Forms | undefined,
	values: Readonly<Record<string, string>>,
	action: "accept" | "decline",
) => {
	if (forms === undefined) {
		return action === "decline" ? JSON.stringify({ action }) : undefined
	}
	const replies = []
	for (const form of forms) {
		const entries = []
		if (action === "accept") {
			for (const field of form.fields) {
				const raw = values[field.id] ?? ""
				if (raw === "" && !field.required) {
					continue
				}
				const value = fieldValue(field.schema, raw)
				if (raw === "" || value === undefined) {
					return undefined
				}
				entries.push([field.name, value] as const)
			}
		}
		replies.push([
			form.key,
			action === "decline" ? { action } : { action, content: Object.fromEntries(entries) },
		] as const)
	}
	return JSON.stringify(replies.length === 1 ? replies[0]?.[1] : Object.fromEntries(replies))
}
