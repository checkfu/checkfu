import { isJsonArray, isJsonObject } from "./JsonParse.ts"
import type { JsonObject, JsonValue } from "./JsonParse.ts"

/**
 * Where a response gets the values the API's schemas fill in for fields an older server leaves
 * out. Forge writes one per operation from those schemas.
 */
export type DefaultsPlan = ObjectDefaults | ArrayDefaults | UnionDefaults

/** The plan for each operation's result, by operation id. */
export interface DefaultsByOperation {
	readonly [operation: string]: DefaultsPlan
}

export interface ObjectDefaults {
	readonly object: { readonly [field: string]: FieldDefaults }
	/** The plan for every value of a record. */
	readonly values?: DefaultsPlan
}

export interface FieldDefaults {
	/** The value a missing field reads as. */
	readonly default?: JsonValue
	readonly plan?: DefaultsPlan
}

export interface ArrayDefaults {
	readonly array: DefaultsPlan
}

export interface UnionDefaults {
	/** The field whose value names the member. */
	readonly union: string
	readonly members: { readonly [tag: string]: DefaultsPlan }
}

const fillObject = (plan: ObjectDefaults, value: JsonObject): JsonObject => {
	const filled = new Map(Object.entries(value))
	for (const [field, fieldPlan] of Object.entries(plan.object)) {
		const given = filled.get(field)
		// Each response gets its own copy, so editing one never changes the table or another response.
		const current =
			given === undefined && fieldPlan.default !== undefined
				? structuredClone(fieldPlan.default)
				: given
		filled.set(
			field,
			current === undefined || fieldPlan.plan === undefined
				? current
				: fill(fieldPlan.plan, current),
		)
	}
	const values = plan.values
	if (values !== undefined) {
		for (const [key, item] of filled) {
			if (item !== undefined && !Object.hasOwn(plan.object, key)) {
				filled.set(key, fill(values, item))
			}
		}
	}
	return Object.fromEntries(filled)
}

const fill = (plan: DefaultsPlan, value: JsonValue): JsonValue => {
	if ("array" in plan) {
		return isJsonArray(value) ? value.map((item) => fill(plan.array, item)) : value
	}
	if (!isJsonObject(value)) {
		return value
	}
	if ("union" in plan) {
		const tag = value[plan.union]
		const member =
			typeof tag === "string" && Object.hasOwn(plan.members, tag) ? plan.members[tag] : undefined
		return member === undefined ? value : fill(member, value)
	}
	return fillObject(plan, value)
}

/** A copy of a response value with the defaults its plan names filled in where they are missing. */
export const applyDefaults = (
	plan: DefaultsPlan | undefined,
	value: JsonValue | undefined,
): JsonValue | undefined => (plan === undefined || value === undefined ? value : fill(plan, value))
