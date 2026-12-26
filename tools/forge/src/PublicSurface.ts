import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { CheckfuCli } from "@checkfu/cli/Cli"
import { CODE_MODE_TOOLS } from "@checkfu/mcp/CodeMode"
import { GENERATED_TOOLS } from "@checkfu/mcp/generated/Tools"
import { parse } from "@cloudflare/forge"
import * as Schema from "effect/Schema"
import { parseSync } from "oxc-parser"
import { generateApplySchemas } from "./ApplySchemas.ts"
import { REPO_ROOT } from "./Generate.ts"
import { exportDeterministicOpenApiJson } from "./OpenApiExport.ts"
import { buildSurfaceCatalog } from "./SurfaceCatalog.ts"

const EDITORIAL_SCHEMA_KEYS = new Set(["description", "summary", "title", "example", "examples"])
const PROPERTY_MAP_KEYS = new Set(["properties", "$defs", "definitions", "patternProperties"])
const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"] as const

const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

const SchemaFingerprintSchema = Schema.Struct({
	fields: Schema.Array(Schema.String),
	required: Schema.Array(Schema.String),
	schemaHash: Schema.String,
})
type SchemaFingerprint = typeof SchemaFingerprintSchema.Type

const HttpParameterSurfaceSchema = Schema.Struct({
	in: Schema.String,
	name: Schema.String,
	required: Schema.Boolean,
	schemaHash: Schema.String,
})
type HttpParameterSurface = typeof HttpParameterSurfaceSchema.Type

const HttpPayloadSurfaceSchema = Schema.Struct({
	required: Schema.optionalKey(Schema.Boolean),
	contentTypes: Schema.Array(Schema.String),
	fields: Schema.Array(Schema.String),
	requiredFields: Schema.Array(Schema.String),
	schemaHash: Schema.String,
})
type HttpPayloadSurface = typeof HttpPayloadSurfaceSchema.Type

const HttpResponseSurfaceSchema = Schema.Struct({
	contentTypes: Schema.Array(Schema.String),
	fields: Schema.optionalKey(Schema.Array(Schema.String)),
	requiredFields: Schema.optionalKey(Schema.Array(Schema.String)),
	schemaHash: Schema.String,
})
type HttpResponseSurface = typeof HttpResponseSurfaceSchema.Type

const HttpOperationSurfaceSchema = Schema.Struct({
	operationId: Schema.String,
	parameters: Schema.Array(HttpParameterSurfaceSchema),
	requestBody: Schema.optionalKey(HttpPayloadSurfaceSchema),
	responses: Schema.Record(Schema.String, HttpResponseSurfaceSchema),
})
type HttpOperationSurface = typeof HttpOperationSurfaceSchema.Type

const SdkEntrypointSurfaceSchema = Schema.Struct({
	values: Schema.Array(Schema.String),
	types: Schema.Array(Schema.String),
})
type SdkEntrypointSurface = typeof SdkEntrypointSurfaceSchema.Type

const SdkResourceSurfaceSchema = Schema.Struct({
	httpMethod: Schema.String,
	path: Schema.String,
	kind: Schema.Literals(["unary", "paginated", "sse"]),
})

const CliArgSurfaceSchema = Schema.Struct({
	name: Schema.String,
	required: Schema.Boolean,
	variadic: Schema.Boolean,
})
type CliArgSurface = typeof CliArgSurfaceSchema.Type

const CliFlagSurfaceSchema = Schema.Struct({
	name: Schema.String,
	aliases: Schema.Array(Schema.String),
	required: Schema.Boolean,
	type: Schema.String,
})
type CliFlagSurface = typeof CliFlagSurfaceSchema.Type

const CliCommandSurfaceSchema = Schema.Struct({
	command: Schema.String,
	args: Schema.Array(CliArgSurfaceSchema),
	flags: Schema.Array(CliFlagSurfaceSchema),
})
type CliCommandSurface = typeof CliCommandSurfaceSchema.Type

const YamlSchemaSurfaceSchema = Schema.Struct({
	fields: Schema.Array(Schema.String),
	required: Schema.Array(Schema.String),
	defs: Schema.Array(Schema.String),
	schemaHash: Schema.String,
})
type YamlSchemaSurface = typeof YamlSchemaSurfaceSchema.Type

const McpCodeModeToolSurfaceSchema = Schema.Struct({
	readOnly: Schema.Boolean,
	idempotent: Schema.Boolean,
	destructive: Schema.Boolean,
	schemaHash: Schema.String,
})

const McpGeneratedToolSurfaceSchema = Schema.Struct({
	method: Schema.String,
	path: Schema.String,
	readOnly: Schema.Boolean,
	idempotent: Schema.Boolean,
	destructive: Schema.Boolean,
})

export const PublicSurfaceSnapshotSchema = Schema.Struct({
	version: Schema.Literal(1),
	http: Schema.Struct({
		operations: Schema.Record(Schema.String, HttpOperationSurfaceSchema),
		schemas: Schema.Record(Schema.String, SchemaFingerprintSchema),
	}),
	events: Schema.Struct({
		sessionEvents: Schema.Record(Schema.String, SchemaFingerprintSchema),
		sessionEventPreviews: Schema.Record(Schema.String, SchemaFingerprintSchema),
		sendSessionEvents: Schema.Record(Schema.String, SchemaFingerprintSchema),
		webhookEvents: Schema.Struct({
			types: Schema.Array(Schema.String),
			schemaHash: Schema.String,
		}),
	}),
	sdk: Schema.Struct({
		exports: Schema.Record(Schema.String, Schema.String),
		entrypoints: Schema.Record(Schema.String, SdkEntrypointSurfaceSchema),
		resources: Schema.Record(Schema.String, SdkResourceSurfaceSchema),
	}),
	cli: Schema.Record(Schema.String, CliCommandSurfaceSchema),
	yaml: Schema.Record(Schema.String, YamlSchemaSurfaceSchema),
	mcp: Schema.Struct({
		codeModeTools: Schema.Record(Schema.String, McpCodeModeToolSurfaceSchema),
		generatedTools: Schema.Record(Schema.String, McpGeneratedToolSurfaceSchema),
	}),
})
export type PublicSurfaceSnapshot = typeof PublicSurfaceSnapshotSchema.Type

const isJsonObject = (value: Schema.Json | undefined): value is Schema.JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value)

const isJsonArray = (value: Schema.Json | undefined): value is Schema.JsonArray =>
	Array.isArray(value)

const sortEntries = <T>(
	entries: ReadonlyArray<readonly [string, T]>,
): Readonly<Record<string, T>> =>
	Object.fromEntries([...entries].sort(([a], [b]) => a.localeCompare(b)))

const uniqueSorted = (values: Iterable<string>): ReadonlyArray<string> =>
	[...new Set(values)].sort((a, b) => a.localeCompare(b))

/**
 * Strip purely editorial JSON Schema metadata keys while preserving property names inside
 * `properties`, `$defs`, `definitions`, and `patternProperties` (even when a wire field itself
 * is named `description`, `title`, or `summary`).
 */
export const canonicalizeStructuralSchema = (
	value: Schema.Json,
	insidePropertyMap = false,
): Schema.Json => {
	if (isJsonArray(value)) {
		return value.map((item) => canonicalizeStructuralSchema(item, false))
	}
	if (!isJsonObject(value)) {
		return value
	}
	const entries: Array<readonly [string, Schema.Json]> = []
	for (const key of Object.keys(value).sort((a, b) => a.localeCompare(b))) {
		if (!insidePropertyMap && EDITORIAL_SCHEMA_KEYS.has(key)) {
			continue
		}
		const child = value[key]
		if (child === undefined) {
			continue
		}
		const childIsPropertyMap = !insidePropertyMap && PROPERTY_MAP_KEYS.has(key)
		entries.push([key, canonicalizeStructuralSchema(child, childIsPropertyMap)])
	}
	return Object.fromEntries(entries)
}

const sha256Structural = (value: Schema.Json): string =>
	createHash("sha256")
		.update(JSON.stringify(canonicalizeStructuralSchema(value)))
		.digest("hex")

const collectSchemaTopLevelFields = (
	schema: Schema.Json | undefined,
	fields: Set<string>,
	required: Set<string>,
): void => {
	if (!isJsonObject(schema)) {
		return
	}
	const props = schema["properties"]
	if (isJsonObject(props)) {
		for (const key of Object.keys(props)) {
			fields.add(key)
		}
	}
	const req = schema["required"]
	if (isJsonArray(req)) {
		for (const key of req) {
			if (typeof key === "string") {
				required.add(key)
			}
		}
	}
	for (const combiner of ["anyOf", "oneOf", "allOf"] as const) {
		const members = schema[combiner]
		if (isJsonArray(members)) {
			for (const member of members) {
				collectSchemaTopLevelFields(member, fields, required)
			}
		}
	}
}

const summarizeSchema = (schema: Schema.Json): SchemaFingerprint => {
	const fields = new Set<string>()
	const required = new Set<string>()
	collectSchemaTopLevelFields(schema, fields, required)
	return {
		fields: uniqueSorted(fields),
		required: uniqueSorted(required),
		schemaHash: sha256Structural(schema),
	}
}

const summarizeContentPayload = (
	payload: Schema.Json | undefined,
	includeRequired: boolean,
): HttpPayloadSurface | undefined => {
	if (!isJsonObject(payload)) {
		return undefined
	}
	const content = isJsonObject(payload["content"]) ? payload["content"] : {}
	const contentTypes = uniqueSorted(Object.keys(content))
	const fields = new Set<string>()
	const requiredFields = new Set<string>()
	const canonicalEntries: Array<readonly [string, Schema.Json]> = []
	for (const contentType of contentTypes) {
		const media = content[contentType]
		if (isJsonObject(media) && media["schema"] !== undefined) {
			collectSchemaTopLevelFields(media["schema"], fields, requiredFields)
			canonicalEntries.push([contentType, canonicalizeStructuralSchema(media["schema"])])
		} else {
			canonicalEntries.push([contentType, null])
		}
	}
	return {
		...(includeRequired ? { required: payload["required"] === true } : {}),
		contentTypes,
		fields: uniqueSorted(fields),
		requiredFields: uniqueSorted(requiredFields),
		schemaHash: createHash("sha256")
			.update(JSON.stringify(Object.fromEntries(canonicalEntries)))
			.digest("hex"),
	}
}

const extractHttpSurface = (openApiDoc: Schema.JsonObject): PublicSurfaceSnapshot["http"] => {
	const paths = isJsonObject(openApiDoc["paths"]) ? openApiDoc["paths"] : {}
	const operationEntries: Array<readonly [string, HttpOperationSurface]> = []

	for (const [pathKey, pathItem] of Object.entries(paths)) {
		if (!isJsonObject(pathItem)) {
			continue
		}
		const pathParams = isJsonArray(pathItem["parameters"]) ? pathItem["parameters"] : []
		for (const method of HTTP_METHODS) {
			const op = pathItem[method]
			if (!isJsonObject(op)) {
				continue
			}
			const opParams = isJsonArray(op["parameters"]) ? op["parameters"] : []
			const mergedParams = new Map<string, HttpParameterSurface>()
			for (const param of [...pathParams, ...opParams]) {
				if (
					!isJsonObject(param) ||
					typeof param["in"] !== "string" ||
					typeof param["name"] !== "string"
				) {
					continue
				}
				const paramKey = `${param["in"]}:${param["name"]}`
				mergedParams.set(paramKey, {
					in: param["in"],
					name: param["name"],
					required: param["required"] === true,
					schemaHash: sha256Structural(param["schema"] ?? null),
				})
			}
			const parameters = [...mergedParams.entries()]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([, param]) => param)

			const requestBody = summarizeContentPayload(op["requestBody"], true)
			const rawResponses = isJsonObject(op["responses"]) ? op["responses"] : {}
			const responseEntries: Array<readonly [string, HttpResponseSurface]> = []
			for (const [status, response] of Object.entries(rawResponses)) {
				const summary = summarizeContentPayload(response, false)
				if (summary !== undefined) {
					const isSuccess = status.startsWith("2") || status.startsWith("3")
					responseEntries.push([
						status,
						isSuccess
							? {
									contentTypes: summary.contentTypes,
									fields: summary.fields,
									requiredFields: summary.requiredFields,
									schemaHash: summary.schemaHash,
								}
							: {
									contentTypes: summary.contentTypes,
									schemaHash: summary.schemaHash,
								},
					])
				}
			}

			operationEntries.push([
				`${method.toUpperCase()} ${pathKey}`,
				{
					operationId: typeof op["operationId"] === "string" ? op["operationId"] : "",
					parameters,
					...(requestBody === undefined ? {} : { requestBody }),
					responses: sortEntries(responseEntries),
				},
			])
		}
	}

	const components = isJsonObject(openApiDoc["components"]) ? openApiDoc["components"] : {}
	const rawSchemas = isJsonObject(components["schemas"]) ? components["schemas"] : {}
	const schemaEntries: Array<readonly [string, SchemaFingerprint]> = []
	for (const [name, schema] of Object.entries(rawSchemas)) {
		if (schema !== undefined) {
			schemaEntries.push([name, summarizeSchema(schema)])
		}
	}

	return {
		operations: sortEntries(operationEntries),
		schemas: sortEntries(schemaEntries),
	}
}

const extractTypeTaggedVariants = (
	schema: Schema.Json | undefined,
): Readonly<Record<string, SchemaFingerprint>> => {
	if (!isJsonObject(schema)) {
		return {}
	}
	const variants = isJsonArray(schema["anyOf"])
		? schema["anyOf"]
		: isJsonArray(schema["oneOf"])
			? schema["oneOf"]
			: []
	const entries: Array<readonly [string, SchemaFingerprint]> = []
	for (const variant of variants) {
		if (!isJsonObject(variant)) {
			continue
		}
		const props = isJsonObject(variant["properties"]) ? variant["properties"] : undefined
		const typeProp = props !== undefined && isJsonObject(props["type"]) ? props["type"] : undefined
		const enumList =
			typeProp !== undefined && isJsonArray(typeProp["enum"]) ? typeProp["enum"] : undefined
		const tag =
			typeof typeProp?.["const"] === "string"
				? typeProp["const"]
				: enumList !== undefined && typeof enumList[0] === "string"
					? enumList[0]
					: undefined
		if (tag !== undefined) {
			entries.push([tag, summarizeSchema(variant)])
		}
	}
	return sortEntries(entries)
}

const extractEventSurface = (openApiDoc: Schema.JsonObject): PublicSurfaceSnapshot["events"] => {
	const components = isJsonObject(openApiDoc["components"]) ? openApiDoc["components"] : {}
	const schemas = isJsonObject(components["schemas"]) ? components["schemas"] : {}
	const paths = isJsonObject(openApiDoc["paths"]) ? openApiDoc["paths"] : {}
	const sendEventsPath = paths["/v1/sessions/{session_id}/events"]
	const sendEventsPost = isJsonObject(sendEventsPath) ? sendEventsPath["post"] : undefined
	const sendEventsBody = isJsonObject(sendEventsPost) ? sendEventsPost["requestBody"] : undefined
	const sendEventsContent = isJsonObject(sendEventsBody) ? sendEventsBody["content"] : undefined
	const sendEventsJson = isJsonObject(sendEventsContent)
		? sendEventsContent["application/json"]
		: undefined
	const sendEventsSchema = isJsonObject(sendEventsJson) ? sendEventsJson["schema"] : undefined
	const sendEventsProps = isJsonObject(sendEventsSchema)
		? sendEventsSchema["properties"]
		: undefined
	const sendEventsArray = isJsonObject(sendEventsProps) ? sendEventsProps["events"] : undefined
	const sendEventsItems = isJsonObject(sendEventsArray) ? sendEventsArray["items"] : undefined

	const webhookEnvelope = schemas["WebhookEventEnvelope"]
	const webhookProps = isJsonObject(webhookEnvelope) ? webhookEnvelope["properties"] : undefined
	const webhookData = isJsonObject(webhookProps) ? webhookProps["data"] : undefined
	const webhookDataProps = isJsonObject(webhookData) ? webhookData["properties"] : undefined
	const webhookType = isJsonObject(webhookDataProps) ? webhookDataProps["type"] : undefined
	const webhookTypeEnum =
		isJsonObject(webhookType) && isJsonArray(webhookType["enum"]) ? webhookType["enum"] : []
	const webhookTypes = uniqueSorted(
		webhookTypeEnum.filter((item): item is string => typeof item === "string"),
	)

	return {
		sessionEvents: extractTypeTaggedVariants(schemas["SessionEvent"]),
		sessionEventPreviews: extractTypeTaggedVariants(schemas["SessionEventPreview"]),
		sendSessionEvents: extractTypeTaggedVariants(sendEventsItems),
		webhookEvents: {
			types: webhookTypes,
			schemaHash: sha256Structural(webhookEnvelope ?? null),
		},
	}
}

const resolveRelativeTsFile = (fromFile: string, specifier: string): string | undefined => {
	if (!specifier.startsWith(".")) {
		return undefined
	}
	const base = resolve(dirname(fromFile), specifier)
	if (existsSync(base)) {
		return base
	}
	for (const ext of [".ts", ".tsx", "/index.ts"]) {
		const candidate = `${base}${ext}`
		if (existsSync(candidate)) {
			return candidate
		}
	}
	return undefined
}

const collectModuleExports = (
	filePath: string,
	values: Set<string>,
	types: Set<string>,
	visited: Set<string>,
): void => {
	const canonicalPath = resolve(filePath)
	if (visited.has(canonicalPath) || !existsSync(canonicalPath)) {
		return
	}
	visited.add(canonicalPath)
	const source = readFileSync(canonicalPath, "utf8")
	const parsed = parseSync(canonicalPath, source)

	for (const statement of parsed.program.body) {
		switch (statement.type) {
			case "ExportDefaultDeclaration": {
				values.add("default")
				break
			}
			case "ExportAllDeclaration": {
				if (statement.exported !== null && statement.exported !== undefined) {
					const name =
						statement.exported.type === "Identifier"
							? statement.exported.name
							: statement.exported.value
					if (statement.exportKind === "type") {
						types.add(name)
					} else {
						values.add(name)
					}
				} else {
					const target = resolveRelativeTsFile(canonicalPath, statement.source.value)
					if (target !== undefined) {
						collectModuleExports(target, values, types, visited)
					}
				}
				break
			}
			case "ExportNamedDeclaration": {
				const decl = statement.declaration
				if (decl !== null && decl !== undefined) {
					switch (decl.type) {
						case "TSTypeAliasDeclaration":
						case "TSInterfaceDeclaration": {
							types.add(decl.id.name)
							break
						}
						case "FunctionDeclaration":
						case "ClassDeclaration":
						case "TSEnumDeclaration": {
							if (decl.id !== null) {
								values.add(decl.id.name)
							}
							break
						}
						case "VariableDeclaration": {
							for (const declarator of decl.declarations) {
								if (declarator.id.type === "Identifier") {
									values.add(declarator.id.name)
								}
							}
							break
						}
						default:
							break
					}
				}
				for (const specifier of statement.specifiers) {
					const exportedName =
						specifier.exported.type === "Identifier"
							? specifier.exported.name
							: specifier.exported.value
					const isTypeOnly = statement.exportKind === "type" || specifier.exportKind === "type"
					if (isTypeOnly) {
						types.add(exportedName)
					} else {
						values.add(exportedName)
					}
				}
				break
			}
			default:
				break
		}
	}
}

const extractSdkSurface = (repoRoot: string, openApiJson: string): PublicSurfaceSnapshot["sdk"] => {
	const sdkPkgPath = join(repoRoot, "packages/sdk/package.json")
	const sdkPkg = decodeJsonText(readFileSync(sdkPkgPath, "utf8"))
	const rawExports =
		isJsonObject(sdkPkg) && isJsonObject(sdkPkg["exports"]) ? sdkPkg["exports"] : {}

	const exportEntries: Array<readonly [string, string]> = []
	const entrypointEntries: Array<readonly [string, SdkEntrypointSurface]> = []

	for (const [subpath, target] of Object.entries(rawExports)) {
		if (typeof target !== "string") {
			continue
		}
		exportEntries.push([subpath, target])
		if (!subpath.includes("*") && !target.includes("*")) {
			const values = new Set<string>()
			const types = new Set<string>()
			collectModuleExports(join(repoRoot, "packages/sdk", target), values, types, new Set())
			entrypointEntries.push([
				subpath,
				{
					values: uniqueSorted(values),
					types: uniqueSorted(types),
				},
			])
		}
	}

	const catalog = buildSurfaceCatalog(parse(openApiJson))
	const resourceEntries = catalog.operations.map(
		(op) =>
			[
				[...op.groupPathCamel, op.methodName].join("."),
				{
					httpMethod: op.httpMethod,
					path: op.path,
					kind: op.kind,
				},
			] as const,
	)

	return {
		exports: sortEntries(exportEntries),
		entrypoints: sortEntries(entrypointEntries),
		resources: sortEntries(resourceEntries),
	}
}

interface IntrospectableCommandGroup {
	readonly commands?: ReadonlyArray<IntrospectableCommand>
}

interface IntrospectableCommand {
	readonly name: string
	readonly subcommands?: ReadonlyArray<IntrospectableCommand | IntrospectableCommandGroup>
	readonly buildHelpDoc: (path: ReadonlyArray<string>) => {
		readonly args?: ReadonlyArray<{
			readonly name: string
			readonly required: boolean
			readonly variadic: boolean
		}>
		readonly flags?: ReadonlyArray<{
			readonly name: string
			readonly aliases?: ReadonlyArray<string>
			readonly required: boolean
			readonly type: string
		}>
	}
}

const isCommandNode = (value: unknown): value is IntrospectableCommand =>
	typeof value === "object" &&
	value !== null &&
	"name" in value &&
	typeof value.name === "string" &&
	"buildHelpDoc" in value &&
	typeof value.buildHelpDoc === "function"

const flattenSubcommands = (cmd: IntrospectableCommand): ReadonlyArray<IntrospectableCommand> => {
	const raw = cmd.subcommands ?? []
	const out: Array<IntrospectableCommand> = []
	for (const entry of raw) {
		if (isCommandNode(entry)) {
			out.push(entry)
		} else if (Array.isArray(entry.commands)) {
			for (const nested of entry.commands) {
				if (isCommandNode(nested)) {
					out.push(nested)
				}
			}
		}
	}
	return out
}

const walkCliCommands = (
	cmd: IntrospectableCommand,
	prefix: ReadonlyArray<string>,
	out: Array<readonly [string, CliCommandSurface]>,
): void => {
	const path = [...prefix, cmd.name]
	const commandName = path.join(" ")
	const help = cmd.buildHelpDoc(path)
	const args: ReadonlyArray<CliArgSurface> = (help.args ?? []).map((arg) => ({
		name: arg.name,
		required: arg.required,
		variadic: arg.variadic,
	}))
	const flags: ReadonlyArray<CliFlagSurface> = [...(help.flags ?? [])]
		.map((flag) => ({
			name: flag.name,
			aliases: uniqueSorted(flag.aliases ?? []),
			required: flag.required,
			type: flag.type,
		}))
		.sort((a, b) => a.name.localeCompare(b.name))

	out.push([commandName, { command: commandName, args, flags }])
	for (const sub of flattenSubcommands(cmd)) {
		walkCliCommands(sub, path, out)
	}
}

const extractCliSurface = (): PublicSurfaceSnapshot["cli"] => {
	if (!isCommandNode(CheckfuCli)) {
		throw new Error("CheckfuCli does not expose the expected Command introspection shape.")
	}
	const entries: Array<readonly [string, CliCommandSurface]> = []
	walkCliCommands(CheckfuCli, [], entries)
	return sortEntries(entries)
}

const extractYamlSurface = (): PublicSurfaceSnapshot["yaml"] => {
	const entries: Array<readonly [string, YamlSchemaSurface]> = []
	for (const artifact of generateApplySchemas()) {
		const match = /\/([^/]+)\.json$/u.exec(artifact.relativePath)
		const kind = match?.[1] ?? artifact.relativePath
		const doc = decodeJsonText(artifact.content)
		const summary = summarizeSchema(doc)
		const defs =
			isJsonObject(doc) && isJsonObject(doc["$defs"]) ? uniqueSorted(Object.keys(doc["$defs"])) : []
		entries.push([
			kind,
			{
				fields: summary.fields,
				required: summary.required,
				defs,
				schemaHash: summary.schemaHash,
			},
		])
	}
	return sortEntries(entries)
}

const extractMcpSurface = (): PublicSurfaceSnapshot["mcp"] => {
	const codeModeEntries = CODE_MODE_TOOLS.map(
		(tool) =>
			[
				tool.name,
				{
					readOnly: tool.readOnly,
					idempotent: tool.idempotent,
					destructive: tool.destructive,
					schemaHash: sha256Structural(tool.inputSchema),
				},
			] as const,
	)
	const generatedEntries = GENERATED_TOOLS.map(
		(tool) =>
			[
				tool.name,
				{
					method: tool.method,
					path: tool.path,
					readOnly: tool.readOnly,
					idempotent: tool.idempotent,
					destructive: tool.destructive === true,
				},
			] as const,
	)
	return {
		codeModeTools: sortEntries(codeModeEntries),
		generatedTools: sortEntries(generatedEntries),
	}
}

/** Build the complete machine-readable public surface snapshot from live workspace sources. */
export const computePublicSurfaceSnapshot = (
	repoRoot: string = REPO_ROOT,
): PublicSurfaceSnapshot => {
	const openApiJson = exportDeterministicOpenApiJson()
	const openApiDoc = decodeJsonText(openApiJson)
	if (!isJsonObject(openApiDoc)) {
		throw new Error("Expected exported OpenAPI document to be a JSON object.")
	}
	return {
		version: 1,
		http: extractHttpSurface(openApiDoc),
		events: extractEventSurface(openApiDoc),
		sdk: extractSdkSurface(repoRoot, openApiJson),
		cli: extractCliSurface(),
		yaml: extractYamlSurface(),
		mcp: extractMcpSurface(),
	}
}

const diffRecordSection = <T>(
	section: string,
	expected: Readonly<Record<string, T>>,
	actual: Readonly<Record<string, T>>,
	out: Array<string>,
): void => {
	const expectedKeys = new Set(Object.keys(expected))
	const actualKeys = new Set(Object.keys(actual))
	for (const key of uniqueSorted([...expectedKeys, ...actualKeys])) {
		if (!expectedKeys.has(key)) {
			out.push(`${section}: added ${JSON.stringify(key)}`)
		} else if (!actualKeys.has(key)) {
			out.push(`${section}: removed ${JSON.stringify(key)}`)
		} else if (JSON.stringify(expected[key]) !== JSON.stringify(actual[key])) {
			out.push(`${section}[${JSON.stringify(key)}]: changed`)
		}
	}
}

/** Return concise, deterministic diff lines describing any drift between two surface snapshots. */
export const diffPublicSurfaceSnapshots = (
	expected: PublicSurfaceSnapshot,
	actual: PublicSurfaceSnapshot,
): ReadonlyArray<string> => {
	const diffs: Array<string> = []
	diffRecordSection("http.operations", expected.http.operations, actual.http.operations, diffs)
	diffRecordSection("http.schemas", expected.http.schemas, actual.http.schemas, diffs)
	diffRecordSection(
		"events.sessionEvents",
		expected.events.sessionEvents,
		actual.events.sessionEvents,
		diffs,
	)
	diffRecordSection(
		"events.sessionEventPreviews",
		expected.events.sessionEventPreviews,
		actual.events.sessionEventPreviews,
		diffs,
	)
	diffRecordSection(
		"events.sendSessionEvents",
		expected.events.sendSessionEvents,
		actual.events.sendSessionEvents,
		diffs,
	)
	if (
		JSON.stringify(expected.events.webhookEvents) !== JSON.stringify(actual.events.webhookEvents)
	) {
		diffs.push("events.webhookEvents: changed")
	}
	diffRecordSection("sdk.exports", expected.sdk.exports, actual.sdk.exports, diffs)
	diffRecordSection("sdk.entrypoints", expected.sdk.entrypoints, actual.sdk.entrypoints, diffs)
	diffRecordSection("sdk.resources", expected.sdk.resources, actual.sdk.resources, diffs)
	diffRecordSection("cli", expected.cli, actual.cli, diffs)
	diffRecordSection("yaml", expected.yaml, actual.yaml, diffs)
	diffRecordSection(
		"mcp.codeModeTools",
		expected.mcp.codeModeTools,
		actual.mcp.codeModeTools,
		diffs,
	)
	diffRecordSection(
		"mcp.generatedTools",
		expected.mcp.generatedTools,
		actual.mcp.generatedTools,
		diffs,
	)
	return diffs
}
