import * as Schema from "effect/Schema"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { unpackTar } from "modern-tar"
import { parseSync, Visitor } from "oxc-parser"
import { GENERATED_TOOLS } from "../../apps/mcp/src/generated/Tools.ts"
import { buildSdkPackage, repoRoot } from "./Build.ts"

const json = Schema.fromJsonString(Schema.Json)
type Json = Schema.Json
type JsonObject = Schema.JsonObject
const parse = Schema.decodeUnknownSync(json)
const parseObject = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.JsonObject))
const hash = (value: string) => createHash("sha256").update(value).digest("hex")
const baselinePath = "contracts/baseline.json"
const decisionDirectory = "contracts/decisions/"

const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))
const Baseline = Schema.Struct({
	format: Schema.Literal(1),
	entries: Schema.Record(Schema.String, Digest),
})
type Baseline = typeof Baseline.Type
const parseBaseline = Schema.decodeUnknownSync(Schema.fromJsonString(Baseline))

const Decision = Schema.Struct({
	before: Digest,
	after: Digest,
	change: Schema.String.check(Schema.isMinLength(1)),
	compatibility: Schema.String.check(Schema.isMinLength(1)),
	evidence: Schema.String.check(Schema.isMinLength(1)),
})
const parseDecision = Schema.decodeUnknownSync(Schema.fromJsonString(Decision))

const compareText = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)
const byKey = ([left]: readonly [string, unknown], [right]: readonly [string, unknown]) =>
	compareText(left, right)
const isArray = (value: Json): value is ReadonlyArray<Json> => Array.isArray(value)

const isObject = Schema.is(Schema.JsonObject)
const record = (value: Json | undefined): JsonObject => (isObject(value) ? value : {})

const annotations = new Set(["title", "description", "summary", "example", "examples", "$comment"])
const schemaMaps = new Set([
	"properties",
	"patternProperties",
	"$defs",
	"definitions",
	"schemas",
	"dependentRequired",
	"dependentSchemas",
])
const openApiMaps = new Set([
	"callbacks",
	"content",
	"encoding",
	"headers",
	"links",
	"mapping",
	"parameters",
	"responses",
	"variables",
])
const verbNames = new Set(["delete", "get", "head", "options", "patch", "post", "put", "trace"])

type ValueShape = "literal" | "schema" | "openapi" | "link"
const literalKeywords = new Set(["const", "default", "enum"])

// Named dictionaries preserve keys, and literal values retain their contents.
const normalize = (value: Json, shape: ValueShape): Json => {
	if (isArray(value)) {
		return value.map((item) => normalize(item, shape))
	}
	if (value === null || typeof value !== "object") {
		return value
	}
	const structured = shape !== "literal"
	const openApi = shape === "openapi" || shape === "link"
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !structured || !annotations.has(key))
			.sort(byKey)
			.map(([key, child]): [string, Json] => {
				if (
					structured &&
					(literalKeywords.has(key) ||
						(openApi && key === "security") ||
						(shape === "link" && (key === "parameters" || key === "requestBody")))
				) {
					return [key, normalize(child, "literal")]
				}
				if (
					structured &&
					(schemaMaps.has(key) || (openApi && openApiMaps.has(key))) &&
					isObject(child)
				) {
					const entryShape = openApi && key === "links" ? "link" : shape
					return [
						key,
						Object.fromEntries(
							Object.entries(child)
								.sort(byKey)
								.map(([name, entry]) => [name, normalize(entry, entryShape)] as const),
						),
					]
				}
				if (
					structured &&
					key === "required" &&
					isArray(child) &&
					child.every((item) => typeof item === "string")
				) {
					return [key, child.toSorted(compareText)]
				}
				return [key, normalize(child, shape)]
			}),
	)
}

const normalizeExports = (value: Json): Json => {
	const entries = Object.entries(record(value))
	// Node gives exact subpaths and patterns their own precedence. Conditions inside
	// a target, including nested targets in fallback arrays, use declaration order.
	return entries.length > 0 && entries.every(([key]) => key.startsWith("."))
		? Object.fromEntries(entries.sort(byKey))
		: value
}

const withoutPositions = (key: string, value: unknown) =>
	key === "start" || key === "end" ? undefined : value

const declarationShape = (file: string, source: string) => {
	const parsed = parseSync(file, source)
	if (parsed.errors.length > 0) {
		throw new Error(
			`Cannot parse SDK declaration ${file}: ${parsed.errors.map((error) => error.message).join("; ")}`,
		)
	}
	// The declaration compiler can reorder inferred union members across builds.
	// Keep tuple, intersection, and overload order, which can affect callers.
	new Visitor({
		"TSUnionType:exit": (union) => {
			const members = union.types.map((type) => ({
				key: JSON.stringify(type, withoutPositions),
				type,
			}))
			members.sort((left, right) => compareText(left.key, right.key))
			union.types = members.map(({ type }) => type)
		},
	}).visit(parsed.program)
	return JSON.stringify(parsed.program, withoutPositions)
}

const read = (root: string, file: string) => readFile(join(root, file), "utf8")
const encode = (baseline: Baseline) =>
	JSON.stringify(
		{
			format: baseline.format,
			entries: Object.fromEntries(Object.entries(baseline.entries).sort(byKey)),
		},
		null,
		"\t",
	) + "\n"
const digest = (baseline: Baseline) => hash(encode(baseline))

const collect = async (
	root: string,
	manifest: string,
	declarations: ReadonlyMap<string, string>,
): Promise<Baseline> => {
	const entries: Record<string, string> = {}
	const add = (key: string, value: Json, shape: ValueShape = "literal") => {
		entries[key] = hash(JSON.stringify(normalize(value, shape)))
	}
	const api = parseObject(await read(root, "openapi.json"))
	for (const [path, operations] of Object.entries(record(api["paths"]))) {
		for (const [method, operation] of Object.entries(record(operations))) {
			if (verbNames.has(method)) {
				add(`HTTP ${method.toUpperCase()} ${path}`, operation, "openapi")
			} else {
				add(`HTTP ${path} ${method}`, operation, "openapi")
			}
		}
	}
	for (const [name, pathItem] of Object.entries(record(api["webhooks"]))) {
		for (const [key, value] of Object.entries(record(pathItem))) {
			if (verbNames.has(key)) {
				add(`HTTP webhook operation ${key.toUpperCase()} ${name}`, value, "openapi")
			} else if (!annotations.has(key)) {
				add(`HTTP webhook path ${key} ${name}`, value, "openapi")
			}
		}
	}
	for (const [category, definitions] of Object.entries(record(api["components"]))) {
		for (const [name, definition] of Object.entries(record(definitions))) {
			const shape =
				category === "schemas" || category === "examples"
					? "schema"
					: category === "links"
						? "link"
						: "openapi"
			add(`HTTP component ${category}/${name}`, definition, shape)
		}
	}
	for (const key of ["openapi", "security", "servers"]) {
		if (api[key] !== undefined) {
			add(`HTTP ${key}`, api[key])
		}
	}

	const apply = "apps/api/public/schemas/apply"
	for (const file of (await readdir(join(root, apply))).filter((name) => name.endsWith(".json"))) {
		add(`Apply ${file}`, parse(await read(root, join(apply, file))), "schema")
	}

	// The generated tool descriptors carry the request shape and protocol annotations.
	for (const tool of GENERATED_TOOLS) {
		const { title: _title, description: _description, ...shape } = tool
		add(`MCP ${tool.name}`, Schema.decodeUnknownSync(Schema.JsonObject)(shape), "schema")
	}
	const toolServer = await read(root, "apps/mcp/src/Server.ts")
	const protocol = toolServer.match(/protocols: \[([^\]]+)\]/u)?.[1]
	if (protocol === undefined) {
		throw new Error("Missing management MCP protocol declaration.")
	}
	add("MCP protocol", protocol)
	const sdk = parseObject(manifest)
	for (const key of ["type", "main", "types", "engines"]) {
		if (sdk[key] !== undefined) {
			add(`SDK ${key}`, sdk[key])
		}
	}
	if (sdk["exports"] !== undefined) {
		entries["SDK exports"] = hash(JSON.stringify(normalizeExports(sdk["exports"])))
	}
	for (const [file, source] of declarations) {
		entries[`SDK declaration ${file.replaceAll("\\", "/")}`] = hash(declarationShape(file, source))
	}
	const cli = await read(root, "apps/cli/src/generated/Commands.ts")
	entries["CLI generated commands"] = hash(cli)
	return { format: 1, entries }
}

export const collectContract = async (root: string, packedSdk: string) => {
	const sdkDist = join(packedSdk, "dist")
	const declarations = new Map<string, string>()
	for (const file of await readdir(sdkDist, { recursive: true })) {
		if (file.endsWith(".d.ts")) {
			declarations.set(file, await read(sdkDist, file))
		}
	}
	return collect(root, await read(packedSdk, "package.json"), declarations)
}

export const diffContract = (before: Baseline, after: Baseline) =>
	[...new Set([...Object.keys(before.entries), ...Object.keys(after.entries)])]
		.sort()
		.flatMap((key) => {
			const oldHash = before.entries[key]
			const newHash = after.entries[key]
			if (oldHash === newHash) {
				return []
			}
			return [`${oldHash === undefined ? "+" : newHash === undefined ? "-" : "~"} ${key}`]
		})

export const comparePackedContract = async (root: string, sdkArchive: Uint8Array) => {
	const declarations = new Map<string, string>()
	const decoder = new TextDecoder("utf-8", { fatal: true })
	let manifest: string | undefined
	for (const { header, data } of await unpackTar(gunzipSync(sdkArchive))) {
		const name = header.name
		if (name === "package/package.json") {
			if (manifest !== undefined || header.type !== "file" || data === undefined) {
				throw new Error("Expected exactly one SDK package manifest.")
			}
			manifest = decoder.decode(data)
		} else if (name.startsWith("package/dist/") && name.endsWith(".d.ts")) {
			const file = name.slice("package/dist/".length)
			if (declarations.has(file) || header.type !== "file" || data === undefined) {
				throw new Error(`Expected one SDK declaration for ${file}.`)
			}
			declarations.set(file, decoder.decode(data))
		}
	}
	if (manifest === undefined) {
		throw new Error("Expected exactly one SDK package manifest.")
	}
	const baseline = parseBaseline(await read(root, baselinePath))
	const candidate = await collect(root, manifest, declarations)
	return {
		baselineDigest: digest(baseline),
		candidateDigest: digest(candidate),
		differences: diffContract(baseline, candidate),
	}
}

const git = (...arguments_: ReadonlyArray<string>) =>
	execFileSync("git", arguments_, {
		cwd: repoRoot,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	})

const requireDecision = async (base: string, previous: Baseline, candidate: Baseline) => {
	const diff = diffContract(previous, candidate)
	if (diff.length === 0) {
		return
	}
	process.stdout.write(`Public contract changes:\n${diff.join("\n")}\n`)
	const files = git(
		"diff",
		"--no-renames",
		"--name-only",
		"-z",
		"--diff-filter=A",
		base,
		"HEAD",
		"--",
		decisionDirectory,
	)
		.split("\0")
		.filter((file) => file.endsWith(".json"))
	const before = digest(previous)
	const after = digest(candidate)
	for (const file of files) {
		const decision = parseDecision(await read(repoRoot, file))
		if (decision.before === before && decision.after === after) {
			process.stdout.write(`Decision ${file} covers this contract delta.\n`)
			return
		}
	}
	throw new Error(
		`Add a reviewed decision under ${decisionDirectory} for this contract delta.\n` +
			`Previous digest: ${before}\nCandidate digest: ${after}`,
	)
}

const main = async () => {
	const [command, base, extra] = process.argv.slice(2)
	if (
		(command !== "check" && command !== "write") ||
		extra !== undefined ||
		(command === "write" && base !== undefined)
	) {
		throw new Error("Usage: bun tools/release/Contract.ts check [base-sha] | write")
	}
	const root = await mkdtemp(join(tmpdir(), "checkfu-contract-"))
	try {
		const actual = await collectContract(repoRoot, await buildSdkPackage(resolve(root)))
		if (command === "write") {
			await writeFile(join(repoRoot, baselinePath), encode(actual))
			return
		}
		const expected = parseBaseline(await read(repoRoot, baselinePath))
		const diff = diffContract(expected, actual)
		if (diff.length > 0) {
			throw new Error(
				`Contract baseline differs from the candidate:\n${diff.join("\n")}\nRun bun run contract:write to inspect the proposed baseline.`,
			)
		}
		if (base !== undefined) {
			if (!/^[0-9a-f]{40}$/u.test(base)) {
				throw new Error("The base must be a full commit SHA.")
			}
			await requireDecision(base, parseBaseline(git("show", `${base}:${baselinePath}`)), actual)
		}
		process.stdout.write(
			`Contract matches ${Object.keys(actual.entries).length} baseline entries.\n`,
		)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}

if (import.meta.main) {
	await main()
}
