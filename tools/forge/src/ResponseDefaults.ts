import { CheckfuApi, SessionStreamEvent } from "@checkfu/sdk/Api"
import type { DefaultsPlan, FieldDefaults } from "@checkfu/sdk/ResponseDefaults"
import * as Schema from "effect/Schema"
import * as AST from "effect/SchemaAST"
import type { SurfaceOperation } from "./SurfaceCatalog.ts"

const unwrap = (ast: AST.AST): AST.AST => (AST.isSuspend(ast) ? unwrap(ast.thunk()) : ast)

// The wire value a field reads as when it is missing, found by decoding an object without it.
const defaultOf = (name: string, field: AST.AST): Schema.Json => {
	const struct = Schema.Struct({ [name]: Schema.make<Schema.Codec<unknown, unknown>>(field) })
	const encoded = Schema.encodeUnknownSync(struct)(Schema.decodeSync(struct)({}))
	const value = encoded[name]
	if (!Schema.is(Schema.Json)(value)) {
		throw new Error(`The default for ${name} is not JSON.`)
	}
	return value
}

const literalTag = (member: AST.AST, key: string): string | undefined => {
	const object = unwrap(member)
	if (!AST.isObjects(object)) {
		return undefined
	}
	const field = object.propertySignatures.find((property) => property.name === key)
	const literal = field === undefined ? undefined : unwrap(field.type)
	return literal !== undefined && AST.isLiteral(literal) && typeof literal.literal === "string"
		? literal.literal
		: undefined
}

const objectMembers = (union: AST.Union): ReadonlyArray<AST.Objects> =>
	union.types.flatMap((member) => {
		const ast = unwrap(member)
		return AST.isUnion(ast) ? objectMembers(ast) : AST.isObjects(ast) ? [ast] : []
	})

const makePlanner = () => {
	const plans = new Map<AST.AST, DefaultsPlan | undefined>()
	const planOf = (input: AST.AST): DefaultsPlan | undefined => {
		const ast = unwrap(input)
		if (plans.has(ast)) {
			return plans.get(ast)
		}
		plans.set(ast, undefined)
		const plan = build(ast)
		plans.set(ast, plan)
		return plan
	}
	const build = (ast: AST.AST): DefaultsPlan | undefined => {
		if (AST.isArrays(ast)) {
			const rest = ast.rest[0]
			const item = rest === undefined ? undefined : planOf(rest)
			return item === undefined ? undefined : { array: item }
		}
		if (AST.isUnion(ast)) {
			// Only object members can hold defaults; a null or string member is left as it is.
			const objects = objectMembers(ast)
			const members = objects.flatMap((member) => {
				const plan = planOf(member)
				return plan === undefined ? [] : [{ member, plan }]
			})
			if (members.length === 0) {
				return undefined
			}
			// A value that is not an object is left as it is, so one object member needs no tag.
			const [only] = members
			if (objects.length === 1 && only !== undefined) {
				return only.plan
			}
			const key = ["type", "kind"].find((candidate) =>
				objects.every((member) => literalTag(member, candidate) !== undefined),
			)
			if (key === undefined) {
				throw new Error(
					"A union with defaults needs a literal type or kind field to tell members apart.",
				)
			}
			return {
				union: key,
				members: Object.fromEntries(
					members.map(({ member, plan }) => [literalTag(member, key) ?? "", plan]),
				),
			}
		}
		if (!AST.isObjects(ast)) {
			return undefined
		}
		const fields: Record<string, FieldDefaults> = {}
		for (const property of ast.propertySignatures) {
			const name = String(property.name)
			const filled = AST.isOptional(AST.toEncoded(property.type)) && !AST.isOptional(property.type)
			const nested = planOf(property.type)
			if (filled || nested !== undefined) {
				fields[name] = {
					...(filled ? { default: defaultOf(name, property.type) } : {}),
					...(nested === undefined ? {} : { plan: nested }),
				}
			}
		}
		const record = ast.indexSignatures[0]
		const values = record === undefined ? undefined : planOf(record.type)
		if (Object.keys(fields).length === 0 && values === undefined) {
			return undefined
		}
		return { object: fields, ...(values === undefined ? {} : { values }) }
	}
	return planOf
}

/** The generated table of response defaults by operation id, and for session stream events. */
export const generateResponseDefaultsFile = (
	operations: ReadonlyArray<SurfaceOperation>,
	header: string,
): string => {
	const planOf = makePlanner()
	const byOperation: Record<string, DefaultsPlan> = {}
	const groups = new Map<
		string,
		{ readonly endpoints: Record<string, { readonly success: ReadonlySet<Schema.Top> }> }
	>(Object.entries(CheckfuApi.groups))
	for (const operation of operations) {
		const endpoint = groups.get(operation.apiGroup)?.endpoints[operation.apiEndpoint]
		if (endpoint === undefined) {
			throw new Error(`No API endpoint for ${operation.operationId}.`)
		}
		for (const success of endpoint.success) {
			const plan = planOf(success.ast)
			if (plan !== undefined) {
				byOperation[operation.operationId] = plan
			}
		}
	}
	const sorted = Object.fromEntries(
		Object.entries(byOperation).sort(([left], [right]) => left.localeCompare(right)),
	)
	const events = planOf(SessionStreamEvent.ast)
	return [
		header,
		'import type { DefaultsByOperation, DefaultsPlan } from "../ResponseDefaults.ts"',
		"",
		"/** Values the API's schemas fill in for response fields an older server leaves out, by operation. */",
		`export const RESPONSE_DEFAULTS: DefaultsByOperation = ${JSON.stringify(sorted)}`,
		"",
		"/** The same for each event a session event stream sends. */",
		`export const SESSION_STREAM_EVENT_DEFAULTS: DefaultsPlan | undefined = ${JSON.stringify(events)}`,
		"",
	].join("\n")
}
