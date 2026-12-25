import type { Field, Forge, Group, Json, Method, Type } from "@cloudflare/forge"
import { PREAMBLE } from "@cloudflare/forge/ts"

export interface GeneratedFile {
	readonly path: string
	readonly content: string
}

interface EndpointRef {
	readonly group: string
	readonly endpoint: string
}

type SurfaceOperationKind = "unary" | "paginated" | "sse"
type SurfaceRetrySafety = "idempotent" | "pre-commit-only" | "idempotency-key-gated"

export interface SurfaceParam {
	readonly wireName: string
	readonly camelName: string
	readonly required: boolean
	readonly description: string
	readonly type: Type
}

interface SurfaceSseSpec {
	readonly cursorParam: string | undefined
	readonly cursorType: "number" | "string"
}

export interface SurfaceOperation {
	readonly operationId: string
	readonly groupPathCamel: ReadonlyArray<string>
	readonly cliGroup: string
	readonly cliCommand: string
	readonly cliMethod: string
	readonly methodName: string
	readonly apiGroup: string
	readonly apiEndpoint: string
	readonly httpMethod: string
	readonly path: string
	readonly summary: string
	readonly description: string
	readonly pathParams: ReadonlyArray<SurfaceParam>
	readonly queryParams: ReadonlyArray<SurfaceParam>
	readonly hasRequiredQuery: boolean
	readonly hasBody: boolean
	readonly bodyRequired: boolean
	readonly headers: ReadonlyArray<SurfaceParam>
	readonly supportsIdempotencyKey: boolean
	readonly requiresIdempotencyKey: boolean
	readonly noContent: boolean
	readonly kind: SurfaceOperationKind
	readonly retrySafety: SurfaceRetrySafety
	readonly sse: SurfaceSseSpec | undefined
	readonly group: Group
	readonly method: Method
}

export interface SurfaceGroupNode {
	readonly name: string
	readonly pascalPath: string
	readonly path: ReadonlyArray<string>
	readonly description: string
	readonly children: ReadonlyArray<SurfaceGroupNode>
	readonly operations: ReadonlyArray<SurfaceOperation>
}

export interface SurfaceCatalog {
	readonly root: SurfaceGroupNode
	readonly operations: ReadonlyArray<SurfaceOperation>
}

const VALID_JS_IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/

const RESERVED_MEMBER_NAMES = new Set([
	"constructor",
	"prototype",
	"then",
	"catch",
	"finally",
	"__proto__",
	"toString",
	"valueOf",
	"toJSON",
])

const RESERVED_ROOT_MEMBERS = new Set([
	...RESERVED_MEMBER_NAMES,
	"baseURL",
	"raw",
	"generateIdempotencyKey",
	"withOptions",
	"close",
])

const IDEMPOTENT_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS", "PUT", "DELETE"])

export const isJsonRecord = (value: Json | undefined): value is Readonly<Record<string, Json>> =>
	typeof value === "object" && value !== null && !Array.isArray(value)

export const isJsonArray = (value: Json | undefined): value is ReadonlyArray<Json> =>
	Array.isArray(value)

const readEndpointRef = (method: Method): EndpointRef => {
	const ext = method.extension("x-checkfu-endpoint")
	if (
		isJsonRecord(ext) &&
		typeof ext["group"] === "string" &&
		typeof ext["endpoint"] === "string"
	) {
		return { group: ext["group"], endpoint: ext["endpoint"] }
	}
	return {
		group: method.group.path[0]?.camel() ?? "root",
		endpoint: method.name.camel(),
	}
}

const unwrapNullableType = (ty: Type): Type => {
	if (ty.kind === "union") {
		const nonNull = ty.members.filter(
			(member) => !(member.kind === "scalar" && member.scalar === "null"),
		)
		if (nonNull.length === 1 && nonNull[0] !== undefined) {
			return nonNull[0]
		}
	}
	return ty
}

export const collectFieldsFromType = (
	ty: Type | undefined,
	out: Map<string, Field>,
	keyOf: (field: Field) => string = (field) => field.wireName,
): void => {
	if (ty === undefined) {
		return
	}
	switch (ty.kind) {
		case "object": {
			for (const field of ty.fields) {
				const key = keyOf(field)
				if (!out.has(key)) {
					out.set(key, field)
				}
			}
			return
		}
		case "intersection":
		case "union": {
			for (const member of ty.members) {
				collectFieldsFromType(member, out, keyOf)
			}
			return
		}
		case "model": {
			collectFieldsFromType(ty.model.type, out, keyOf)
			return
		}
		default:
			return
	}
}

/** The fields a value must have in every shape the type allows. */
export const requiredFieldNames = (ty: Type | undefined): ReadonlySet<string> => {
	switch (ty?.kind) {
		case "object":
			return new Set(ty.fields.filter((field) => field.required).map((field) => field.wireName))
		case "intersection":
			return new Set(ty.members.flatMap((member) => [...requiredFieldNames(member)]))
		case "union": {
			const [first = new Set<string>(), ...others] = ty.members.map(requiredFieldNames)
			return new Set([...first].filter((name) => others.every((names) => names.has(name))))
		}
		case "model":
			return requiredFieldNames(ty.model.type)
		default:
			return new Set()
	}
}

export const isIntegerScalar = (ty: Type): boolean => {
	const unwrapped = unwrapNullableType(ty)
	if (unwrapped.kind === "scalar" && unwrapped.scalar === "number") {
		return unwrapped.number !== "float" && unwrapped.number !== "double"
	}
	return false
}

export const isNumberScalar = (ty: Type): boolean => {
	const unwrapped = unwrapNullableType(ty)
	return unwrapped.kind === "scalar" && unwrapped.scalar === "number"
}

export const isBooleanScalar = (ty: Type): boolean => {
	const unwrapped = unwrapNullableType(ty)
	return unwrapped.kind === "scalar" && unwrapped.scalar === "boolean"
}

export const extractStringLiterals = (ty: Type): ReadonlyArray<string> | undefined => {
	const unwrapped = unwrapNullableType(ty)
	if (unwrapped.kind === "enum" && unwrapped.values.every((v) => typeof v === "string")) {
		return unwrapped.values
	}
	return undefined
}

/** The type of a list's entries; any other type is returned as it is. */
export const entryOf = (ty: Type): Type => {
	const unwrapped = unwrapNullableType(ty)
	return unwrapped.kind === "array"
		? unwrapped.elem
		: unwrapped.kind === "model"
			? entryOf(unwrapped.model.type)
			: ty
}

export const extractArrayMaxItems = (ty: Type): number | undefined => {
	const unwrapped = unwrapNullableType(ty)
	if (unwrapped.kind === "array") {
		return unwrapped.maxItems
	}
	if (unwrapped.kind === "model") {
		return extractArrayMaxItems(unwrapped.model.type)
	}
	return undefined
}

export const isObjectOrComplexUnion = (ty: Type): boolean => {
	const unwrapped = unwrapNullableType(ty)
	if (unwrapped.kind === "object" || unwrapped.kind === "array") {
		return true
	}
	if (unwrapped.kind === "model") {
		return isObjectOrComplexUnion(unwrapped.model.type)
	}
	if (unwrapped.kind === "union") {
		return unwrapped.members.some((m) => isObjectOrComplexUnion(m) || isNumberScalar(m))
	}
	return false
}

export const isAnyJson = (ty: Type): boolean => {
	const unwrapped = unwrapNullableType(ty)
	return unwrapped.kind === "scalar" && unwrapped.scalar === "unknown"
}

const isSseMethod = (method: Method): boolean =>
	method.responses.some((res) => res.contents.some((c) => c.mediaType === "text/event-stream"))

const splitInlineTypeImports = (content: string): string =>
	content.replaceAll(
		/^import\s*\{([^}]+)\}\s*from\s*("[^"]+")/gm,
		(fullMatch, specifiers: string, source: string) => {
			const parts = specifiers
				.split(",")
				.map((part) => part.trim())
				.filter((part) => part.length > 0)
			const typeSpecs: Array<string> = []
			const valueSpecs: Array<string> = []
			for (const part of parts) {
				if (part.startsWith("type ")) {
					typeSpecs.push(part.slice("type ".length).trim())
				} else {
					valueSpecs.push(part)
				}
			}
			if (typeSpecs.length === 0) {
				return fullMatch
			}
			const lines: Array<string> = []
			if (valueSpecs.length > 0) {
				lines.push(`import { ${valueSpecs.join(", ")} } from ${source}`)
			}
			lines.push(`import type { ${typeSpecs.join(", ")} } from ${source}`)
			return lines.join("\n")
		},
	)

const rewriteRelativeJsToTsImports = (content: string): string =>
	content.replaceAll(
		/(^import(?:\s+type)?\s+(?:\{[^}]*\}|[^\n]*?)\s+from\s+["']\.{1,2}\/[^"'\n]+)\.js(["'])/gm,
		"$1.ts$2",
	)

export const cleanGeneratedHeader = (content: string): string => {
	const header = "// Code generated by @cloudflare/forge. DO NOT EDIT.\n\n"
	const withHeader = content.startsWith(PREAMBLE)
		? `${header}${content.slice(PREAMBLE.length)}`
		: content
	return rewriteRelativeJsToTsImports(splitInlineTypeImports(withHeader))
}

const assertValidIdentifier = (value: string, context: string, isRootMember = false): void => {
	if (!VALID_JS_IDENT.test(value)) {
		throw new Error(`Invalid generated identifier "${value}" for ${context}.`)
	}
	const reserved = isRootMember ? RESERVED_ROOT_MEMBERS : RESERVED_MEMBER_NAMES
	if (reserved.has(value)) {
		throw new Error(`Reserved generated member name "${value}" for ${context}.`)
	}
}

const extractPathParamOrder = (pathTemplate: string): ReadonlyArray<string> => {
	const order: Array<string> = []
	for (const match of pathTemplate.matchAll(/\{([^}]+)\}/g)) {
		const name = match[1]?.trim()
		if (name !== undefined && name.length > 0) {
			order.push(name)
		}
	}
	return order
}

const fieldToParam = (field: Field): SurfaceParam => ({
	wireName: field.wireName,
	camelName: field.name.camel(),
	required: field.required,
	description: field.description,
	type: field.type,
})

const hasIntQueryHint = (method: Method, wireName: string): boolean => {
	const cliExt = method.extension("x-checkfu-cli")
	if (!isJsonRecord(cliExt)) {
		return false
	}
	const intQueryParams = cliExt["intQueryParams"]
	return isJsonRecord(intQueryParams) && intQueryParams[wireName] !== undefined
}

const isPaginated = (method: Method, queryParams: ReadonlyArray<SurfaceParam>): boolean => {
	if (
		method.httpMethod.toUpperCase() !== "GET" ||
		!queryParams.some((param) => param.wireName === "page")
	) {
		return false
	}
	const okResponse = method.responses.find((response) => response.status === "200")
	if (okResponse?.json === undefined) {
		return false
	}
	const fields = new Map<string, Field>()
	collectFieldsFromType(okResponse.json.type, fields)
	const data = fields.get("data")
	return (
		data !== undefined && unwrapNullableType(data.type).kind === "array" && fields.has("next_page")
	)
}

const detectSse = (
	method: Method,
	queryParams: ReadonlyArray<SurfaceParam>,
	endpointRef: EndpointRef,
): SurfaceSseSpec | undefined => {
	if (!isSseMethod(method)) {
		return undefined
	}
	if (method.httpMethod.toUpperCase() !== "GET" || method.body !== undefined) {
		throw new Error(
			`Unsupported SSE endpoint ${endpointRef.group}.${endpointRef.endpoint}: streaming endpoints must use GET without a request body.`,
		)
	}
	const cursorField = queryParams.find((q) => q.wireName === "after")
	const cursorType =
		cursorField !== undefined &&
		(isIntegerScalar(cursorField.type) || hasIntQueryHint(method, cursorField.wireName))
			? "number"
			: "string"
	return {
		cursorParam: cursorField?.wireName,
		cursorType,
	}
}

const buildOperation = (group: Group, method: Method): SurfaceOperation => {
	const groupPathCamel = group.path.map((part) => part.camel())
	const methodName = method.name.camel()
	const cliGroup = group.path.map((part) => part.kebab()).join(":")
	const cliMethod = method.name.kebab()
	const cliCommand = cliGroup.length > 0 ? `${cliGroup} ${cliMethod}` : cliMethod
	const memberPath = [...groupPathCamel, methodName]
	const operationId = memberPath.join(".")

	for (const [idx, seg] of groupPathCamel.entries()) {
		assertValidIdentifier(seg, `group "${operationId}"`, idx === 0)
	}
	assertValidIdentifier(methodName, `method "${operationId}"`, groupPathCamel.length === 0)

	const endpointRef = readEndpointRef(method)
	assertValidIdentifier(endpointRef.group, `x-checkfu-endpoint.group for "${operationId}"`)
	assertValidIdentifier(endpointRef.endpoint, `x-checkfu-endpoint.endpoint for "${operationId}"`)

	const httpMethod = method.httpMethod.toUpperCase()

	const allRequestFields = new Map<string, Field>()
	collectFieldsFromType(method.request, allRequestFields)

	const pathFieldMap = new Map<string, SurfaceParam>()
	const queryParams: Array<SurfaceParam> = []

	for (const field of allRequestFields.values()) {
		const loc = method.location(field)
		if (loc?.in === "path") {
			pathFieldMap.set(field.wireName, fieldToParam(field))
		} else if (loc?.in === "query") {
			queryParams.push(fieldToParam(field))
		}
	}

	const pathOrder = extractPathParamOrder(method.path)
	const pathParams: Array<SurfaceParam> = []
	for (const wireName of pathOrder) {
		const param = pathFieldMap.get(wireName)
		if (param !== undefined) {
			pathParams.push(param)
			pathFieldMap.delete(wireName)
		}
	}
	for (const remaining of pathFieldMap.values()) {
		pathParams.push(remaining)
	}

	const headers = (method.headers?.fields ?? []).map(fieldToParam)
	const supportsIdempotencyKey = headers.some((h) => h.wireName.toLowerCase() === "idempotency-key")
	const requiresIdempotencyKey = headers.some(
		(h) => h.wireName.toLowerCase() === "idempotency-key" && h.required,
	)

	const sse = detectSse(method, queryParams, endpointRef)
	const kind: SurfaceOperationKind =
		sse !== undefined ? "sse" : isPaginated(method, queryParams) ? "paginated" : "unary"
	const noContent =
		kind === "unary" && method.responses.some((r) => r.status === "204" && r.contents.length === 0)

	const declared = method.extension("x-checkfu-idempotent")
	const retrySafety: SurfaceRetrySafety =
		declared === true
			? "idempotent"
			: supportsIdempotencyKey
				? "idempotency-key-gated"
				: declared !== false && IDEMPOTENT_HTTP_METHODS.has(httpMethod)
					? "idempotent"
					: "pre-commit-only"

	return {
		operationId,
		groupPathCamel,
		cliGroup,
		cliCommand,
		cliMethod,
		methodName,
		apiGroup: endpointRef.group,
		apiEndpoint: endpointRef.endpoint,
		httpMethod,
		path: method.path,
		summary: method.summary,
		description: method.description,
		pathParams,
		queryParams,
		hasRequiredQuery: queryParams.some((q) => q.required),
		hasBody: method.body !== undefined,
		bodyRequired: method.body?.required ?? false,
		headers,
		supportsIdempotencyKey,
		requiresIdempotencyKey,
		noContent,
		kind,
		retrySafety,
		sse,
		group,
		method,
	}
}

const buildGroupNode = (
	group: Group,
	seenOperationIds: Set<string>,
	allOperations: Array<SurfaceOperation>,
): SurfaceGroupNode | undefined => {
	const isRoot = group.path.length === 0
	const name = isRoot ? "" : (group.path.at(-1)?.camel() ?? "")
	const path = group.path.map((part) => part.camel())
	const pascalPath = group.path.map((part) => part.pascal()).join("")

	const operations: Array<SurfaceOperation> = []
	const seenMethodNames = new Set<string>()
	for (const method of group.methods) {
		const op = buildOperation(group, method)
		if (seenMethodNames.has(op.methodName)) {
			throw new Error(
				`Duplicate method name "${op.methodName}" in group "${path.join(".") || "<root>"}".`,
			)
		}
		if (seenOperationIds.has(op.operationId)) {
			throw new Error(`Duplicate operationId "${op.operationId}" in OpenAPI surface catalog.`)
		}
		seenMethodNames.add(op.methodName)
		seenOperationIds.add(op.operationId)
		operations.push(op)
		allOperations.push(op)
	}

	const children: Array<SurfaceGroupNode> = []
	const seenChildNames = new Set<string>()
	for (const childGroup of group.children) {
		const childNode = buildGroupNode(childGroup, seenOperationIds, allOperations)
		if (childNode === undefined) {
			continue
		}
		if (seenChildNames.has(childNode.name)) {
			throw new Error(
				`Duplicate child group "${childNode.name}" under "${path.join(".") || "<root>"}".`,
			)
		}
		if (seenMethodNames.has(childNode.name)) {
			throw new Error(
				`Collision between subgroup "${childNode.name}" and method "${childNode.name}" in group "${path.join(".") || "<root>"}".`,
			)
		}
		seenChildNames.add(childNode.name)
		children.push(childNode)
	}

	for (const op of operations) {
		if (op.kind !== "paginated") {
			continue
		}
		for (const companion of [`${op.methodName}Pages`, `${op.methodName}Stream`]) {
			if (seenMethodNames.has(companion) || seenChildNames.has(companion)) {
				throw new Error(
					`Pagination companion "${companion}" collides with an existing member in group "${path.join(".") || "<root>"}".`,
				)
			}
		}
	}

	if (!isRoot && operations.length === 0 && children.length === 0) {
		return undefined
	}

	return {
		name,
		pascalPath,
		path,
		description: group.description,
		children,
		operations,
	}
}

export const buildSurfaceCatalog = (forge: Forge): SurfaceCatalog => {
	const rootGroup = forge.groups.find((g) => g.path.length === 0)
	if (rootGroup === undefined) {
		return {
			root: {
				name: "",
				pascalPath: "",
				path: [],
				description: "",
				children: [],
				operations: [],
			},
			operations: [],
		}
	}
	const seenOperationIds = new Set<string>()
	const operations: Array<SurfaceOperation> = []
	const root = buildGroupNode(rootGroup, seenOperationIds, operations) ?? {
		name: "",
		pascalPath: "",
		path: [],
		description: "",
		children: [],
		operations: [],
	}
	return { root, operations }
}
