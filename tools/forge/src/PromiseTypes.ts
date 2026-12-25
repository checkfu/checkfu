import * as Api from "@checkfu/sdk/Api"
import * as Schemas from "@checkfu/sdk/Schemas"
import * as Schema from "effect/Schema"
import * as AST from "effect/SchemaAST"
import type { SurfaceOperation } from "./SurfaceCatalog.ts"

// A request body takes optional fields as undefined and secrets as a string or secret(); a result
// is read as sent. Both see timestamps as ISO 8601 strings and IDs without their brands.
type Mode = "result" | "body"

interface Endpoint {
	readonly success: ReadonlySet<Schema.Top>
	readonly params?: Schema.Top | undefined
	readonly query?: Schema.Top | undefined
	readonly payload: ReadonlyMap<string, { readonly schemas: ReadonlyArray<Schema.Top> }>
}

// Types the SDK exports by name from its dependency-free entry.
const PUBLIC_TYPES = {
	SessionEvent: Api.SessionEvent,
	SessionEventPreview: Api.SessionEventPreview,
	SessionStreamEvent: Api.SessionStreamEvent,
	ListSessionEventsResponse: Api.ListSessionEventsResponse,
	SessionUsage: Api.SessionUsage,
	ModelRequestUsage: Api.ModelRequestUsage,
	TextBlock: Schemas.TextBlock,
	PermissionSource: Schemas.PermissionSource,
	ToolAnnotations: Schemas.ToolAnnotations,
	ToolRejection: Schemas.ToolRejection,
	WebhookEventType: Schemas.WebhookEventType,
	MemorySnapshot: Schemas.MemorySnapshot,
	MemoryStoreSnapshot: Schemas.MemoryStoreSnapshot,
} as const

const VALID_IDENTIFIER = /^[A-Za-z_$][\w$]*$/u

const propertyKey = (name: PropertyKey): string => {
	const text = String(name)
	return VALID_IDENTIFIER.test(text) ? text : JSON.stringify(text)
}

// Integers of five digits or more are grouped by thousands, as the lint rules ask of written numbers.
const literalText = (value: AST.LiteralValue): string => {
	if (typeof value === "bigint") {
		return `${value}n`
	}
	if (typeof value === "number" && Number.isSafeInteger(value) && Math.abs(value) >= 10_000) {
		return value.toLocaleString("en-US").replaceAll(",", "_")
	}
	return JSON.stringify(value)
}

// Members as written once each, in their first order.
const unionText = (members: ReadonlyArray<string>): string => {
	const unique = [...new Set(members)]
	return unique.length === 0 ? "never" : unique.map(wrap).join(" | ")
}

// A union's members with every nested union opened, so a member two of them share is written once.
const unionMembers = (ast: AST.Union): ReadonlyArray<AST.AST> =>
	ast.types.flatMap((member) => (AST.isUnion(member) ? unionMembers(member) : [member]))

const declarationKind = (ast: AST.Declaration): string => {
	const annotations = ast.annotations ?? {}
	const constructor = annotations["typeConstructor"]
	const tag =
		typeof constructor === "object" && constructor !== null && "_tag" in constructor
			? String(constructor._tag)
			: undefined
	return tag ?? String(annotations["expected"] ?? annotations["identifier"] ?? "")
}

const schemaNames = (): Map<AST.AST, string> => {
	const names = new Map<AST.AST, string>()
	for (const namespace of [Api, Schemas]) {
		for (const [name, value] of Object.entries(namespace)) {
			if (Schema.isSchema(value) && VALID_IDENTIFIER.test(name)) {
				const ast = AST.toType(value.ast)
				if ((AST.isObjects(ast) || AST.isUnion(ast)) && !names.has(ast)) {
					names.set(ast, name)
				}
			}
		}
	}
	return names
}

interface Printer {
	readonly print: (ast: AST.AST, mode: Mode) => string
	/** A query: its own optional fields also take undefined; their values read as results do. */
	readonly query: (ast: AST.AST) => string
	readonly declarations: () => ReadonlyArray<string>
}

const makePrinter = (): Printer => {
	const names = schemaNames()
	const hoisted = new Map<string, string>()
	const order: Array<string> = []
	const assigned = new Map<AST.AST, Map<Mode, string>>()
	const taken = new Set<string>()

	const named = (ast: AST.AST, mode: Mode): string | undefined => {
		const base = names.get(ast)
		if (base === undefined) {
			return undefined
		}
		const existing = assigned.get(ast)?.get(mode)
		if (existing !== undefined) {
			return existing
		}
		const wanted = `Json${base}${mode === "body" ? "Input" : ""}`
		let name = wanted
		for (let index = 2; taken.has(name); index++) {
			name = `${wanted}${index}`
		}
		taken.add(name)
		const modes = assigned.get(ast) ?? new Map<Mode, string>()
		modes.set(mode, name)
		assigned.set(ast, modes)
		hoisted.set(name, inline(ast, mode))
		order.push(name)
		return name
	}

	const print = (input: AST.AST, mode: Mode): string => {
		const resolved = AST.isSuspend(input) ? input.thunk() : input
		// A union that also reads values of a later release is written as its first member, the values that exist.
		const ast =
			AST.isUnion(resolved) && resolved.annotations?.["knownFirst"] === true
				? (resolved.types[0] ?? resolved)
				: resolved
		return named(ast, mode) ?? inline(ast, mode)
	}

	const inline = (ast: AST.AST, mode: Mode): string => {
		switch (ast._tag) {
			case "String": {
				const known = ast.checks?.at(-1)?.annotations?.["knownValues"]
				if (AST.isAST(known)) {
					return print(known, mode)
				}
				return mode === "body" && ast.annotations?.["format"] === "password"
					? "JsonSecretInput"
					: "string"
			}
			case "Number":
				return "number"
			case "Boolean":
				return "boolean"
			case "BigInt":
				return "bigint"
			case "Symbol":
				return "symbol"
			case "Null":
				return "null"
			case "Undefined":
				return "undefined"
			case "Void":
				return "void"
			case "Never":
				return "never"
			case "Unknown":
			case "Any":
				return "unknown"
			case "ObjectKeyword":
				return "object"
			case "Literal":
				return literalText(ast.literal)
			case "Enum":
				return ast.enums.map(([, value]) => JSON.stringify(value)).join(" | ") || "never"
			case "TemplateLiteral":
				return `\`${ast.parts.map((part) => (AST.isLiteral(part) ? String(part.literal) : `\${${print(part, mode)}}`)).join("")}\``
			case "Union":
				return unionText(unionMembers(ast).map((member) => print(member, mode)))
			case "Arrays": {
				// A result reads a tuple as an array of its members, as the schema-derived types do.
				if (mode === "result") {
					return `ReadonlyArray<${unionText([...ast.elements, ...ast.rest].map((item) => print(item, mode)))}>`
				}
				const elements = ast.elements.map(
					(element) => `${wrap(print(element, mode))}${AST.isOptional(element) ? "?" : ""}`,
				)
				const [rest, ...after] = ast.rest
				if (elements.length === 0 && rest !== undefined && after.length === 0) {
					return `ReadonlyArray<${print(rest, mode)}>`
				}
				const restItems = ast.rest.map((item, index) =>
					index === 0 ? `...Array<${print(item, mode)}>` : print(item, mode),
				)
				return `readonly [${[...elements, ...restItems].join(", ")}]`
			}
			case "Objects": {
				const fields = ast.propertySignatures.map((property) => {
					const optional = AST.isOptional(property.type)
					const value = print(property.type, mode)
					return `readonly ${propertyKey(property.name)}${optional ? "?" : ""}: ${optional && mode === "body" ? `${value} | undefined` : value}`
				})
				const records = ast.indexSignatures.map(
					(index) => `readonly [key: ${print(index.parameter, mode)}]: ${print(index.type, mode)}`,
				)
				const members = [...fields, ...records]
				return members.length === 0 ? "{}" : `{ ${members.join("; ")} }`
			}
			case "Declaration": {
				const kind = declarationKind(ast)
				if (kind === "DateTime.Utc") {
					return "string"
				}
				if (kind === "Uint8Array") {
					return "Uint8Array"
				}
				if (kind === "JSON value") {
					return "JsonValue"
				}
				if (kind.includes("secret(value)")) {
					return mode === "body" ? "JsonSecretInput" : "string"
				}
				throw new Error(`No plain type for the schema declaration "${kind}".`)
			}
			default:
				throw new Error(`No plain type for the schema node ${ast._tag}.`)
		}
	}

	const query = (ast: AST.AST): string => {
		if (!AST.isObjects(ast) || ast.indexSignatures.length > 0) {
			throw new Error("A query is an object with named fields.")
		}
		const fields = ast.propertySignatures.map((property) => {
			const optional = AST.isOptional(property.type)
			const value = print(property.type, "result")
			return `readonly ${propertyKey(property.name)}${optional ? "?" : ""}: ${optional ? `${value} | undefined` : value}`
		})
		return fields.length === 0 ? "{}" : `{ ${fields.join("; ")} }`
	}

	return {
		print,
		query,
		declarations: () =>
			order.map((name) => `export type ${name} = ${hoisted.get(name) ?? "never"}`),
	}
}

const wrap = (text: string): string =>
	text.includes(" | ") && !text.startsWith("{") && !text.startsWith("ReadonlyArray<")
		? `(${text})`
		: text

const endpointOf = (operation: SurfaceOperation): Endpoint => {
	const groups = new Map<string, { readonly endpoints: Record<string, Endpoint> }>(
		Object.entries(Api.CheckfuApi.groups),
	)
	const endpoint = groups.get(operation.apiGroup)?.endpoints[operation.apiEndpoint]
	if (endpoint === undefined) {
		throw new Error(`No API endpoint for ${operation.operationId}.`)
	}
	return endpoint
}

const isJsonPayload = (schema: Schema.Top): boolean => {
	const encoding = schema.ast.annotations?.["~httpApiEncoding"]
	return (
		encoding === undefined ||
		(typeof encoding === "object" &&
			encoding !== null &&
			"_tag" in encoding &&
			encoding._tag === "Json")
	)
}

/**
 * Plain TypeScript types for every operation's path, query, body and result, and for the
 * session event stream, so the Promise client's declarations need no other package.
 */
export const generatePromiseTypes = (operations: ReadonlyArray<SurfaceOperation>): string => {
	const printer = makePrinter()
	const entries = operations.map((operation) => {
		const endpoint = endpointOf(operation)
		const params = endpoint.params === undefined ? undefined : AST.toType(endpoint.params.ast)
		const path =
			params !== undefined && AST.isObjects(params)
				? `{ ${params.propertySignatures
						.map(
							(property) =>
								`readonly ${propertyKey(property.name)}: ${AST.isNumber(AST.toType(property.type)) ? "number" : "string"}`,
						)
						.join("; ")} }`
				: "never"
		const query =
			endpoint.query === undefined ? "never" : printer.query(AST.toType(endpoint.query.ast))
		const bodies = [...endpoint.payload.values()].flatMap(({ schemas }) =>
			schemas.flatMap((schema) =>
				isJsonPayload(schema) ? [printer.print(AST.toType(schema.ast), "body")] : [],
			),
		)
		// A streamed success (events or file bytes) has no JSON result; its methods are written by hand.
		const results = [...endpoint.success].flatMap((schema) => {
			const ast = AST.toType(schema.ast)
			return AST.isDeclaration(ast) ? [] : [printer.print(ast, "result")]
		})
		return `\t${JSON.stringify(operation.operationId)}: { readonly path: ${path}; readonly query: ${query}; readonly body: ${unionText(bodies)}; readonly result: ${unionText(results)} }`
	})
	const named = Object.entries(PUBLIC_TYPES).flatMap(([name, schema]) => {
		const text = printer.print(AST.toType(schema.ast), "result")
		return text === `Json${name}` ? [] : [`export type Json${name} = ${text}`]
	})
	return [
		"/** A JSON value as the API sends or takes it. */",
		"export type JsonValue = string | number | boolean | null | ReadonlyArray<JsonValue> | { readonly [key: string]: JsonValue }",
		...printer.declarations(),
		...named,
		"/** The plain path, query, body and result types of every operation, by operation ID. */",
		"export interface PromiseOperationTypes {",
		...entries,
		"}",
	].join("\n")
}
