import type * as Schema from "effect/Schema"

type Json = Schema.Json
export type JsonObject = Schema.JsonObject

const METHODS = ["get", "post", "put", "patch", "delete"]
/** The schemas nest and recur; what differs below this depth shows nearer the top of another. */
const DEPTH = 14

const isList = (value: Json | undefined): value is ReadonlyArray<Json> => Array.isArray(value)
const isObject = (value: Json | undefined): value is JsonObject =>
	typeof value === "object" && value !== null && !isList(value)
const object = (value: Json | undefined): JsonObject => (isObject(value) ? value : {})
const list = (value: Json | undefined): ReadonlyArray<Json> => (isList(value) ? value : [])

const resolver = (document: JsonObject) => {
	const schemas = object(object(document["components"])["schemas"])
	const resolve = (value: Json | undefined): JsonObject => {
		const schema = object(value)
		const reference = schema["$ref"]
		return typeof reference === "string"
			? resolve(schemas[reference.split("/").at(-1) ?? ""])
			: schema
	}
	return resolve
}

const operations = (document: JsonObject) =>
	new Map(
		Object.entries(object(document["paths"])).flatMap(([path, item]) =>
			METHODS.flatMap((method) => {
				const operation = object(item)[method]
				return operation === undefined
					? []
					: [[`${method.toUpperCase()} ${path}`, object(operation)] as const]
			}),
		),
	)

const bodyOf = (value: Json | undefined): Json | undefined =>
	object(object(object(value)["content"])["application/json"])["schema"]

/** What tells a union's branches apart: the values of its required one-value fields. */
const branchName = (branch: JsonObject, resolve: (value: Json | undefined) => JsonObject): string =>
	list(branch["required"])
		.flatMap((name) => {
			const values = list(resolve(object(branch["properties"])[String(name)])["enum"])
			return values.length === 1 ? [`${String(name)}=${String(values[0])}`] : []
		})
		.join(",") || String(branch["type"] ?? "")

const branchesOf = (schema: JsonObject): ReadonlyArray<Json> => {
	const union = list(schema["anyOf"] ?? schema["oneOf"])
	return union.length > 0 ? union : [schema]
}

/** The JSON types of a schema's values, or undefined when it takes any. */
const typesOf = (
	schema: JsonObject,
	resolve: (value: Json | undefined) => JsonObject,
): ReadonlyArray<string> | undefined => {
	const types = branchesOf(schema).map((branch) => resolve(branch)["type"])
	return types.every((type) => typeof type === "string") ? types : undefined
}

/** The types of `values` that `allowed` does not have. Each integer is a number. */
const typesOutside = (
	values: ReadonlyArray<string> | undefined,
	allowed: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> =>
	values === undefined || allowed === undefined
		? []
		: values.filter(
				(type) => !allowed.includes(type) && !(type === "integer" && allowed.includes("number")),
			)

/**
 * What a client written for `before` can no longer rely on in `after`: an operation, an answer's
 * field, event or type, or a request's value that is gone, and an input that became required.
 * Something added is not a break, unless it is a type an answer's field did not have.
 */
export const apiBreaks = (before: JsonObject, after: JsonObject): ReadonlyArray<string> => {
	const breaks = new Set<string>()
	const [old, next] = [resolver(before), resolver(after)]

	const compare = (
		where: string,
		beforeSchema: Json | undefined,
		afterSchema: Json | undefined,
		side: "request" | "answer",
		depth = 0,
	): void => {
		if (depth > DEPTH) {
			return
		}
		const [was, is] = [old(beforeSchema), next(afterSchema)]
		const [wasTypes, isTypes] = [typesOf(was, old), typesOf(is, next)]
		if (side === "request") {
			for (const type of typesOutside(wasTypes, isTypes)) {
				breaks.add(`${where} no longer takes ${type}`)
			}
		} else {
			for (const type of typesOutside(isTypes, wasTypes)) {
				breaks.add(`${where} may now be ${type}`)
			}
		}
		if (branchesOf(was)[0] !== was || branchesOf(is)[0] !== is) {
			const branches = (
				schema: JsonObject,
				resolve: typeof old,
			): ReadonlyArray<readonly [string, JsonObject]> =>
				branchesOf(schema).map((branch) => {
					const resolved = resolve(branch)
					return [branchName(resolved, resolve), resolved]
				})
			const now = branches(is, next)
			for (const [name, branch] of branches(was, old)) {
				const same = now.filter(([other]) => other === name)
				if (same.length === 1 && same[0] !== undefined) {
					compare(where, branch, same[0][1], side, depth + 1)
				} else if (same.length === 0 && name.includes("=")) {
					breaks.add(`${where} no longer ${side === "request" ? "takes" : "sends"} ${name}`)
				}
			}
			return
		}
		if (side === "request") {
			const values = list(is["enum"])
			const gone = values.length === 0 ? [] : list(was["enum"]).filter((v) => !values.includes(v))
			for (const value of gone) {
				breaks.add(`${where} no longer takes ${JSON.stringify(value)}`)
			}
		}
		const [hadFields, hasFields] = [object(was["properties"]), object(is["properties"])]
		const [wasRequired, isRequired] = [list(was["required"]), list(is["required"])]
		for (const [name, field] of Object.entries(hadFields)) {
			const at = `${where}.${name}`
			if (hasFields[name] === undefined) {
				if (side === "answer" || is["additionalProperties"] === false) {
					breaks.add(`${at} is gone`)
				}
				continue
			}
			if (side === "answer" && wasRequired.includes(name) && !isRequired.includes(name)) {
				breaks.add(`${at} may be missing`)
			}
			compare(at, field, hasFields[name], side, depth + 1)
		}
		if (side === "request" && Object.keys(hadFields).length > 0) {
			for (const name of isRequired) {
				if (!wasRequired.includes(name)) {
					breaks.add(`${where}.${String(name)} is now required`)
				}
			}
		}
		if (was["items"] !== undefined && is["items"] !== undefined) {
			compare(`${where}[]`, was["items"], is["items"], side, depth + 1)
		}
	}

	const now = operations(after)
	for (const [name, operation] of operations(before)) {
		const current = now.get(name)
		if (current === undefined) {
			breaks.add(`${name} is gone`)
			continue
		}
		const parameters = (from: JsonObject) =>
			new Map(list(from["parameters"]).map((p) => [String(object(p)["name"]), object(p)] as const))
		const [had, has] = [parameters(operation), parameters(current)]
		for (const [parameter, was] of had) {
			const is = has.get(parameter)
			if (is === undefined) {
				breaks.add(`${name} parameter ${parameter} is gone`)
			} else {
				compare(`${name} parameter ${parameter}`, was["schema"], is["schema"], "request")
			}
		}
		for (const [parameter, is] of has) {
			if (is["required"] === true && had.get(parameter)?.["required"] !== true) {
				breaks.add(`${name} parameter ${parameter} is now required`)
			}
		}
		compare(
			`${name} request`,
			bodyOf(operation["requestBody"]),
			bodyOf(current["requestBody"]),
			"request",
		)
		for (const [status, response] of Object.entries(object(operation["responses"]))) {
			if (status.startsWith("2")) {
				compare(
					`${name} ${status}`,
					bodyOf(response),
					bodyOf(object(current["responses"])[status]),
					"answer",
				)
			}
		}
	}
	return [...breaks]
}
