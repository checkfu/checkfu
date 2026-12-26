import { posix } from "node:path"
import { parseSync } from "oxc-parser"
import type { Program } from "oxc-parser"
import * as Schema from "effect/Schema"

/** The TypeScript sources and package.json files of one release, by their path in the repository. */
export type SourceTree = ReadonlyMap<string, string>

type Field =
	| string
	| number
	| boolean
	| bigint
	| RegExp
	| null
	| undefined
	| Syntax
	| ReadonlyArray<Field>
interface Syntax {
	readonly type: string
	readonly start: number
	readonly end: number
	readonly [key: string]: Field
}
interface Declared {
	readonly node: Syntax
	readonly kind: "type" | "value"
	readonly from: number
	readonly to: number
}
interface SourceFile {
	readonly path: string
	readonly text: string
	readonly program: Syntax
	readonly declared: ReadonlyMap<string, ReadonlyArray<Declared>>
	readonly imports: ReadonlyMap<string, { readonly module: string; readonly name: string }>
	readonly reExports: ReadonlyArray<string>
}
/** A piece of syntax, its file, and the last declaration that led to it. */
interface Place {
	readonly file: SourceFile
	readonly node: Syntax
	readonly name?: string | undefined
	readonly optional?: boolean
	/** The value stands in for a type that only the compiler knows. */
	readonly inferred?: boolean
}

const isSyntax = (value: Field | Program): value is Syntax =>
	typeof value === "object" &&
	value !== null &&
	"type" in value &&
	typeof value.type === "string" &&
	"start" in value
const isList = (value: Field): value is ReadonlyArray<Field> => Array.isArray(value)
const child = (value: Field): Syntax | undefined => (isSyntax(value) ? value : undefined)
const children = (value: Field): ReadonlyArray<Syntax> =>
	isList(value) ? value.filter((item) => isSyntax(item)) : []
const word = (value: Field): string | undefined => (typeof value === "string" ? value : undefined)

const POSITIONS = new Set(["type", "start", "end", "range", "loc", "raw", "parent"])
const FUNCTIONS = new Set([
	"ArrowFunctionExpression",
	"FunctionDeclaration",
	"FunctionExpression",
	"TSFunctionType",
	"TSMethodSignature",
])
const PackageExports = Schema.Struct({
	exports: Schema.optionalKey(
		Schema.Record(
			Schema.String,
			Schema.Union([Schema.String, Schema.Struct({ default: Schema.String })]),
		),
	),
})
const decodePackage = Schema.decodeUnknownSync(Schema.fromJsonString(PackageExports))

const visit = (node: Syntax, see: (node: Syntax) => void): void => {
	see(node)
	for (const [key, value] of Object.entries(node)) {
		if (key !== "parent") {
			for (const item of isList(value) ? value : [value]) {
				if (isSyntax(item)) {
					visit(item, see)
				}
			}
		}
	}
}

const keyOf = (node: Syntax): string | undefined => {
	const key = child(node["key"])
	return key === undefined || node["computed"] === true
		? undefined
		: (word(key["name"]) ?? word(key["value"]))
}

const calleeName = (node: Syntax): string | undefined => {
	const callee = child(node["callee"])
	return word(child(callee?.["property"])?.["name"]) ?? word(callee?.["name"])
}

const parse = (path: string, text: string): SourceFile => {
	const { program } = parseSync(path, text)
	if (!isSyntax(program)) {
		throw new Error(`${path} could not be read.`)
	}
	const declared = new Map<string, Array<Declared>>()
	const imports = new Map<string, { module: string; name: string }>()
	const reExports: Array<string> = []
	const collect = (node: Syntax, from: number, to: number): void => {
		const id = word(child(node["id"])?.["name"])
		if (id !== undefined && node.type !== "FunctionExpression") {
			const kind =
				node.type === "TSTypeAliasDeclaration" || node.type === "TSInterfaceDeclaration"
					? "type"
					: "value"
			declared.set(id, [...(declared.get(id) ?? []), { node, kind, from, to }])
		}
		const module = word(child(node["source"])?.["value"])
		if (module !== undefined && node.type === "ExportAllDeclaration") {
			reExports.push(module)
		} else if (module !== undefined) {
			for (const part of children(node["specifiers"])) {
				const local = child(part[node.type === "ImportDeclaration" ? "local" : "exported"])
				const imported = child(part[node.type === "ImportDeclaration" ? "imported" : "local"])
				const name = word(local?.["name"])
				if (name !== undefined) {
					imports.set(name, { module, name: word(imported?.["name"]) ?? "*" })
				}
			}
		}
		const opens = FUNCTIONS.has(node.type) || node.type === "BlockStatement"
		for (const [key, value] of Object.entries(node)) {
			if (key !== "parent") {
				for (const item of isList(value) ? value : [value]) {
					if (isSyntax(item)) {
						collect(item, opens ? node.start : from, opens ? node.end : to)
					}
				}
			}
		}
	}
	collect(program, 0, text.length)
	return { path, text, program, declared, imports, reExports }
}

const reader = (tree: SourceTree) => {
	const files = new Map<string, SourceFile>()
	const packages = new Map<string, ReadonlyArray<readonly [string, string]>>()

	const fileAt = (path: string): SourceFile | undefined => {
		const known = files.get(path)
		const text = tree.get(path)
		if (known !== undefined || text === undefined) {
			return known
		}
		const file = parse(path, text)
		files.set(path, file)
		return file
	}

	const moduleAt = (from: string, module: string): SourceFile | undefined => {
		if (module.startsWith(".")) {
			return fileAt(posix.join(posix.dirname(from), module))
		}
		const [scope, folder, ...rest] = module.split("/")
		if (scope !== "@checkfu" || folder === undefined) {
			return undefined
		}
		const root = `packages/${folder}`
		let exports = packages.get(root)
		if (exports === undefined) {
			const text = tree.get(`${root}/package.json`)
			exports =
				text === undefined
					? []
					: Object.entries(decodePackage(text).exports ?? {}).map(([key, target]) => [
							key,
							typeof target === "string" ? target : target.default,
						])
			packages.set(root, exports)
		}
		const wanted = [".", ...rest].join("/")
		for (const [key, target] of exports) {
			const [before = "", after] = key.split("*")
			if (key === wanted) {
				return fileAt(posix.join(root, target))
			}
			if (after !== undefined && wanted.startsWith(before) && wanted.endsWith(after)) {
				const part = wanted.slice(before.length, wanted.length - after.length)
				return fileAt(posix.join(root, target.replace("*", part)))
			}
		}
		return undefined
	}

	const declarationOf = (
		file: SourceFile,
		name: string,
		kind: Declared["kind"],
		at: number,
		seen = new Set<string>(),
	): Place | undefined => {
		if (seen.has(file.path)) {
			return undefined
		}
		seen.add(file.path)
		const around = (file.declared.get(name) ?? [])
			.filter(({ from, to }) => at === -1 || (from <= at && at <= to))
			.toSorted((a, b) => a.to - a.from - (b.to - b.from))
		const found = around.find((entry) => entry.kind === kind) ?? around[0]
		if (found !== undefined) {
			return { file, node: found.node, name }
		}
		const imported = file.imports.get(name)
		if (imported !== undefined) {
			const target = moduleAt(file.path, imported.module)
			if (target === undefined) {
				return undefined
			}
			return imported.name === "*"
				? { file: target, node: target.program, name }
				: declarationOf(target, imported.name, kind, -1, seen)
		}
		for (const module of file.reExports) {
			const target = moduleAt(file.path, module)
			const place = target === undefined ? undefined : declarationOf(target, name, kind, -1, seen)
			if (place !== undefined) {
				return place
			}
		}
		return undefined
	}
	return { fileAt, declarationOf }
}

const reading = (tree: SourceTree) => {
	const { fileAt, declarationOf } = reader(tree)

	/** What a function without a written return type answers, when it is a plain value. */
	const returned = (place: Place): Place | undefined => {
		const annotated = child(child(place.node["returnType"])?.["typeAnnotation"])
		const body = child(place.node["body"])
		const last = children(body?.["body"]).findLast((entry) => entry.type === "ReturnStatement")
		const value = resolve({
			...place,
			node: (body?.type === "BlockStatement" ? child(last?.["argument"]) : body) ?? place.node,
		})
		if (annotated !== undefined) {
			return { ...place, node: annotated }
		}
		return value.node.type === "ObjectExpression" ? { ...value, inferred: true } : undefined
	}

	const functionIn = (place: Place): Place | undefined => {
		const target = resolve(place)
		if (FUNCTIONS.has(target.node.type)) {
			return target
		}
		if (target.node.type !== "CallExpression") {
			return undefined
		}
		const inner = children(target.node["arguments"]).find((entry) => FUNCTIONS.has(entry.type))
		return inner === undefined ? undefined : { ...target, node: inner }
	}

	const memberOf = (place: Place, name: string): Place | undefined => {
		const object = resolve(place)
		if (object.node.type === "Program") {
			return declarationOf(object.file, name, "value", -1)
		}
		if (name === "Type" || name === "Encoded") {
			return object
		}
		if (name === "fields" && object.node.type === "CallExpression") {
			const fields = children(object.node["arguments"]).at(-1)
			return fields === undefined ? undefined : { ...object, node: fields }
		}
		return members(object)?.get(name)
	}

	const step = (place: Place): Place | undefined => {
		const { file, node } = place
		const to = (next: Syntax | undefined) =>
			next === undefined ? undefined : { ...place, node: next }
		switch (node.type) {
			case "ParenthesizedExpression":
			case "TSAsExpression":
			case "TSSatisfiesExpression":
				return to(child(node["expression"]))
			case "TSParenthesizedType":
			case "TSTypeAliasDeclaration":
			case "TSTypeAnnotation":
				return to(child(node["typeAnnotation"]))
			case "TSTypeOperator":
				return node["operator"] === "readonly" ? to(child(node["typeAnnotation"])) : undefined
			case "TSTypeQuery":
				return to(child(node["exprName"]))
			case "VariableDeclarator":
				return (
					to(child(child(child(node["id"])?.["typeAnnotation"])?.["typeAnnotation"])) ??
					to(child(node["init"]))
				)
			case "ClassDeclaration":
				return to(child(node["superClass"]))
			case "Identifier":
				return declarationOf(file, word(node["name"]) ?? "", "value", node.start)
			case "TSQualifiedName":
			case "MemberExpression": {
				const object = child(node["left"] ?? node["object"])
				const name = word(child(node["right"] ?? node["property"])?.["name"])
				return object === undefined || name === undefined || node["computed"] === true
					? undefined
					: memberOf({ ...place, node: object }, name)
			}
			case "TSIndexedAccessType": {
				const object = child(node["objectType"])
				const name = word(child(child(node["indexType"])?.["literal"])?.["value"])
				const index = child(child(node["indexType"])?.["literal"])?.["value"]
				const [called] = children(child(object?.["typeArguments"])?.["params"])
				if (
					typeof index === "number" &&
					called !== undefined &&
					child(object?.["typeName"])?.["name"] === "Parameters"
				) {
					const target = functionIn({ ...place, node: called })
					const parameter = children(target?.node["params"])[index]
					const type = child(parameter?.["typeAnnotation"])
					return target === undefined || type === undefined ? undefined : { ...target, node: type }
				}
				return object === undefined || name === undefined
					? undefined
					: memberOf({ ...place, node: object }, name)
			}
			case "TSTypeReference": {
				const name = child(node["typeName"])
				if (name?.type !== "Identifier") {
					return name === undefined ? undefined : step({ ...place, node: name })
				}
				const argument = children(child(node["typeArguments"])?.["params"])[0]
				if (name["name"] === "ReturnType" && argument !== undefined) {
					const target = functionIn({ ...place, node: argument })
					return target === undefined ? undefined : returned(target)
				}
				return declarationOf(file, word(name["name"]) ?? "", "type", node.start)
			}
			case "CallExpression": {
				const callee = child(node["callee"])
				if (callee?.type === "Identifier") {
					const target = functionIn({ ...place, node: callee })
					return target === undefined ? undefined : returned(target)
				}
				return calleeName(node) === "annotate" || calleeName(node) === "annotateKey"
					? to(child(callee?.["object"]))
					: undefined
			}
			default:
				return undefined
		}
	}

	/** Follows names, wrappers and lookups to the syntax that says what a value is. */
	const resolve = (place: Place): Place => {
		const seen = new Set<Syntax>()
		let at = place
		while (!seen.has(at.node)) {
			seen.add(at.node)
			const next = step(at)
			if (next === undefined) {
				return at
			}
			at = next
		}
		return at
	}

	/** An object's fields or methods, or undefined for what is not an object with written names. */
	const members = (place: Place): ReadonlyMap<string, Place> | undefined => {
		const { file, node } = place
		const found = new Map<string, Place>()
		const include = (part: Syntax | undefined): boolean => {
			const fields = part === undefined ? undefined : members(resolve({ file, node: part }))
			for (const [name, field] of fields ?? []) {
				found.set(name, field)
			}
			return fields !== undefined
		}
		switch (node.type) {
			case "TSInterfaceDeclaration":
				for (const parent of children(node["extends"])) {
					const expression = child(parent["expression"])
					const base = word(expression?.["name"])
					const target =
						base === undefined ? undefined : declarationOf(file, base, "type", node.start)
					for (const [name, field] of (target && members(resolve(target))) ?? []) {
						found.set(name, field)
					}
				}
				include(child(node["body"]))
				return found
			case "TSInterfaceBody":
			case "TSTypeLiteral":
				for (const entry of children(node["body"] ?? node["members"])) {
					const name = keyOf(entry)
					if (name !== undefined) {
						found.set(name, {
							file,
							node: child(entry["typeAnnotation"]) ?? entry,
							optional: entry["optional"] === true,
						})
					}
				}
				return found
			case "TSIntersectionType":
				return children(node["types"]).every(include) ? found : undefined
			case "TSMappedType": {
				const keys = child(node["constraint"])
				return keys?.type === "TSTypeOperator" && include(child(keys["typeAnnotation"]))
					? found
					: undefined
			}
			case "TSTypeReference": {
				const name = child(node["typeName"])?.["name"]
				const [of, keys] = children(child(node["typeArguments"])?.["params"])
				if (name === "Required" || name === "Partial" || name === "Readonly") {
					return include(of) ? found : undefined
				}
				if ((name !== "Omit" && name !== "Pick") || of === undefined || keys === undefined) {
					return undefined
				}
				const named = new Set(
					branches({ file, node: keys }).map((key) => child(key.node["literal"])?.["value"]),
				)
				return include(of)
					? new Map([...found].filter(([key]) => named.has(key) === (name === "Pick")))
					: undefined
			}
			case "ObjectExpression":
				for (const entry of children(node["properties"])) {
					const name = keyOf(entry)
					if (entry.type === "SpreadElement") {
						include(child(entry["argument"]))
					} else if (name !== undefined) {
						found.set(name, { file, node: child(entry["value"]) ?? entry })
					}
				}
				return found
			case "CallExpression": {
				const first = children(node["arguments"])[0]
				if (calleeName(node) === "Struct") {
					return include(first) ? found : undefined
				}
				if (calleeName(node) === "omit" || calleeName(node) === "pick") {
					const keys = children(children(node["arguments"])[1]?.["elements"])
					const named = new Set(keys.map((key) => word(key["value"])))
					return include(first)
						? new Map(
								[...found].filter(([key]) => named.has(key) === (calleeName(node) === "pick")),
							)
						: undefined
				}
				return calleeName(node) === "mapFields" &&
					include(child(child(node["callee"])?.["object"])) &&
					include(child(first?.["body"]))
					? found
					: undefined
			}
			default:
				return undefined
		}
	}

	/** The alternatives of a union; anything else is its own only alternative. */
	const branches = (place: Place): ReadonlyArray<Place> => {
		const at = resolve(place)
		const each = (nodes: ReadonlyArray<Syntax>) =>
			nodes.flatMap((node) => branches({ file: at.file, node }))
		if (at.node.type === "TSUnionType") {
			return each(children(at.node["types"]))
		}
		if (at.node.type === "CallExpression") {
			const first = children(at.node["arguments"])[0]
			const called = calleeName(at.node)
			if (first !== undefined && (called === "Union" || called === "Literals")) {
				const listed = resolve({ ...at, node: first })
				if (listed.node.type === "ArrayExpression") {
					return children(listed.node["elements"]).flatMap((node) =>
						branches({ file: listed.file, node }),
					)
				}
			}
			if (first !== undefined && (called === "NullOr" || called === "UndefinedOr")) {
				return [
					...each([first]),
					{ ...at, node: { ...at.node, type: called === "NullOr" ? "null" : "undefined" } },
				]
			}
		}
		return [at]
	}
	return { fileAt, resolve, members, branches, functionIn }
}
type Reading = ReturnType<typeof reading>

const literalOf = (node: Syntax): string | undefined => {
	switch (node.type) {
		case "Literal":
			return JSON.stringify(word(node["value"]) ?? String(node["value"]))
		case "TSLiteralType": {
			const literal = child(node["literal"])
			return literal === undefined ? undefined : literalOf(literal)
		}
		case "null":
		case "TSNullKeyword":
			return "null"
		case "undefined":
		case "TSUndefinedKeyword":
			return "undefined"
		case "CallExpression": {
			const first = children(node["arguments"])[0]
			return calleeName(node) === "Literal" && first !== undefined ? literalOf(first) : undefined
		}
		default:
			return undefined
	}
}

const short = (place: Place): string => {
	const text = place.file.text.slice(place.node.start, place.node.end).split(/\s+/u).join(" ")
	return text.length > 60 ? `${text.slice(0, 57)}...` : text
}

/** The fields of a union's branch that hold one of a few literal values, with those values. */
const tagsOf = (from: Reading, place: Place): ReadonlyMap<string, ReadonlySet<string>> =>
	new Map(
		[...(from.members(place) ?? [])].flatMap(([name, field]) => {
			const values = from.branches(field).map(({ node }) => literalOf(node))
			return values.length > 0 && values.every((value) => value !== undefined)
				? [[name, new Set(values)] as const]
				: []
		}),
	)

/** Tells a union's branches apart: a literal by its value, an object by its literal fields. */
const branchName = (from: Reading, place: Place): string =>
	literalOf(place.node) ??
	([...tagsOf(from, place)]
		.map(([name, values]) => `${name}=${[...values].join("|")}`)
		.toSorted()
		.join(" ") ||
		(place.name ?? short(place)))

/** The object literal with the most functions: what an object without a written shape answers. */
const widestObject = (from: Reading, place: Place): Place | undefined => {
	let widest: Place | undefined
	let most = 0
	visit(place.node, (node) => {
		if (node.type === "ObjectExpression") {
			const functions = children(node["properties"]).filter((entry) => {
				const value = child(entry["value"])
				return (
					value !== undefined && from.functionIn({ file: place.file, node: value }) !== undefined
				)
			}).length
			if (functions > most) {
				widest = { file: place.file, node }
				most = functions
			}
		}
	})
	return widest
}

/** Every Durable Object and Worker of a release that others call, with its methods. */
const callees = (tree: SourceTree, from: Reading) => {
	const found = new Map<string, ReadonlyMap<string, Place>>()
	for (const [path, text] of tree) {
		if (
			!text.includes("DurableObject<") &&
			!text.includes("Worker<") &&
			!text.includes(".declare(")
		) {
			continue
		}
		const file = from.fileAt(path)
		if (file === undefined) {
			continue
		}
		const add = (name: string, place: Place | undefined) => {
			const methods = place === undefined ? undefined : from.members(from.resolve(place))
			if (methods === undefined) {
				throw new Error(`The methods of ${name} in ${path} could not be read.`)
			}
			if (methods.size > 0) {
				found.set(name, methods)
			}
		}
		visit(file.program, (node) => {
			if (node.type === "ClassDeclaration") {
				const outer = child(node["superClass"])
				const made = child(outer?.["callee"])
				const kind = made === undefined ? undefined : calleeName(made)
				const name = word(child(node["id"])?.["name"])
				const types = children(child(made?.["typeArguments"])?.["params"])
				if (name === undefined || outer === undefined) {
					return
				}
				if (kind === "DurableObject" || (kind === "Worker" && types[1] !== undefined)) {
					const shape = types[1]
					if (shape === undefined) {
						add(name, widestObject(from, { file, node: outer }))
					} else if (word(child(shape["typeName"])?.["name"]) !== "Record") {
						const target = from.resolve({ file, node: shape })
						const inferred = from.members(target) === undefined
						const source = inferred ? inferredShape(from, target) : undefined
						if (source === undefined) {
							add(name, { file, node: shape })
						} else {
							found.set(name, source)
						}
					}
				}
			} else if (node.type === "CallExpression" && calleeName(node) === "declare") {
				const [name, value] = children(node["arguments"])
				const id =
					name === undefined ? undefined : word(from.resolve({ file, node: name }).node["value"])
				if (id === undefined || value === undefined) {
					return
				}
				let source = from.resolve({ file, node: value })
				for (;;) {
					const piped =
						calleeName(source.node) === "pipe" && child(child(source.node["callee"])?.["object"])
					const made = child(source.node["argument"]) ?? (piped || undefined)
					const next =
						made === undefined ? undefined : from.resolve({ file: source.file, node: made })
					// A pipe of more than a name builds the object itself.
					if (next === undefined || (piped && next.node === made)) {
						break
					}
					source = next
				}
				add(id, widestObject(from, source))
			}
		})
	}
	return found
}

/** `Effect.Success<Effect.Success<typeof make>>`: the methods of the object that `make` builds. */
const inferredShape = (from: Reading, place: Place): ReadonlyMap<string, Place> | undefined => {
	let node: Syntax | undefined = place.node
	while (node?.type === "TSTypeReference") {
		node = children(child(node["typeArguments"])?.["params"])[0]
	}
	if (node?.type !== "TSTypeQuery") {
		return undefined
	}
	const target = from.resolve({ ...place, node })
	const widest = widestObject(from, target)
	return widest === undefined ? undefined : from.members(widest)
}

const isOptional = (field: Place): boolean =>
	field.optional === true ||
	(field.node.type === "CallExpression" &&
		["optional", "optionalKey"].includes(calleeName(field.node) ?? ""))

interface CallChanges {
	/** One line for each method, argument or field that the two releases do not share. */
	readonly changes: ReadonlyArray<string>
	/** Answers whose type is inferred from code, so that nothing here compared them. */
	readonly unread: ReadonlyArray<string>
}

/** What differs between two releases in the calls their Durable Objects and Workers make to each other. */
export const callChanges = (before: SourceTree, after: SourceTree): CallChanges => {
	const [old, next] = [reading(before), reading(after)]
	const changes = new Set<string>()
	const unread = new Set<string>()
	const compared = new Map<Syntax, Set<Syntax>>()

	const compareFields = (
		where: string,
		had: ReadonlyMap<string, Place>,
		has: ReadonlyMap<string, Place>,
	) => {
		for (const [name, was] of had) {
			const is = has.get(name)
			if (is === undefined) {
				changes.add(`${where}.${name} is gone`)
				continue
			}
			if ((was.optional === true) !== (is.optional === true)) {
				changes.add(`${where}.${name} is ${is.optional === true ? "now" : "no longer"} optional`)
			}
			compare(`${where}.${name}`, was, is)
		}
		for (const [name, field] of has) {
			if (!had.has(name)) {
				changes.add(`${where}.${name} is new${isOptional(field) ? " and optional" : ""}`)
			}
		}
	}

	/** Whether a value of one branch can be of the other: the literal fields they share agree. */
	const sameKind = (a: Place, b: Place): boolean => {
		const tags = tagsOf(next, b)
		const shared = [...tagsOf(old, a)].flatMap(([name, values]) => {
			const others = tags.get(name)
			return others === undefined ? [] : [[...values].some((value) => others.has(value))]
		})
		return shared.length > 0 && shared.every(Boolean)
	}

	const compareBranches = (where: string, had: ReadonlyArray<Place>, has: ReadonlyArray<Place>) => {
		const names = new Map(has.map((place) => [place, branchName(next, place)]))
		const pairs: Array<readonly [Place, Place]> = []
		for (const was of had) {
			const name = branchName(old, was)
			const same = has.filter((is) => names.get(is) === name)
			const kin = same.length > 0 ? same : has.filter((is) => sameKind(was, is))
			pairs.push(...kin.map((is) => [was, is] as const))
		}
		for (const is of has) {
			if (!pairs.some(([, paired]) => paired === is)) {
				pairs.push(...had.flatMap((was) => (sameKind(was, is) ? [[was, is] as const] : [])))
			}
		}
		const gone = had.filter((was) => !pairs.some(([paired]) => paired === was))
		const added = has.filter((is) => !pairs.some(([, paired]) => paired === is))
		for (const [was, is] of pairs) {
			const kin = pairs.filter(([a, b]) => a === was || b === is)
			const [hadFields, hasFields] = [old.members(was), next.members(is)]
			if (kin.length === 1 || hadFields === undefined || hasFields === undefined) {
				compare(where, was, is)
				continue
			}
			// One branch became several, or several one: only together do they hold every tag's values.
			const [tags, others] = [tagsOf(old, was), tagsOf(next, is)]
			const untagged = (fields: ReadonlyMap<string, Place>) =>
				new Map([...fields].filter(([name]) => !tags.has(name) || !others.has(name)))
			compareFields(where, untagged(hadFields), untagged(hasFields))
			for (const [name, values] of tags) {
				const kept = kin.flatMap(([a, b]) =>
					a === was ? [...(tagsOf(next, b).get(name) ?? [])] : [],
				)
				for (const value of kept.length === 0 ? [] : values) {
					if (!kept.includes(value)) {
						changes.add(`${where}.${name} is no longer ${value}`)
					}
				}
			}
		}
		const [was, is] = [gone[0], added[0]]
		if (gone.length === 1 && added.length === 1 && was !== undefined && is !== undefined) {
			compare(where, was, is)
		} else if (pairs.length === 0) {
			const list = (from: Reading, places: ReadonlyArray<Place>) =>
				places.map((place) => branchName(from, place)).join(" | ")
			changes.add(`${where} was ${list(old, had)}, is ${list(next, has)}`)
		} else {
			for (const place of gone) {
				changes.add(`${where} is no longer ${branchName(old, place)}`)
			}
			for (const place of added) {
				changes.add(`${where} may now be ${names.get(place)}`)
			}
		}
	}

	const compareEach = (where: string, was: Place, is: Place, a: Field, b: Field) => {
		const [had, has] = [isList(a) ? a : [a], isList(b) ? b : [b]]
		if (had.length !== has.length) {
			changes.add(`${where} was ${short(was)}, is ${short(is)}`)
			return
		}
		for (const [index, value] of had.entries()) {
			const other = has[index]
			if (isSyntax(value) && isSyntax(other)) {
				compare(where, { ...was, node: value }, { ...is, node: other })
			} else if (
				isSyntax(value) !== isSyntax(other) ||
				(!isSyntax(value) && String(value) !== String(other))
			) {
				changes.add(`${where} was ${short(was)}, is ${short(is)}`)
			}
		}
	}

	const compare = (where: string, before: Place, after: Place): void => {
		for (const key of ["typeArguments", "arguments"] as const) {
			const [a, b] = [before.node[key], after.node[key]]
			const named =
				(before.node.type === "TSTypeReference" &&
					word(child(before.node["typeName"])?.["name"]) !== "ReturnType") ||
				child(before.node["callee"])?.type === "Identifier"
			if (
				named &&
				before.node.type === after.node.type &&
				(child(a) === undefined) === (child(b) === undefined)
			) {
				compareEach(where, before, after, a, b)
			}
		}
		const [was, is] = [old.resolve(before), next.resolve(after)]
		const seen = compared.get(was.node) ?? new Set()
		if (seen.has(is.node)) {
			return
		}
		compared.set(was.node, seen.add(is.node))
		const at =
			was.name !== undefined && was.name === is.name && was.name !== before.name ? was.name : where

		if (
			was.inferred === true ||
			is.inferred === true ||
			[was, is].some(({ node }) => child(node["typeName"])?.["name"] === "ReturnType")
		) {
			unread.add(where)
			return
		}
		const [had, has] = [old.branches(was), next.branches(is)]
		if (had.length > 1 || has.length > 1) {
			compareBranches(at, had, has)
			return
		}
		const [hadFields, hasFields] = [old.members(was), next.members(is)]
		if (hadFields !== undefined && hasFields !== undefined) {
			compareFields(at, hadFields, hasFields)
			return
		}
		if (FUNCTIONS.has(was.node.type) && FUNCTIONS.has(is.node.type)) {
			compareSignature(where, was, is, false)
			return
		}
		const literal = literalOf(was.node)
		if (literal !== undefined && literal === literalOf(is.node)) {
			return
		}
		if (was.node.type === "ArrayExpression" && is.node.type === "ArrayExpression") {
			const [items, others] = [children(was.node["elements"]), children(is.node["elements"])]
			const each = [...items, ...others]
			if (each.length > 0 && each.every((item) => literalOf(item) !== undefined)) {
				compareBranches(
					at,
					items.map((node) => ({ file: was.file, node })),
					others.map((node) => ({ file: is.file, node })),
				)
				return
			}
			for (const index of Array.from({ length: Math.max(items.length, others.length) }).keys()) {
				const [a, b] = [items[index], others[index]]
				if (a === undefined || b === undefined) {
					const optional = b !== undefined && isOptional({ ...is, node: b })
					changes.add(
						`${at}[${index}] is ${a === undefined ? "new" : "gone"}${optional ? " and optional" : ""}`,
					)
				} else {
					compare(`${at}[${index}]`, { ...was, node: a }, { ...is, node: b })
				}
			}
			return
		}
		if (was.node.type !== is.node.type || calleeName(was.node) !== calleeName(is.node)) {
			changes.add(`${at} was ${short(was)}, is ${short(is)}`)
			return
		}
		for (const key of new Set([...Object.keys(was.node), ...Object.keys(is.node)])) {
			if (!POSITIONS.has(key)) {
				compareEach(at, was, is, was.node[key], is.node[key])
			}
		}
	}

	const parametersOf = (from: Reading, place: Place): ReadonlyArray<Place> => {
		const nodes = children(place.node["params"])
		const rest = nodes.length === 1 && nodes[0]?.type === "RestElement" ? nodes[0] : undefined
		const type = child(child(rest?.["typeAnnotation"])?.["typeAnnotation"])
		const target = children(child(type?.["typeArguments"])?.["params"])[0]
		if (word(child(type?.["typeName"])?.["name"]) === "Parameters" && target !== undefined) {
			const called = from.functionIn({ ...place, node: target })
			if (called !== undefined) {
				return parametersOf(from, called)
			}
		}
		return nodes.map((node) => ({
			...place,
			node: node.type === "AssignmentPattern" ? (child(node["left"]) ?? node) : node,
			optional: node.type === "AssignmentPattern" || node["optional"] === true,
		}))
	}

	const compareSignature = (where: string, was: Place, is: Place, method: boolean) => {
		const [had, has] = [parametersOf(old, was), parametersOf(next, is)]
		const nameOf = (place: Place | undefined) => word(place?.node["name"]) ?? "value"
		for (const index of Array.from({ length: Math.max(had.length, has.length) }).keys()) {
			const [a, b] = [had[index], has[index]]
			const at = `${where} argument ${index + 1}`
			if (a === undefined || b === undefined) {
				changes.add(
					`${at} (${nameOf(a ?? b)}) is ${a === undefined ? "new" : "gone"}${b?.optional === true ? " and optional" : ""}`,
				)
				continue
			}
			if (nameOf(a) !== nameOf(b)) {
				changes.add(`${at} was ${nameOf(a)}, is ${nameOf(b)}`)
			}
			if (a.optional !== b.optional) {
				changes.add(`${at} (${nameOf(b)}) is ${b.optional === true ? "now" : "no longer"} optional`)
			}
			const [aType, bType] = [child(a.node["typeAnnotation"]), child(b.node["typeAnnotation"])]
			if (aType !== undefined && bType !== undefined) {
				compare(at, { ...a, node: aType }, { ...b, node: bType })
			}
		}
		const [answer, answers] = [child(was.node["returnType"]), child(is.node["returnType"])]
		if (answer !== undefined && answers !== undefined) {
			compare(`${where} answer`, { ...was, node: answer }, { ...is, node: answers })
		} else if (method) {
			unread.add(`${where} answer`)
		}
	}

	const [had, has] = [callees(before, old), callees(after, next)]
	for (const [name, methods] of had) {
		const now = has.get(name)
		if (now === undefined) {
			changes.add(`${name} is gone`)
			continue
		}
		for (const [method, was] of methods) {
			const is = now.get(method)
			const at = `${name}.${method}`
			if (is === undefined) {
				changes.add(`${at} is gone`)
				continue
			}
			const [a, b] = [old.functionIn(was), next.functionIn(is)]
			if (a !== undefined && b !== undefined) {
				compareSignature(at, a, b, true)
			} else if (
				a === undefined &&
				b === undefined &&
				old.members(old.resolve(was)) !== undefined
			) {
				compare(at, was, is)
			} else {
				unread.add(at)
			}
		}
		for (const method of now.keys()) {
			if (!methods.has(method)) {
				changes.add(`${name}.${method} is new`)
			}
		}
	}
	for (const name of has.keys()) {
		if (!had.has(name)) {
			changes.add(`${name} is new`)
		}
	}
	return { changes: [...changes].toSorted(), unread: [...unread].toSorted() }
}
