import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import type * as Schema from "effect/Schema"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import { packTar } from "modern-tar"
import { it, expect } from "vitest"
import { collectContract, comparePackedContract, diffContract } from "./Contract.ts"
import { checkContractTransition, prepareContractSdk } from "./ContractTransition.ts"

const storedShape = "event:Checkfu.Session/session.created"
const initialStorageBaseline = {
	version: 2,
	label: "initial schema",
	cut_at: "2026-01-01T00:00:00.000Z",
	schemas: { [storedShape]: "fingerprint" },
}
const writePersistedLock = (root: string, lock: typeof initialStorageBaseline) =>
	writeFile(join(root, "apps/api/test/persisted/Persisted.lock.json"), JSON.stringify(lock))

const withInputs = async (run: (root: string, sdk: string) => Promise<void>) => {
	const root = await mkdtemp(join(tmpdir(), "checkfu-contract-test-"))
	const sdk = join(root, "packed")
	try {
		await Promise.all(
			[
				"apps/api/public/schemas/apply",
				"apps/api/test/persisted",
				"apps/mcp/src",
				"apps/cli/src/generated",
				"packed/dist",
			].map((path) => mkdir(join(root, path), { recursive: true })),
		)
		await Promise.all([
			writeFile(join(root, "openapi.json"), '{"openapi":"3.1.0"}'),
			writeFile(join(root, "apps/mcp/src/Server.ts"), "protocols: [McpProtocol.v2026_07_28]"),
			writeFile(join(root, "apps/cli/src/generated/Commands.ts"), "export const name = 'list'"),
			writeFile(join(sdk, "package.json"), '{"exports":{".":"./dist/index.js"}}'),
			writeFile(join(sdk, "dist/index.d.ts"), "export declare const list: () => string[]"),
			writePersistedLock(root, initialStorageBaseline),
		])
		await run(root, sdk)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
}

it("checks the exact packed SDK and generated public surfaces against the protected baseline", () =>
	withInputs(async (root, sdk) => {
		const entry = (name: string, body: string) => ({
			header: { name, type: "file" as const, size: Buffer.byteLength(body) },
			body,
		})
		const archive = async (declaration: string) =>
			gzipSync(
				await packTar([
					entry("package/package.json", '{"exports":{".":"./dist/index.js"}}'),
					entry("package/dist/index.d.ts", declaration),
				]),
			)
		const baseline = await collectContract(root, sdk)
		await mkdir(join(root, "contracts"))
		await writeFile(join(root, "contracts/baseline.json"), JSON.stringify(baseline))
		const original = await archive("export declare const list: () => string[]")
		const match = await comparePackedContract(root, original)
		expect(match.differences).toEqual([])
		expect(match.candidateDigest).toBe(match.baselineDigest)

		const divergent = await comparePackedContract(
			root,
			await archive("export declare const list: () => string"),
		)
		expect(divergent.differences).toEqual(["~ SDK declaration index.d.ts"])
		expect(divergent.baselineDigest).toBe(match.baselineDigest)
		expect(divergent.candidateDigest).not.toBe(match.candidateDigest)

		await writeFile(join(root, "openapi.json"), '{"openapi":"3.1.1"}')
		expect((await comparePackedContract(root, original)).differences).toEqual(["~ HTTP openapi"])
	}))

it("ignores schema annotations and property ordering but detects an input change", () =>
	withInputs(async (root, sdk) => {
		const path = join(root, "apps/api/public/schemas/apply/agent.json")
		const body = { type: "object", properties: { name: { type: "string" } } }
		await writeFile(path, JSON.stringify(body))
		const before = await collectContract(root, sdk)

		await writeFile(
			path,
			JSON.stringify({
				description: "Write an agent declaration.",
				properties: { name: { description: "Give it a name.", type: "string" } },
				type: "object",
			}),
		)
		expect(diffContract(before, await collectContract(root, sdk))).toEqual([])

		await writeFile(path, JSON.stringify({ ...body, required: ["name"] }))
		expect(diffContract(before, await collectContract(root, sdk))).toEqual(["~ Apply agent.json"])
	}))

it("detects a new closed event type and changes to literal data named description", () =>
	withInputs(async (root, sdk) => {
		const writeEvent = (types: ReadonlyArray<string>, data: string) =>
			writeFile(
				join(root, "openapi.json"),
				JSON.stringify({
					components: {
						schemas: {
							Event: {
								type: "object",
								properties: {
									type: { enum: types },
									description: { const: { description: data } },
								},
							},
						},
					},
				}),
			)
		await writeEvent(["session.status_idle"], "A")
		const before = await collectContract(root, sdk)
		for (const [types, data] of [
			[["session.status_idle", "session.status_running"], "A"],
			[["session.status_idle"], "B"],
		] as const) {
			await writeEvent(types, data)
			expect(diffContract(before, await collectContract(root, sdk))).toEqual([
				"~ HTTP component schemas/Event",
			])
		}
	}))

it("reports the exact paths for an HTTP route rename and a changed SDK declaration", () =>
	withInputs(async (root, sdk) => {
		const writeRoute = (path: string) =>
			writeFile(
				join(root, "openapi.json"),
				JSON.stringify({ paths: { [path]: { get: { responses: { "200": {} } } } } }),
			)
		await writeRoute("/v1/agents")
		const before = await collectContract(root, sdk)
		await writeRoute("/v1/workers")
		await writeFile(join(sdk, "dist/index.d.ts"), "export declare const list: () => number[]")
		expect(diffContract(before, await collectContract(root, sdk))).toEqual([
			"- HTTP GET /v1/agents",
			"+ HTTP GET /v1/workers",
			"~ SDK declaration index.d.ts",
		])
	}))

it("ignores reordered declaration unions and documentation while preserving tuple order", () =>
	withInputs(async (root, sdk) => {
		const path = join(sdk, "dist/index.d.ts")
		await writeFile(path, 'export type Event = { type: "a" } | { type: "b" };')
		const before = await collectContract(root, sdk)
		await writeFile(path, '/** An event. */ export type Event = { type: "b" } | { type: "a" };')
		expect(diffContract(before, await collectContract(root, sdk))).toEqual([])

		await writeFile(path, 'export type Event = { type: "a"; fields: [string, number] };')
		const withTuple = await collectContract(root, sdk)
		await writeFile(path, 'export type Event = { type: "a"; fields: [number, string] };')
		expect(diffContract(withTuple, await collectContract(root, sdk))).toEqual([
			"~ SDK declaration index.d.ts",
		])
	}))

it.each([
	{ product: false, measurement: "none" },
	{ product: true, measurement: "none" },
	{ product: false, measurement: "added" },
	{ product: false, measurement: "representation" },
	{ product: false, measurement: "removed" },
	{ product: true, measurement: "added" },
])(
	"qualifies one candidate tree with product=$product and measurement=$measurement",
	({ product, measurement }) =>
		withInputs(async (root, sdk) => {
			const git = (...args: ReadonlyArray<string>) =>
				execFileSync(
					"git",
					["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
					{
						cwd: root,
						encoding: "utf8",
						stdio: ["ignore", "pipe", "pipe"],
						timeout: 10_000,
					},
				).trim()
			const commit = (...options: ReadonlyArray<string>) => {
				git("add", ".")
				git("commit", "--quiet", ...options)
			}
			const writeDocument = (version: string) =>
				writeFile(
					join(root, "openapi.json"),
					JSON.stringify({
						openapi: version,
						...(measurement === "added"
							? { components: { schemas: { Delivery: { type: "object" } } } }
							: {}),
					}),
				)
			await mkdir(join(root, "contracts", "decisions"), { recursive: true })
			await writeDocument("3.1.0")
			const previous = await collectContract(root, sdk)
			const entries = { ...previous.entries }
			if (measurement === "added") {
				delete entries["HTTP component schemas/Delivery"]
			}
			if (measurement === "representation") {
				entries["HTTP openapi"] = createHash("sha256").update("3.1.0").digest("hex")
			}
			if (measurement === "removed") {
				entries["HTTP prior coverage"] = createHash("sha256").update("covered").digest("hex")
			}
			const writeBaseline = (baseline: typeof previous) =>
				writeFile(join(root, "contracts", "baseline.json"), JSON.stringify(baseline))
			await writeBaseline({ ...previous, entries })
			const source = `import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
export async function collectContract(root) {
  const { openapi } = JSON.parse(await readFile(join(root, "openapi.json"), "utf8"));
  const format = ${previous.format};
  const entries = ${JSON.stringify(entries)};
  entries["HTTP openapi"] = createHash("sha256").update(${measurement === "representation" ? "openapi" : "JSON.stringify(openapi)"}).digest("hex");
  return { format, entries };
}`
			git("init", "--quiet")
			await writeFile(join(root, "checker.mjs"), source)
			commit("-m", "Base collector and baseline")
			const base = git("rev-parse", "HEAD")
			const check = () =>
				checkContractTransition({
					root,
					base,
					baseChecker: join(root, "base-checker.mjs"),
					candidateChecker: fileURLToPath(new URL("./Contract.ts", import.meta.url)),
					packSdk: async () => sdk,
				})
			await writeDocument(product ? "3.1.1" : "3.1.0")
			await writeFile(
				join(root, "checker.mjs"),
				"// Candidate collector is supplied by the checked-out code.\n",
			)
			commit("-m", "Candidate collector and product")
			await writeFile(join(root, "base-checker.mjs"), git("show", `${base}:checker.mjs`))
			if (!product && measurement !== "none") {
				await expect(check()).rejects.toThrow("Contract baseline differs from the candidate")
			}
			await writeBaseline(await collectContract(root, sdk))
			commit("--amend", "--no-edit")
			const approve = async (label: string, file: string) => {
				const error = await check().then(() => "", String)
				expect(error).toContain(label)
				const digests = /Previous digest: ([0-9a-f]{64})\nCandidate digest: ([0-9a-f]{64})/u.exec(
					error,
				)
				if (digests === null) {
					throw new Error(`Expected two decision digests in ${error}`)
				}
				const [, before, after] = digests
				await writeFile(
					join(root, "contracts", "decisions", `${file}.json`),
					JSON.stringify({
						before,
						after,
						change: "Fixture",
						compatibility: "Fixture",
						evidence: "Fixture",
					}),
				)
				commit("--amend", "--no-edit")
			}
			if (product) {
				await approve("public contract changes", "product")
			}
			if (measurement !== "none") {
				await approve("contract measurement changes", "measurement")
			}
			await expect(check()).resolves.toBeUndefined()
			if (!product && measurement === "none") {
				await writePersistedLock(root, {
					...initialStorageBaseline,
					label: "current schema",
					schemas: { [storedShape]: "changed fingerprint" },
				})
				commit("--amend", "--no-edit")
				await expect(check()).resolves.toBeUndefined()

				const exits = join(root, "exits.mjs")
				await writeFile(exits, "export function collectContract() {}\nprocess.exit(0)\n")
				await expect(
					checkContractTransition({
						root,
						base,
						baseChecker: join(root, "base-checker.mjs"),
						candidateChecker: exits,
						packSdk: async () => sdk,
					}),
				).rejects.toThrow("produced no contract snapshot")
				await expect(
					checkContractTransition({
						root,
						base,
						baseChecker: join(root, "base-checker.mjs"),
						candidateChecker: fileURLToPath(new URL("./Contract.ts", import.meta.url)),
						packSdk: async () => {
							await writeFile(join(root, "checker.mjs"), "// Unexpected build edit")
							return sdk
						},
					}),
				).rejects.toThrow("The tracked merge candidate changed during the contract check.")
			}
		}),
	90_000,
)

it("refuses a candidate SDK build that exits without producing anything", async () => {
	await withInputs(async (root) => {
		await mkdir(join(root, "tools", "release"), { recursive: true })
		await writeFile(
			join(root, "tools", "release", "Build.ts"),
			"export function buildSdkPackage() {}\nprocess.exit(0)\n",
		)
		await expect(prepareContractSdk(root, root)).rejects.toThrow(
			"did not produce the expected SDK package",
		)
	})
}, 30_000)
it("records outbound operations separately from inbound routes and envelope schemas", () =>
	withInputs(async (root, sdk) => {
		const header = { in: "header", name: "webhook-id", required: true, schema: { type: "string" } }
		const post = {
			parameters: [header],
			requestBody: {
				content: { "application/json": { schema: { $ref: "#/components/schemas/Envelope" } } },
			},
			responses: { "204": { description: "Processed" } },
		}
		const response = (type: string, description = "Response header") => ({
			headers: { description: { description, schema: { type } } },
		})
		const collision = {
			parameters: { post: { responses: { "200": response("string") } } },
			POST: { parameters: [header] },
		}
		const envelope = { type: "object", required: ["id"], properties: { id: { type: "string" } } }
		const writeApi = (webhooks: Schema.JsonObject, schema = envelope) =>
			writeFile(
				join(root, "openapi.json"),
				JSON.stringify({
					paths: { event: { post } },
					webhooks,
					components: { schemas: { Envelope: schema } },
				}),
			)
		await writeApi({
			...collision,
			event: { post },
			referenced: { $ref: "#/components/pathItems/Delivery" },
		})
		const before = await collectContract(root, sdk)
		expect(Object.keys(before.entries)).toEqual(
			expect.arrayContaining([
				"HTTP POST event",
				"HTTP webhook operation POST event",
				"HTTP webhook path $ref referenced",
				"HTTP webhook operation POST parameters",
				"HTTP webhook path parameters POST",
				"HTTP component schemas/Envelope",
			]),
		)
		const diff = async (webhooks: Schema.JsonObject, schema = envelope) => {
			await writeApi(
				Object.fromEntries([
					["referenced", { $ref: "#/components/pathItems/Delivery" }],
					...Object.entries(collision),
					...Object.entries(webhooks),
				]),
				schema,
			)
			return diffContract(before, await collectContract(root, sdk))
		}
		for (const change of [
			{ parameters: [{ ...header, required: false }] },
			{ parameters: [{ ...header, name: "different-id" }] },
			{
				requestBody: {
					content: { "application/json": { schema: { $ref: "#/components/schemas/Other" } } },
				},
			},
			{ responses: { "202": { description: "Processed" } } },
		]) {
			expect(await diff({ event: { post: { ...post, ...change } } })).toEqual([
				"~ HTTP webhook operation POST event",
			])
		}
		expect(
			await diff({
				event: { post },
				parameters: { post: { responses: { "201": response("string") } } },
			}),
		).toEqual(["~ HTTP webhook operation POST parameters"])
		expect(
			await diff({
				event: { post },
				parameters: { post: { responses: { "200": response("integer") } } },
			}),
		).toEqual(["~ HTTP webhook operation POST parameters"])
		expect(
			await diff({
				event: { post },
				parameters: { post: { responses: { "200": response("string", "Documentation only") } } },
			}),
		).toEqual([])
		const inline = (required: string) => ({
			requestBody: {
				content: {
					"application/json": {
						schema: {
							type: "object",
							properties: {
								description: { type: "string" },
								id: { type: "string" },
								date: { type: "string" },
							},
							dependentRequired: { description: [required] },
							dependentSchemas: { description: { required: [required] } },
						},
					},
				},
			},
			responses: post.responses,
		})
		await writeApi({ event: { post: inline("id") } })
		const dependencies = await collectContract(root, sdk)
		await writeApi({ event: { post: inline("date") } })
		expect(diffContract(dependencies, await collectContract(root, sdk))).toEqual([
			"~ HTTP webhook operation POST event",
		])
		expect(await diff({ event: { get: post, post } })).toEqual([
			"+ HTTP webhook operation GET event",
		])
		expect(await diff({ event: {} })).toEqual(["- HTTP webhook operation POST event"])
		expect(
			await diff({
				event: {
					summary: "A delivery",
					post: {
						responses: { "204": { description: "Accepted" } },
						requestBody: post.requestBody,
						parameters: post.parameters,
					},
				},
			}),
		).toEqual([])
		expect(await diff({ event: { post } }, { ...envelope, required: [] })).toEqual([
			"~ HTTP component schemas/Envelope",
		])
	}))

it("detects inbound contract dictionaries without measuring their documentation", () =>
	withInputs(async (root, sdk) => {
		const stream = (encoding: string) => ({
			"application/octet-stream": { "x-effect-stream": { encoding } },
		})
		const response = (type = "string", trace = "string", description = "Order response") => ({
			description,
			content: stream("uint8array"),
			headers: {
				description: { description, schema: { type, description } },
				"X-Trace": { schema: { type: trace } },
			},
		})
		const order = {
			type: "object",
			properties: {
				description: { type: "string" },
				id: { type: "string" },
				date: { type: "string" },
			},
			dependentRequired: { description: ["id"] },
			dependentSchemas: { description: { required: ["id"] } },
		}
		const writeApi = async (
			inline: Schema.JsonObject = response(),
			reusable: Schema.JsonObject = response(),
			schema: Schema.JsonObject = order,
			outbound = inline,
		) => {
			const operation = { responses: { "200": inline } }
			await writeFile(
				join(root, "openapi.json"),
				JSON.stringify({
					openapi: "3.1.0",
					paths: {
						"/orders": {
							get: operation,
							head: { responses: { "200": { $ref: "#/components/responses/Order" } } },
						},
					},
					webhooks: { order: { post: { responses: { "200": outbound } } } },
					components: {
						responses: { Order: reusable },
						schemas: { Order: schema },
					},
				}),
			)
			return collectContract(root, sdk)
		}
		const before = await writeApi()
		const inlineLabels = ["~ HTTP GET /orders", "~ HTTP webhook operation POST order"]
		expect.soft(diffContract(before, await writeApi(response("integer")))).toEqual(inlineLabels)
		expect(diffContract(before, await writeApi(response("string", "integer")))).toEqual(
			inlineLabels,
		)
		expect
			.soft(diffContract(before, await writeApi(response(), response("integer"))))
			.toEqual(["~ HTTP component responses/Order"])
		expect(
			diffContract(
				before,
				await writeApi(
					response("string", "string", "New inline copy"),
					response("string", "string", "New reusable copy"),
				),
			),
		).toEqual([])
		const writeInline = (schema: Schema.JsonObject) =>
			writeApi(
				{ ...response(), content: { "application/json": { schema } } },
				response(),
				order,
				response(),
			)
		const inlineBefore = await writeInline(order)
		for (const changed of [
			{ ...order, dependentRequired: { description: ["date"] } },
			{ ...order, dependentSchemas: { description: { required: ["date"] } } },
			{ ...order, properties: { ...order.properties, id: { type: "integer" } } },
		]) {
			expect
				.soft(diffContract(before, await writeApi(response(), response(), changed)))
				.toEqual(["~ HTTP component schemas/Order"])
			expect(diffContract(inlineBefore, await writeInline(changed))).toEqual(["~ HTTP GET /orders"])
		}
		expect(diffContract(before, await writeApi({ ...response(), content: stream("sse") }))).toEqual(
			inlineLabels,
		)
		const link = (parameter: string, body: string) =>
			writeApi({
				...response(),
				links: {
					next: {
						operationId: "getOrder",
						parameters: { description: { description: parameter } },
						requestBody: { description: body },
					},
				},
			})
		const linked = await link("before", "before")
		expect(diffContract(linked, await link("after", "before"))).toEqual(inlineLabels)
		expect(diffContract(linked, await link("before", "after"))).toEqual(inlineLabels)
		for (const keyword of ["const", "default", "enum"]) {
			const literal = (description: string) => {
				const data = { headers: { description } }
				const original = response()
				return writeApi({
					...original,
					headers: {
						...original.headers,
						description: {
							...original.headers.description,
							schema: {
								...original.headers.description.schema,
								[keyword]: keyword === "enum" ? [data] : data,
							},
						},
					},
				})
			}
			expect(diffContract(await literal("before"), await literal("after"))).toEqual(inlineLabels)
		}
	}))

it("preserves literal parameters in a reusable OpenAPI link", () =>
	withInputs(async (root, sdk) => {
		const snapshot = async (value: string, description: string) => {
			await writeFile(
				join(root, "openapi.json"),
				JSON.stringify({
					components: {
						links: {
							Next: {
								operationId: "getOrder",
								description,
								parameters: { description: { description: value } },
							},
						},
					},
				}),
			)
			return collectContract(root, sdk)
		}
		const before = await snapshot("before", "Original copy")
		expect(diffContract(before, await snapshot("after", "Original copy"))).toEqual([
			"~ HTTP component links/Next",
		])
		expect(diffContract(before, await snapshot("before", "New copy"))).toEqual([])
	}))

it("tracks Node export condition and fallback order while sorting independent subpaths", () =>
	withInputs(async (root, sdk) => {
		const packageDir = join(root, "node_modules", "fixture-sdk")
		await mkdir(packageDir, { recursive: true })
		await Promise.all([
			writeFile(join(packageDir, "first.js"), 'export default "first"'),
			writeFile(join(packageDir, "second.js"), 'export default "second"'),
		])
		const shape = async (exports: Schema.JsonObject) => {
			const manifest = JSON.stringify({ name: "fixture-sdk", type: "module", exports })
			await Promise.all([
				writeFile(join(packageDir, "package.json"), manifest),
				writeFile(join(sdk, "package.json"), manifest),
			])
			return collectContract(root, sdk)
		}
		const load = (subpath: string) =>
			execFileSync(
				"node",
				[
					"--input-type=module",
					"-e",
					`process.stdout.write((await import(${JSON.stringify("fixture-sdk" + subpath)})).default)`,
				],
				{ cwd: root, encoding: "utf8", timeout: 10_000 },
			)
		const first = "./first.js"
		const second = "./second.js"
		const targets = {
			".": { node: first, default: second },
			"./nested": { node: { import: first, default: second }, default: second },
			"./array": [first, second],
			"./exact": second,
			"./*": first,
			"./blocked": null,
		}
		const before = await shape(targets)
		expect([load(""), load("/nested"), load("/array"), load("/exact"), load("/matched")]).toEqual([
			"first",
			"first",
			"first",
			"second",
			"first",
		])
		for (const [field, subpath, reordered] of [
			[".", "", { default: second, node: first }],
			["./nested", "/nested", { node: { default: second, import: first }, default: second }],
			["./array", "/array", [second, first]],
		] as const) {
			expect(diffContract(before, await shape({ ...targets, [field]: reordered }))).toEqual([
				"~ SDK exports",
			])
			expect(load(subpath)).toBe("second")
		}
		const reversed = await shape(Object.fromEntries(Object.entries(targets).toReversed()))
		expect(diffContract(before, reversed)).toEqual([])
		expect([load("/exact"), load("/matched")]).toEqual(["second", "first"])
	}))
