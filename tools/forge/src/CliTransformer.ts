import type { Field, Forge, Group, Json, Method, Type } from "@cloudflare/forge"
import { file, module } from "@cloudflare/forge/ts"
import {
	cleanGeneratedHeader,
	buildSurfaceCatalog,
	collectFieldsFromType,
	entryOf,
	extractArrayMaxItems,
	extractStringLiterals,
	isBooleanScalar,
	isIntegerScalar,
	isNumberScalar,
	isJsonArray,
	isJsonRecord,
	isAnyJson,
	isObjectOrComplexUnion,
	requiredFieldNames,
} from "./SurfaceCatalog.ts"
import type { GeneratedFile } from "./SurfaceCatalog.ts"
import { bodyFieldHelp, objectListExample, shapesHelp } from "./JsonShapes.ts"
import type { Bounds } from "./JsonShapes.ts"

export type { GeneratedFile }

interface IntQuerySpec {
	readonly min?: number
	readonly max?: number
	readonly metavar?: string
}

interface RepeatArraySpec {
	readonly field: string
	readonly flag: string
	readonly max?: number
	readonly description?: string
}

interface ExampleSpec {
	readonly command: string
	readonly description?: string
}

interface CliExtension {
	readonly alias?: string
	readonly groupDescription?: string
	readonly fileFields?: ReadonlyArray<string>
	readonly textOrObjectFields?: ReadonlyArray<string>
	readonly repeatArrayFields: ReadonlyArray<RepeatArraySpec>
	readonly intQueryParams?: Readonly<Record<string, IntQuerySpec>>
	readonly versionFlag?: "at-version" | "current-version"
	readonly examples?: ReadonlyArray<ExampleSpec>
	readonly maxInputBytes?: number
}

interface FlagSpec {
	readonly propName: string
	readonly flagName: string
	readonly wireName: string
	readonly location: "path" | "query" | "header" | "body"
	readonly kind:
		| "string"
		| "int"
		| "boolean"
		| "literals"
		| "file-text"
		| "text-or-object"
		| "structured"
		| "repeat-structured"
		| "repeat-query"
	readonly required: boolean
	readonly description: string
	readonly metavar?: string
	readonly literals?: ReadonlyArray<string>
	readonly min?: number
	readonly max?: number
	readonly listExample?: string
}

const repeatSpec = (repeatRaw: Json): ReadonlyArray<RepeatArraySpec> =>
	isJsonRecord(repeatRaw) &&
	typeof repeatRaw["field"] === "string" &&
	typeof repeatRaw["flag"] === "string"
		? [
				{
					field: repeatRaw["field"],
					flag: repeatRaw["flag"],
					...(typeof repeatRaw["max"] === "number" ? { max: repeatRaw["max"] } : {}),
					...(typeof repeatRaw["description"] === "string"
						? { description: repeatRaw["description"] }
						: {}),
				},
			]
		: []

const readCliExtension = (method: Method): CliExtension => {
	const raw = method.extension("x-checkfu-cli")
	if (!isJsonRecord(raw)) {
		return { repeatArrayFields: [] }
	}
	const stringList = (key: string): ReadonlyArray<string> | undefined => {
		const val = raw[key]
		if (!Array.isArray(val)) {
			return undefined
		}
		return val.filter((item): item is string => typeof item === "string")
	}
	// One repeatable field, or a list of them.
	const repeatRaw = raw["repeatArrayField"]
	const repeatArrayFields =
		repeatRaw === undefined
			? []
			: isJsonArray(repeatRaw)
				? repeatRaw.flatMap(repeatSpec)
				: repeatSpec(repeatRaw)

	const intQueryRaw = raw["intQueryParams"]
	let intQueryParams: Record<string, IntQuerySpec> | undefined
	if (isJsonRecord(intQueryRaw)) {
		intQueryParams = {}
		for (const [key, entry] of Object.entries(intQueryRaw)) {
			if (!isJsonRecord(entry)) {
				continue
			}
			intQueryParams[key] = {
				...(typeof entry["min"] === "number" ? { min: entry["min"] } : {}),
				...(typeof entry["max"] === "number" ? { max: entry["max"] } : {}),
				...(typeof entry["metavar"] === "string" ? { metavar: entry["metavar"] } : {}),
			}
		}
	}

	const examplesRaw = raw["examples"]
	let examples: Array<ExampleSpec> | undefined
	if (isJsonArray(examplesRaw)) {
		examples = []
		for (const item of examplesRaw) {
			if (!isJsonRecord(item) || typeof item["command"] !== "string") {
				continue
			}
			examples.push({
				command: item["command"],
				...(typeof item["description"] === "string" ? { description: item["description"] } : {}),
			})
		}
	}

	const fileFields = stringList("fileFields")
	const textOrObjectFields = stringList("textOrObjectFields")
	const versionFlag = raw["versionFlag"]

	return {
		...(typeof raw["alias"] === "string" ? { alias: raw["alias"] } : {}),
		...(typeof raw["groupDescription"] === "string"
			? { groupDescription: raw["groupDescription"] }
			: {}),
		...(fileFields !== undefined ? { fileFields } : {}),
		...(textOrObjectFields !== undefined ? { textOrObjectFields } : {}),
		repeatArrayFields,
		...(intQueryParams !== undefined ? { intQueryParams } : {}),
		...(versionFlag === "at-version" || versionFlag === "current-version" ? { versionFlag } : {}),
		...(examples !== undefined ? { examples } : {}),
		...(typeof raw["maxInputBytes"] === "number" && Number.isSafeInteger(raw["maxInputBytes"])
			? { maxInputBytes: raw["maxInputBytes"] }
			: {}),
	}
}

const carriesSecret = (type: Type, seen: ReadonlySet<string> = new Set()): boolean => {
	switch (type.kind) {
		case "array":
			return carriesSecret(type.elem, seen)
		case "object":
			return (
				type.fields.some((field) => field.sensitive || carriesSecret(field.type, seen)) ||
				(type.extra !== undefined && carriesSecret(type.extra, seen))
			)
		case "union":
		case "intersection":
			return type.members.some((member) => carriesSecret(member, seen))
		case "model":
			return (
				!seen.has(type.model.schemaName) &&
				carriesSecret(type.model.type, new Set([...seen, type.model.schemaName]))
			)
		default:
			return false
	}
}

const RESERVED_GLOBAL_FLAG_NAMES = new Set([
	"help",
	"no-help",
	"h",
	"version",
	"no-version",
	"v",
	"wizard",
	"no-wizard",
	"completions",
	"log-level",
	"base-url",
	"format",
	"transform",
	"raw-output",
	"no-raw-output",
	"r",
])

/** A path ID's help when the contract gives none: "automation run id" reads "Automation run ID". */
const pathFlagHelp = (words: string): string =>
	`${words.charAt(0).toUpperCase()}${words.slice(1)}`.replace(/ id$/u, " ID")

const resolveCliFlagName = (
	field: Field,
	location: FlagSpec["location"],
	versionFlag: CliExtension["versionFlag"],
): string => {
	const raw = field.name.kebab()
	if (raw === "version") {
		return versionFlag ?? (location === "body" ? "current-version" : "at-version")
	}
	if (RESERVED_GLOBAL_FLAG_NAMES.has(raw)) {
		return `param-${raw}`
	}
	return raw
}

const defaultMetavar = (flag: FlagSpec): string | undefined => {
	if (flag.metavar !== undefined) {
		return flag.metavar
	}
	if (flag.location === "path" || flag.flagName.endsWith("-id")) {
		return "ID"
	}
	if (flag.kind === "int") {
		return "INT"
	}
	if (flag.kind === "file-text") {
		return "TEXT|@FILE"
	}
	if (flag.kind === "text-or-object") {
		return "VALUE|JSON|@FILE"
	}
	if (flag.kind === "structured" || flag.kind === "repeat-structured") {
		return "JSON|YAML|@FILE"
	}
	if (flag.location === "header") {
		return "KEY"
	}
	return undefined
}

const JSON_KINDS: ReadonlySet<FlagSpec["kind"]> = new Set([
	"structured",
	"repeat-structured",
	"text-or-object",
])

/** A repeatable flag takes one entry of its list at a time. */
const withShapes = (
	help: string,
	kind: FlagSpec["kind"],
	{ type, wireName }: Pick<Field, "type" | "wireName">,
	bounds: Bounds,
): string => {
	const shapes = JSON_KINDS.has(kind)
		? shapesHelp(kind === "repeat-structured" ? entryOf(type) : type, wireName, bounds)
		: undefined
	return shapes === undefined ? help : `${help.replace(/\.$/u, "")}. ${shapes}`
}

const formatCliFlagDescription = (base: string, kind: FlagSpec["kind"]): string => {
	switch (kind) {
		case "file-text":
			return `${base} (supports @file)`
		case "text-or-object":
			return `${base} (accepts value, JSON/YAML object, or @file)`
		case "structured":
			return `${base} (JSON, YAML, or @file)`
		default:
			return base
	}
}

const formatCliCommandDescription = (
	base: string,
	hasBody: boolean,
	stdinOnly: ReadonlyArray<string>,
): string => {
	if (!hasBody) {
		return base
	}
	const secret =
		stdinOnly.length === 0
			? ""
			: `; ${stdinOnly.join(", ")} ${stdinOnly.length === 1 ? "is" : "are"} read only from stdin because ${stdinOnly.length === 1 ? "it carries" : "they carry"} a secret`
	if (base.endsWith(")")) {
		return `${base.slice(0, -1)}; accepts flags and/or JSON/YAML on stdin${secret})`
	}
	return `${base} (accepts flags and/or JSON/YAML on stdin${secret})`
}

const collectMethodFlags = (
	method: Method,
	cliExt: CliExtension,
	bounds: Bounds,
	stdinOnly: Array<Field> = [],
	undescribed: Array<string> = [],
): ReadonlyArray<FlagSpec> => {
	const flags: Array<FlagSpec> = []
	const seenFlagNames = new Set<string>()
	const seenFieldNames = new Set<string>()
	const fileFields = new Set(cliExt.fileFields ?? [])
	const textOrObjectFields = new Set(cliExt.textOrObjectFields ?? [])
	const intQueryParams = cliExt.intQueryParams ?? {}

	const allRequestFields = new Map<string, Field>()
	collectFieldsFromType(
		method.request,
		allRequestFields,
		(field) => `${method.location(field)?.in ?? "body"}:${field.wireName}`,
	)

	const pathFields: Array<Field> = []
	const queryFields: Array<Field> = []
	const bodyFields: Array<Field> = []

	for (const field of allRequestFields.values()) {
		const loc = method.location(field)
		if (loc?.in === "path") {
			pathFields.push(field)
		} else if (loc?.in === "query") {
			queryFields.push(field)
		} else {
			bodyFields.push(field)
		}
	}

	const bodyLiterals = new Map<string, Set<string> | null>()
	if (method.body?.json !== undefined) {
		const extraBodyFields = new Map<string, Field>()
		collectFieldsFromType(method.body.json.type, extraBodyFields, (field) => {
			const values = extractStringLiterals(field.type)
			if (values === undefined) {
				bodyLiterals.set(field.wireName, null)
			} else if (bodyLiterals.get(field.wireName) !== null) {
				const all = bodyLiterals.get(field.wireName) ?? new Set<string>()
				for (const value of values) {
					all.add(value)
				}
				bodyLiterals.set(field.wireName, all)
			}
			return field.wireName
		})
		for (const [wireName, field] of extraBodyFields) {
			if (!allRequestFields.has(`body:${wireName}`)) {
				bodyFields.push(field)
			}
		}
	}

	// A body field can come from stdin instead of its flag, so only the help says that it is required.
	const requiredBodyFields = requiredFieldNames(method.body?.json?.type)
	const pushFlag = (spec: FlagSpec) => {
		const names = spec.kind === "boolean" ? [spec.flagName, `no-${spec.flagName}`] : [spec.flagName]
		for (const name of names) {
			if (RESERVED_GLOBAL_FLAG_NAMES.has(name)) {
				throw new Error(`Reserved CLI flag --${name} for ${method.httpMethod} ${method.path}`)
			}
			if (seenFlagNames.has(name)) {
				throw new Error(`Duplicate CLI flag --${name} for ${method.httpMethod} ${method.path}`)
			}
			seenFlagNames.add(name)
		}
		if (seenFieldNames.has(spec.propName)) {
			throw new Error(
				`Duplicate CLI field ${spec.propName} for ${method.httpMethod} ${method.path}`,
			)
		}
		seenFieldNames.add(spec.propName)
		const mustHave =
			spec.required || (spec.location === "body" && requiredBodyFields.has(spec.wireName))
		flags.push(mustHave ? { ...spec, description: `Required. ${spec.description}` } : spec)
	}

	for (const field of pathFields) {
		pushFlag({
			propName: field.name.camel(),
			flagName: resolveCliFlagName(field, "path", cliExt.versionFlag),
			wireName: field.wireName,
			location: "path",
			kind: "string",
			required: true,
			description: field.description || pathFlagHelp(field.name.toString()),
			metavar: "ID",
		})
	}

	for (const field of queryFields) {
		if (!field.description) {
			throw new Error(
				`Query parameter ${field.wireName} of ${method.httpMethod} ${method.path} has no description; its CLI flag's help comes from it.`,
			)
		}
		const intSpec = intQueryParams[field.wireName]
		const literals = extractStringLiterals(field.type)
		const flagName = resolveCliFlagName(field, "query", cliExt.versionFlag)
		const repeat = cliExt.repeatArrayFields.find((spec) => spec.field === field.wireName)
		if (repeat !== undefined) {
			const max = repeat.max ?? extractArrayMaxItems(field.type)
			pushFlag({
				propName: field.name.camel(),
				flagName: repeat.flag,
				wireName: field.wireName,
				location: "query",
				kind: "repeat-query",
				required: field.required,
				description: repeat.description ?? field.description ?? `Repeatable ${repeat.flag}`,
				min: field.required ? 1 : 0,
				...(max === undefined ? {} : { max }),
			})
		} else if (intSpec !== undefined || isIntegerScalar(field.type)) {
			pushFlag({
				propName: field.name.camel(),
				flagName,
				wireName: field.wireName,
				location: "query",
				kind: "int",
				required: field.required,
				description: field.description,
				...(intSpec?.metavar !== undefined ? { metavar: intSpec.metavar } : {}),
				...(intSpec?.min !== undefined ? { min: intSpec.min } : {}),
				...(intSpec?.max !== undefined ? { max: intSpec.max } : {}),
			})
		} else if (
			literals !== undefined &&
			!literals.every((value) => value === "true" || value === "false")
		) {
			pushFlag({
				propName: field.name.camel(),
				flagName,
				wireName: field.wireName,
				location: "query",
				kind: "literals",
				required: field.required,
				description: field.description,
				literals,
			})
		} else if (literals !== undefined || isBooleanScalar(field.type)) {
			pushFlag({
				propName: field.name.camel(),
				flagName,
				wireName: field.wireName,
				location: "query",
				kind: "boolean",
				required: field.required,
				description: field.description,
			})
		} else {
			pushFlag({
				propName: field.name.camel(),
				flagName,
				wireName: field.wireName,
				location: "query",
				kind: "string",
				required: field.required,
				description: field.description,
			})
		}
	}

	for (const field of bodyFields) {
		if (field.sensitive || carriesSecret(field.type)) {
			stdinOnly.push(field)
			continue
		}
		const repeat = cliExt.repeatArrayFields.find((spec) => spec.field === field.wireName)
		if (repeat !== undefined) {
			const repeatMax = repeat.max ?? extractArrayMaxItems(field.type)
			pushFlag({
				propName: field.name.camel(),
				flagName: repeat.flag,
				wireName: field.wireName,
				location: "body",
				kind: "repeat-structured",
				required: field.required,
				description: withShapes(
					repeat.description ?? field.description ?? `Repeatable ${repeat.flag}`,
					"repeat-structured",
					field,
					bounds,
				),
				min: 0,
				...(repeatMax !== undefined ? { max: repeatMax } : {}),
			})
			continue
		}

		if (!field.description) {
			undescribed.push(`${method.httpMethod} ${method.path} ${field.wireName}`)
		}
		const choices = bodyLiterals.get(field.wireName)
		const literals =
			choices === undefined
				? extractStringLiterals(field.type)
				: choices === null
					? undefined
					: Array.from(choices)
		const structured =
			isObjectOrComplexUnion(field.type) || isAnyJson(field.type) || isNumberScalar(field.type)
		const integer = isIntegerScalar(field.type)
		const nullableInteger = integer && field.type.kind === "union"
		const kind = fileFields.has(field.wireName)
			? "file-text"
			: textOrObjectFields.has(field.wireName)
				? "text-or-object"
				: integer && !nullableInteger
					? "int"
					: isBooleanScalar(field.type)
						? "boolean"
						: literals !== undefined
							? "literals"
							: structured
								? "structured"
								: "string"
		const listExample = kind === "structured" ? objectListExample(field.type, bounds) : undefined
		pushFlag({
			propName: field.name.camel(),
			flagName: resolveCliFlagName(field, "body", cliExt.versionFlag),
			wireName: field.wireName,
			location: "body",
			kind,
			...(nullableInteger ? { metavar: "INT|null" } : {}),
			required: false,
			description: withShapes(
				formatCliFlagDescription(field.description ?? "", kind),
				kind,
				field,
				bounds,
			),
			...(kind === "literals" && literals !== undefined ? { literals } : {}),
			...(listExample === undefined ? {} : { listExample }),
		})
	}

	if (method.headers !== undefined) {
		for (const header of method.headers.fields) {
			pushFlag({
				propName: header.name.camel(),
				flagName: resolveCliFlagName(header, "header", cliExt.versionFlag),
				wireName: header.wireName.toLowerCase(),
				location: "header",
				kind: "string",
				required: false,
				description: header.description || `Header ${header.wireName}`,
				metavar: "KEY",
			})
		}
	}

	return flags
}

const groupExtrasTypeParam = (group: Group): string =>
	`${group.path.map((part) => part.pascal()).join("")}Extras`

const methodVarName = (group: Group, method: Method): string =>
	`${group.path.map((part, idx) => (idx === 0 ? part.camel() : part.pascal())).join("")}${method.name.pascal()}Command`

export const generateCliFiles = (
	forge: Forge,
	bounds: Bounds = { minimums: new Map(), fixedLists: new Set() },
): ReadonlyArray<GeneratedFile> => {
	const commandMod = module("effect/cli/Command")
	const flagMod = module("effect/cli/Flag")
	const runtimeMod = module("../GeneratedRuntime.ts")

	const CommandMake = commandMod.ident("make").as("CommandMake")
	const CommandWithAlias = commandMod.ident("withAlias").as("CommandWithAlias")
	const CommandWithDescription = commandMod.ident("withDescription").as("CommandWithDescription")
	const CommandWithExamples = commandMod.ident("withExamples").as("CommandWithExamples")
	const CommandWithSubcommands = commandMod.ident("withSubcommands").as("CommandWithSubcommands")
	const CommandType = commandMod.ident("Command").ty()
	const FlagString = flagMod.ident("String").as("FlagString")
	const FlagInt = flagMod.ident("Int").as("FlagInt")
	const FlagBoolean = flagMod.ident("Boolean").as("FlagBoolean")
	const FlagLiterals = flagMod.ident("Literals").as("FlagLiterals")
	const FlagOptional = flagMod.ident("optional").as("FlagOptional")
	const FlagAtLeast = flagMod.ident("atLeast").as("FlagAtLeast")
	const FlagBetween = flagMod.ident("between").as("FlagBetween")
	const FlagWithDescription = flagMod.ident("withDescription").as("FlagWithDescription")
	const FlagWithMetavar = flagMod.ident("withMetavar").as("FlagWithMetavar")
	const invokeGeneratedOperation = runtimeMod.ident("invokeGeneratedOperation")
	const invokeGeneratedStream = runtimeMod.ident("invokeGeneratedStream")
	const GeneratedOperationDescriptor = runtimeMod.ident("GeneratedOperationDescriptor").ty()

	const undescribed: Array<string> = []
	const ungrouped: Array<string> = []
	const operations = buildSurfaceCatalog(forge).operations.filter((op) => op.cliGroup !== "")
	const groups = Map.groupBy(operations, (op) => op.group)

	const groupEntries: Array<{
		readonly cliName: string
		readonly description: string
		readonly extrasTypeParam: string
		readonly methodVars: ReadonlyArray<string>
	}> = []

	const out = file("Commands.ts")
	const stdinOnlyFields: Record<string, ReadonlyArray<string>> = {}
	for (const [group, methods] of groups) {
		const cliName = methods[0]?.cliGroup ?? ""
		const methodVars: Array<string> = []
		let groupDescription = group.description

		for (const operation of methods) {
			const { method, cliMethod, cliCommand, apiGroup, apiEndpoint, hasBody, sse } = operation
			const cliExt = readCliExtension(method)
			if (!groupDescription && cliExt.groupDescription) {
				groupDescription = cliExt.groupDescription
			}
			const stdinOnly: Array<Field> = []
			const flags = collectMethodFlags(method, cliExt, bounds, stdinOnly, undescribed)
			if (stdinOnly.length > 0) {
				stdinOnlyFields[cliCommand] = stdinOnly.map(({ wireName }) => wireName)
			}
			const varName = methodVarName(group, method)
			const streaming = sse !== undefined
			const descriptorVar = `${varName}Spec`
			methodVars.push(varName)

			const flagSpecsJson = flags.map((fl) => ({
				propName: fl.propName,
				flagName: fl.flagName,
				wireName: fl.wireName,
				location: fl.location,
				kind: fl.kind,
				required: fl.required,
				...(fl.min !== undefined ? { min: fl.min } : {}),
				...(fl.max !== undefined ? { max: fl.max } : {}),
				...(fl.listExample !== undefined ? { listExample: fl.listExample } : {}),
			}))

			out("const ", descriptorVar, ": ", GeneratedOperationDescriptor, " = {")
			out.indent(() => {
				out("cliLabel: ", JSON.stringify(cliCommand), ",")
				out("apiGroup: ", JSON.stringify(apiGroup), ",")
				out("apiEndpoint: ", JSON.stringify(apiEndpoint), ",")
				out("hasBody: ", hasBody, ",")
				if (cliExt.maxInputBytes !== undefined) {
					out(
						"maxInputBytes: ",
						cliExt.maxInputBytes.toLocaleString("en-US").replaceAll(",", "_"),
						",",
					)
				}
				out("flags: ", JSON.stringify(flagSpecsJson), ",")
			})
			out("}")
			out()

			out("const ", varName, " = ", CommandMake, "(")
			out.indent(() => {
				out(JSON.stringify(cliMethod), ",")
				out("{")
				out.indent(() => {
					for (const fl of flags) {
						const metavar = defaultMetavar(fl)
						const hasPipes =
							metavar !== undefined ||
							fl.description.length > 0 ||
							fl.kind === "repeat-structured" ||
							fl.kind === "repeat-query" ||
							!fl.required

						const baseIdent =
							fl.kind === "int"
								? FlagInt
								: fl.kind === "boolean"
									? FlagBoolean
									: fl.kind === "literals"
										? FlagLiterals
										: FlagString

						if (!hasPipes) {
							if (fl.kind === "literals") {
								out(
									fl.propName,
									": ",
									baseIdent,
									"(",
									JSON.stringify(fl.flagName),
									", ",
									JSON.stringify(fl.literals ?? []),
									"),",
								)
							} else {
								out(fl.propName, ": ", baseIdent, "(", JSON.stringify(fl.flagName), "),")
							}
						} else {
							if (fl.kind === "literals") {
								out(
									fl.propName,
									": ",
									baseIdent,
									"(",
									JSON.stringify(fl.flagName),
									", ",
									JSON.stringify(fl.literals ?? []),
									").pipe(",
								)
							} else {
								out(fl.propName, ": ", baseIdent, "(", JSON.stringify(fl.flagName), ").pipe(")
							}
							out.indent(() => {
								if (metavar !== undefined) {
									out(FlagWithMetavar, "(", JSON.stringify(metavar), "),")
								}
								if (fl.description.length > 0) {
									out(FlagWithDescription, "(", JSON.stringify(fl.description), "),")
								}
								if (fl.kind === "repeat-structured" || fl.kind === "repeat-query") {
									if (fl.max !== undefined) {
										out(FlagBetween, "(", fl.min ?? 0, ", ", fl.max, "),")
									} else {
										out(FlagAtLeast, "(", fl.min ?? 0, "),")
									}
								} else if (!fl.required) {
									out(FlagOptional, ",")
								}
							})
							out("),")
						}
					}
				})
				out("},")
				if (streaming) {
					out("(flags) => ", invokeGeneratedStream, "(", descriptorVar, ", flags),")
				} else {
					out("(flags) => ", invokeGeneratedOperation, "(", descriptorVar, ", flags),")
				}
			})
			const description = formatCliCommandDescription(
				operation.description || operation.summary || cliCommand,
				hasBody,
				stdinOnly.map(({ wireName }) => wireName),
			)
			const pathFlags = flags.flatMap(({ location, flagName }) =>
				location === "path" ? [` --${flagName} ID`] : [],
			)
			const examples = [
				...(cliExt.examples ?? []),
				...stdinOnly.map((field) => ({
					command: `checkfu ${cliCommand}${pathFlags.join("")} < body.yaml`,
					description: `body.yaml holds ${bodyFieldHelp(field.wireName, field.type, bounds)}`,
				})),
			]
			out(").pipe(")
			out.indent(() => {
				out(CommandWithDescription, "(", JSON.stringify(description), "),")
				if (cliExt.alias !== undefined) {
					out(CommandWithAlias, "(", JSON.stringify(cliExt.alias), "),")
				}
				if (examples.length > 0) {
					out(CommandWithExamples, "(", JSON.stringify(examples), "),")
				}
			})
			out(")")
			out()
		}

		if (!groupDescription) {
			ungrouped.push(cliName)
		}
		groupEntries.push({
			cliName,
			description: groupDescription,
			extrasTypeParam: groupExtrasTypeParam(group),
			methodVars,
		})
	}

	out("/** The fields each command reads only from stdin, because they carry a secret. */")
	out(
		"export const stdinOnlyFields = ",
		JSON.stringify(stdinOnlyFields),
		" satisfies Readonly<Record<string, ReadonlyArray<string>>>",
	)
	out()

	out("export const buildGeneratedResourceCommands = <")
	out.indent(() => {
		for (const entry of groupEntries) {
			out(
				"const ",
				entry.extrasTypeParam,
				" extends ReadonlyArray<",
				CommandType,
				".Any> = readonly [],",
			)
		}
	})
	out(">(extras?: {")
	out.indent(() => {
		for (const entry of groupEntries) {
			out("readonly ", JSON.stringify(entry.cliName), "?: ", entry.extrasTypeParam)
		}
	})
	out("}) => [")
	out.indent(() => {
		for (const entry of groupEntries) {
			out(CommandMake, "(", JSON.stringify(entry.cliName), ").pipe(")
			out.indent(() => {
				out(CommandWithDescription, "(", JSON.stringify(entry.description), "),")
				out(CommandWithSubcommands, "([")
				out.indent(() => {
					for (const methodVar of entry.methodVars) {
						out(methodVar, ",")
					}
					out("...(extras?.[", JSON.stringify(entry.cliName), "] ?? ([] as const)),")
				})
				out("]),")
			})
			out("),")
		}
	})
	out("] as const")

	if (ungrouped.length > 0) {
		throw new Error(
			`Each CLI command group needs a groupDescription under x-checkfu-cli on one of its endpoints in packages/sdk/src/Api.ts, saying what its commands do. Missing:\n${ungrouped.join("\n")}`,
		)
	}
	if (undescribed.length > 0) {
		throw new Error(
			`Each request body field a CLI flag sends needs a description in packages/sdk/src. Missing:\n${undescribed.join("\n")}`,
		)
	}
	return [{ path: "Commands.ts", content: cleanGeneratedHeader(out.content) }]
}
