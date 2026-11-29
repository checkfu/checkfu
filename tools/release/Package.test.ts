import { execFile, execFileSync } from "node:child_process"
import { once } from "node:events"
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { packTar } from "modern-tar"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"
import { makeTestServer, TEST_API_KEY } from "../../apps/mcp/test/helpers/McpHarness.ts"
import {
	BUILD_CREDENTIAL_SENTINEL,
	integrityOf,
	qualifiedPackages,
	repoRoot,
	stageVerificationPackages,
} from "./Build.ts"
import { fetchReleasedClients, releasedClients } from "./ReleasedClients.ts"
import { Checkfu } from "@checkfu/sdk"
import { integrationExamples } from "../../apps/app/src/integration-examples.ts"

const decodeResourceId = Schema.decodeSync(
	Schema.fromJsonString(Schema.Struct({ id: Schema.String })),
)
const decodeCoverage = Schema.decodeSync(
	Schema.fromJsonString(Schema.Struct({ commands: Schema.Array(Schema.String) })),
)
const decodePublication = Schema.decodeUnknownSync(
	Schema.Struct({
		publication: Schema.NullOr(Schema.Struct({ address: Schema.String })),
	}),
)
const execute = promisify(execFile)
const consumerNode = process.env["CHECKFU_TEST_NODE"] ?? process.execPath
let scratch: string
let consumer: string
let cli: string
let cliVersion: string
let sdkVersion: string
let recordPath: string
let recordIntegrity: string
const env = (extra: Readonly<Record<string, string>> = {}) => ({
	...Object.fromEntries(
		Object.entries(process.env).filter(
			([key]) =>
				!key.startsWith("CHECKFU_") && !["NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS"].includes(key),
		),
	),
	PATH: [dirname(consumerNode), "/usr/bin", "/bin"].join(process.platform === "win32" ? ";" : ":"),
	...extra,
})

const installTarballs = (directory: string, tarballs: ReadonlyArray<string>) =>
	execFileSync(
		"npm",
		["install", "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund", ...tarballs],
		{ cwd: directory, stdio: "pipe", timeout: 60_000 },
	)

const revokeDocumentedAddress = async (
	apiFetch: (request: Request) => Promise<Response>,
	request: Request,
	replace: boolean,
) => {
	const route = new URL(request.url)
	const artifact = new URL(route.pathname.replace(/\/publication$/u, ""), route)
	const headers = { authorization: `Bearer ${TEST_API_KEY}`, "content-type": "application/json" }
	const current = async () => {
		const response = await apiFetch(new Request(artifact, { headers }))
		expect(response.status).toBe(200)
		return decodePublication(await response.json()).publication
	}
	const original = await current()
	if (original === null) {
		throw new Error("The example did not publish an address.")
	}
	if (replace) {
		const publication = new URL(route.pathname, route)
		const removed = await apiFetch(new Request(publication, { method: "DELETE", headers }))
		expect(removed.status).toBe(200)
		await removed.body?.cancel()
		const published = await apiFetch(
			new Request(publication, { method: "POST", headers, body: "{}" }),
		)
		expect(published.status).toBe(200)
		await published.body?.cancel()
	}
	const before = await current()
	const result = await apiFetch(request)
	return {
		result,
		revocation: {
			original,
			before,
			after: await current(),
			query: [...route.searchParams],
			status: result.status,
		},
	}
}

beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), "checkfu-npm-contract-"))
	consumer = join(scratch, "consumer")
	await mkdir(consumer)
	await writeFile(
		join(consumer, "package.json"),
		'{"name":"checkfu-package-user","private":true,"type":"module"}',
	)
	const { candidate, packages, paths } = await stageVerificationPackages(join(scratch, "packages"))
	recordPath = candidate.recordPath
	recordIntegrity = candidate.integrity
	cliVersion = packages[0].metadata.version
	sdkVersion = packages[1].metadata.version
	installTarballs(consumer, paths)
	cli = join(consumer, "node_modules", "checkfu", "bin", "checkfu.mjs")
	await copyFile(
		fileURLToPath(new URL("fixtures/Types.ts", import.meta.url)),
		join(consumer, "Types.ts"),
	)
	await copyFile(
		fileURLToPath(new URL("fixtures/Consumer.mjs", import.meta.url)),
		join(consumer, "Consumer.mjs"),
	)
	await copyFile(
		fileURLToPath(new URL("fixtures/Cli.mjs", import.meta.url)),
		join(consumer, "Cli.mjs"),
	)
	await copyFile(
		fileURLToPath(new URL("fixtures/ReleasedTypes.ts", import.meta.url)),
		join(consumer, "ReleasedTypes.ts"),
	)
	await writeFile(
		join(consumer, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: {
				strict: true,
				noEmit: true,
				module: "NodeNext",
				moduleResolution: "NodeNext",
				target: "ES2022",
				lib: ["ES2024", "DOM"],
				types: [],
				skipLibCheck: false,
			},
			include: ["Types.ts", "ReleasedTypes.ts"],
		}),
	)
}, 120_000)

afterAll(async () => {
	if (scratch !== undefined) {
		await rm(scratch, { recursive: true, force: true })
	}
})

beforeEach(({ task }) => {
	Object.assign(task.meta, { candidateIntegrity: recordIntegrity })
})

it(
	"deploys the server from the exact source revision recorded for the installed CLI",
	{ timeout: 20_000, tags: ["acceptance", "deployment-source"] },
	async () => {
		const { commit } = Schema.decodeSync(
			Schema.fromJsonString(Schema.Struct({ commit: Schema.String })),
		)(await readFile(recordPath, "utf8"))
		const config = join(scratch, "deploy-source")
		const intercept = new URL(
			`data:text/javascript,${encodeURIComponent(`
			globalThis.fetch = async (url) => {
				process.stderr.write(String(url) + "\\n")
				return new Response(null, { status: 503 })
			}
		`)}`,
		)
		const deploy = (...args: Array<string>) =>
			execute(consumerNode, ["--import", intercept.href, cli, "deploy", ...args], {
				cwd: consumer,
				env: env({ CHECKFU_CONFIG_DIR: config, CHECKFU_DEPLOY_REVISION: "b".repeat(40) }),
				timeout: 15_000,
			})
		await expect(deploy()).rejects.toMatchObject({
			code: 2,
			stderr: expect.stringContaining("checkfu deploy --yes"),
		})
		await expect(stat(config)).rejects.toMatchObject({ code: "ENOENT" })
		const result = deploy("--yes")
		await expect(result).rejects.toMatchObject({
			stderr: expect.stringContaining(
				`https://codeload.github.com/checkfu/checkfu/tar.gz/${commit}`,
			),
		})
		await expect(result).rejects.toMatchObject({
			stderr: expect.not.stringContaining("commits/main"),
		})
	},
)

it.skipIf(
	(process.platform !== "linux" && process.platform !== "darwin") ||
		(process.arch !== "arm64" && process.arch !== "x64"),
)(
	"checks the current managed deployment protocol before preparing the runtime",
	{ timeout: 30_000, tags: ["acceptance", "managed-launcher-protocol"] },
	async () => {
		const { commit } = Schema.decodeSync(
			Schema.fromJsonString(Schema.Struct({ commit: Schema.String })),
		)(await readFile(recordPath, "utf8"))
		const manifest = Schema.decodeSync(
			Schema.fromJsonString(
				Schema.Struct({
					protocol: Schema.Int,
					runtime: Schema.Struct({
						version: Schema.String,
						targets: Schema.Record(
							Schema.String,
							Schema.Struct({ url: Schema.String, integrity: Schema.String }),
						),
					}),
				}),
			),
		)(await readFile(join(repoRoot, "checkfu.deployment.json"), "utf8"))
		const runtimeUrls = new Set(Object.values(manifest.runtime.targets).map(({ url }) => url))
		const requestsRuntime = (stderr: string) =>
			stderr.split("\n").some((line) => runtimeUrls.has(line))
		const sourceUrl = `https://codeload.github.com/checkfu/checkfu/tar.gz/${commit}`
		const deploy = async (protocol: number) => {
			const body = JSON.stringify({ ...manifest, protocol })
			const archive = gzipSync(
				await packTar([
					{
						header: {
							name: "source/checkfu.deployment.json",
							type: "file",
							size: Buffer.byteLength(body),
						},
						body,
					},
				]),
			).toString("base64")
			const module = new URL(
				`data:text/javascript,${encodeURIComponent(`
				globalThis.fetch = async (url) => {
					process.stderr.write(String(url) + "\\n")
					return String(url) === ${JSON.stringify(sourceUrl)}
						? new Response(Buffer.from(${JSON.stringify(archive)}, "base64"))
						: new Response(null, { status: 503 })
				}
			`)}`,
			)
			return execute(
				consumerNode,
				["--import", module.href, cli, "deploy", "--yes", "--stage", "qualification"],
				{
					cwd: consumer,
					env: env({ CHECKFU_CONFIG_DIR: join(scratch, `protocol-${protocol}`) }),
					timeout: 15_000,
				},
			)
		}
		const rejected = Schema.decodeUnknownSync(
			Schema.Struct({ code: Schema.Int, stderr: Schema.String }),
		)
		const mismatched = await deploy(1).catch(rejected)
		expect(mismatched).toMatchObject({
			code: 2,
			stderr: expect.stringContaining("different deployment protocols"),
		})
		expect(requestsRuntime(mismatched.stderr)).toBe(false)
		const matched = await deploy(manifest.protocol).catch(rejected)
		expect(requestsRuntime(matched.stderr)).toBe(true)
	},
)

it(
	"installs independently of the checkout and exposes working JavaScript and TypeScript entry points",
	{ timeout: 45_000, tags: ["acceptance", "installed-entrypoints"] },
	async () => {
		expect(await readFile(cli, "utf8")).not.toContain(BUILD_CREDENTIAL_SENTINEL)
		expect((await lstat(join(consumer, "node_modules", "@checkfu", "sdk"))).isSymbolicLink()).toBe(
			false,
		)
		const sdk = Schema.decodeSync(
			Schema.fromJsonString(
				Schema.Struct({
					version: Schema.String,
					dependencies: Schema.Record(Schema.String, Schema.String),
					engines: Schema.Struct({ node: Schema.String }),
					exports: Schema.Record(
						Schema.String,
						Schema.Struct({ types: Schema.String, default: Schema.String }),
					),
				}),
			),
		)(await readFile(join(consumer, "node_modules", "@checkfu", "sdk", "package.json"), "utf8"))
		expect(sdk.version).toBe(sdkVersion)
		expect(sdk.engines.node).toBe(">=22.0.0")
		expect(Object.keys(sdk.exports)).toEqual(
			expect.arrayContaining([
				".",
				"./effect",
				"./Api",
				"./MachineCredentialEnv",
				"./CustomHarness",
			]),
		)
		expect(Object.keys(sdk.exports).some((key) => key.includes("*"))).toBe(false)
		const cliManifest = Schema.decodeSync(
			Schema.fromJsonString(Schema.Struct({ engines: Schema.Struct({ node: Schema.String }) })),
		)(await readFile(join(consumer, "node_modules", "checkfu", "package.json"), "utf8"))
		expect(cliManifest.engines.node).toBe(">=22.0.0")
		expect(
			Object.values(sdk.dependencies).some((value) => /^(workspace|catalog|file):/.test(value)),
		).toBe(false)
		execFileSync(
			"bun",
			[
				"x",
				"effect-tsgo",
				"tsc",
				"--exactOptionalPropertyTypes",
				"-p",
				join(consumer, "tsconfig.json"),
			],
			{
				cwd: repoRoot,
				stdio: "inherit",
				timeout: 30_000,
			},
		)
		await execute(
			consumerNode,
			[
				"--input-type=module",
				"--eval",
				`import { MACHINE_ENV_NAME, isReservedMachineEnv } from "@checkfu/sdk/MachineCredentialEnv"
if (!MACHINE_ENV_NAME.test("DEPLOY_TOKEN") || !isReservedMachineEnv("PATH")) {
	throw new Error("The installed machine credential environment rules did not load.")
}`,
			],
			{ cwd: consumer, env: env(), timeout: 10_000 },
		)
		await execute(
			consumerNode,
			[
				"--input-type=module",
				"--eval",
				`import assert from "node:assert/strict"
import { CustomHarnessRequest, CustomHarnessResponse } from "@checkfu/sdk/CustomHarness"
import { decodeUnknownSync } from "effect/Schema"

const request = {
	version: 1,
	session_id: "sess_first",
	operation_id: "turn:1",
	step: 1,
	model: "example-model",
	system: null,
	input: "Save the report.",
	history: [],
	tools: [],
	tool_results: [],
}
const decodeRequest = decodeUnknownSync(CustomHarnessRequest)
assert.deepEqual(decodeRequest(request), request)
const otherSession = { ...request, session_id: "sess_second" }
assert.deepEqual(decodeRequest(otherSession), otherSession)
const decodeResponse = decodeUnknownSync(CustomHarnessResponse)
const reply = { version: 1, type: "reply", text: "Saved." }
const call = { version: 1, type: "tool_call", id: "save", name: "write", arguments: {} }
assert.deepEqual(decodeResponse(reply), reply)
assert.deepEqual(decodeResponse(call), call)`,
			],
			{ cwd: consumer, env: env(), timeout: 10_000 },
		)
		const { stdout } = await execute(join(consumer, "node_modules/.bin/checkfu"), ["--version"], {
			cwd: consumer,
			env: env(),
			timeout: 10_000,
		})
		expect(stdout.trim()).toBe(`checkfu v${cliVersion}`)
	},
)

it(
	"refuses candidates whose bytes, names, or versions disagree with the record",
	{ timeout: 30_000, tags: ["acceptance", "package-integrity"] },
	async () => {
		const { commit } = Schema.decodeSync(
			Schema.fromJsonString(Schema.Struct({ commit: Schema.String })),
		)(await readFile(recordPath, "utf8"))
		const [cli, sdk] = await qualifiedPackages(recordPath, recordIntegrity)
		const altered = join(scratch, "altered")
		await mkdir(altered)
		const alteredRecord = join(altered, "candidates.json")
		const writeRecord = (packages = [cli.metadata, sdk.metadata], source = commit) =>
			writeFile(alteredRecord, JSON.stringify({ commit: source, packages }))
		await writeRecord()
		const pinned = integrityOf(await readFile(alteredRecord))
		await expect(qualifiedPackages(alteredRecord, pinned)).rejects.toMatchObject({ code: "ENOENT" })
		await writeFile(join(altered, cli.metadata.filename), cli.bytes)
		await writeFile(join(altered, sdk.metadata.filename), sdk.bytes)
		await expect(qualifiedPackages(alteredRecord, pinned)).resolves.toHaveLength(2)
		await writeRecord(undefined, "0000000000000000000000000000000000000000")
		const foreignIntegrity = integrityOf(await readFile(alteredRecord))
		await expect(qualifiedPackages(alteredRecord, foreignIntegrity)).rejects.toThrow(
			"The candidate source commit differs from this checkout.",
		)
		await writeRecord()

		const replacement = Uint8Array.from(cli.bytes)
		replacement[4] = (replacement[4] ?? 0) ^ 1
		await writeFile(join(altered, cli.metadata.filename), replacement)
		await writeRecord([{ ...cli.metadata, integrity: integrityOf(replacement) }, sdk.metadata])
		await expect(qualifiedPackages(alteredRecord)).resolves.toHaveLength(2)
		await expect(qualifiedPackages(alteredRecord, pinned)).rejects.toThrow(
			"The candidate record changed during qualification.",
		)
		await writeRecord()
		await writeFile(join(altered, cli.metadata.filename), sdk.bytes)
		await expect(qualifiedPackages(alteredRecord)).rejects.toThrow("Integrity mismatch")
		const modified = Uint8Array.from(cli.bytes)
		modified[0] = 0
		await writeFile(join(altered, cli.metadata.filename), modified)
		await expect(qualifiedPackages(alteredRecord)).rejects.toThrow("Integrity mismatch")
		const changed = { ...cli.metadata, filename: "checkfu-0.0.999.tgz", version: "0.0.999" }
		await writeFile(join(altered, changed.filename), cli.bytes)
		await writeRecord([changed, sdk.metadata])
		await expect(qualifiedPackages(alteredRecord)).rejects.toThrow("Package identity mismatch")
		await writeRecord([sdk.metadata, cli.metadata])
		await expect(qualifiedPackages(alteredRecord)).rejects.toThrow("unambiguous checkfu tarball")
		const originals = await qualifiedPackages(recordPath, recordIntegrity)
		expect(originals.map(({ metadata }) => metadata)).toEqual([cli.metadata, sdk.metadata])
	},
)

const withTestApi = (
	use: (url: string) => Promise<void>,
	forward?: (
		request: Request,
		apiFetch: (request: Request) => Promise<Response>,
	) => Promise<Response>,
) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const api = yield* makeTestServer
			const listener = createServer((request, response) => {
				const abort = new AbortController()
				response.on("close", () => abort.abort())
				const dispatch = async () => {
					const chunks: Array<Buffer> = []
					for await (const chunk of request) {
						chunks.push(Buffer.from(chunk))
					}
					const headers = new Headers()
					for (const [key, value] of Object.entries(request.headers)) {
						if (value !== undefined) {
							headers.set(key, Array.isArray(value) ? value.join(", ") : value)
						}
					}
					const forwarded = new Request(`http://127.0.0.1${request.url}`, {
						method: request.method ?? "GET",
						headers,
						signal: abort.signal,
						...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
					})
					const result = await (forward === undefined
						? api.apiFetch(forwarded)
						: forward(forwarded, api.apiFetch))
					response.writeHead(result.status, Object.fromEntries(result.headers))
					response.flushHeaders()
					const reader = result.body?.getReader()
					if (reader !== undefined) {
						for (;;) {
							const next = await reader.read()
							if (next.done) {
								break
							}
							response.write(next.value)
						}
					}
					response.end()
				}
				void dispatch().catch((error: unknown) =>
					response.destroy(error instanceof Error ? error : new Error(String(error))),
				)
			})
			yield* Effect.promise(async () => {
				listener.listen(0, "127.0.0.1")
				await once(listener, "listening")
			})
			yield* Effect.addFinalizer(() =>
				Effect.promise(async () => {
					listener.closeAllConnections()
					await new Promise<void>((resolve, reject) => {
						listener.close((error) => {
							if (error) {
								reject(error)
							} else {
								resolve()
							}
						})
					})
				}),
			)
			const address = listener.address()
			if (address === null || typeof address === "string") {
				throw new Error("No HTTP listener")
			}
			const url = `http://127.0.0.1:${address.port}`
			yield* Effect.promise(() => use(url))
		}).pipe(Effect.scoped),
	)

it(
	"preserves ranges and conditional responses through both installed SDK clients",
	{ timeout: 30_000, tags: ["acceptance", "installed-file-downloads"] },
	async () => {
		const fixture = join(consumer, "FileDownloads.mjs")
		await copyFile(fileURLToPath(new URL("fixtures/FileDownloads.mjs", import.meta.url)), fixture)
		await withTestApi(async (url) => {
			await execute(consumerNode, [fixture, url, TEST_API_KEY], {
				cwd: consumer,
				env: env(),
				timeout: 20_000,
			})
		})
	},
)

const runIntegrationExamples = async (
	directory: string,
	input: Parameters<typeof integrationExamples>[0],
) => {
	const examples = integrationExamples(input)
	const script = join(directory, "start.mjs")
	await writeFile(script, examples.TypeScript)
	const options = {
		cwd: directory,
		env: env({
			CHECKFU_API_KEY: TEST_API_KEY,
			CHECKFU_CONFIG_DIR: join(directory, "example-config"),
			PATH: [
				join(directory, "node_modules", ".bin"),
				dirname(consumerNode),
				"/usr/bin",
				"/bin",
			].join(":"),
		}),
		timeout: 20_000,
	}
	const sdk = await execute(consumerNode, [script], options)
	const ids = [sdk.stdout.trim()]
	for (const language of ["HTTP", "CLI"] as const) {
		const child = execute("/bin/sh", [], options)
		child.child.stdin?.end(examples[language])
		ids.push(decodeResourceId((await child).stdout).id)
	}
	return ids
}

it(
	"runs the generated dashboard examples with installed SDK, CLI, and curl and preserves the task and agent pin",
	{ timeout: 60_000, tags: ["acceptance", "runnable-integration-examples"] },
	async ({ task }) => {
		Object.assign(task.meta, {
			candidateRecord: JSON.parse(await readFile(recordPath, "utf8")),
		})
		await withTestApi(async (url) => {
			const observer = new Checkfu({
				baseUrl: url,
				apiKey: TEST_API_KEY,
				allowInsecureHttp: true,
			})
			try {
				const model = (await observer.models.list({ limit: 1 })).data[0]
				if (model === undefined) {
					throw new Error("The fixture has no model")
				}
				const agent = await observer.waitForPending(
					await observer.agents.create({ name: "Source reviewer", model: model.id }),
				)
				const environment = await observer.waitForPending(
					await observer.environments.create({ name: "Example workspace" }),
				)
				await observer.agents.update(agent.id, { version: 1, system: "Newer instructions" })
				const injected = join(scratch, "EXAMPLE_SHELL_INJECTION")
				const message = `  Read O'Brien's "source"; café 🧪\n$(touch '${injected}') \`echo expanded\` $CHECKFU_API_KEY\n</script>  `
				const ids = await runIntegrationExamples(consumer, {
					baseUrl: url + "/v1/",
					agentId: agent.id,
					version: 1,
					environmentId: environment.id,
					task: message,
				})
				for (const id of ids) {
					const session = await observer.sessions.retrieve(id)
					expect(session.agent).toMatchObject({ id: agent.id, version: 1 })
					expect(session.environment_id).toBe(environment.id)
					const messages = await observer.sessions.events.list(id, {
						order: "asc",
						types: ["user.message"],
					})
					expect(messages.data).toHaveLength(1)
					expect(messages.data[0]).toMatchObject({ content: [{ type: "text", text: message }] })
					await observer.sessions.archive(id)
				}
				expect(new Set(ids).size).toBe(3)
				await expect(readFile(injected)).rejects.toMatchObject({ code: "ENOENT" })
				const guide = await readFile(join(repoRoot, "apps/docs/quickstart.mdx"), "utf8")
				const example = /^[ \t]*```ts quickstart\.mts\r?\n([\s\S]*?)\r?\n[ \t]*```/mu.exec(
					guide,
				)?.[1]
				if (example === undefined) {
					throw new Error("Missing the TypeScript Quickstart example.")
				}
				const script = join(consumer, "quickstart.mts")
				const connection = join(scratch, "selected connection.json")
				await writeFile(script, example)
				await writeFile(connection, JSON.stringify({ url, api_key: TEST_API_KEY }), { mode: 0o600 })
				const quickstart = await execute(
					consumerNode,
					[fileURLToPath(import.meta.resolve("tsx/cli")), script],
					{
						cwd: consumer,
						env: env({
							CHECKFU_CONNECTION_FILE: connection,
							CHECKFU_BASE_URL: "http://127.0.0.1:1",
							CHECKFU_API_KEY: "unused-fixture",
							CHECKFU_MODEL_ID: model.id,
						}),
						timeout: 20_000,
					},
				)
				expect(quickstart.stdout.trim()).toBe("Echo: Write a short status report.")
			} finally {
				await observer.close()
			}
		})
	},
)

it(
	"drives installed CLI login and CRUD, and installed Promise/Effect SDK retry, history, errors and event streams against the domain backend",
	{ timeout: 120_000, tags: ["acceptance", "installed-journeys"] },
	async ({ task }) => {
		const guide = await readFile(join(repoRoot, "apps/docs/guides/publish-an-artifact.mdx"), "utf8")
		expect(guide).toContain(
			'checkfu artifacts:versions link --artifact-id "$ARTIFACT_ID" --at-version 2',
		)
		Object.assign(task.meta, {
			candidateRecord: JSON.parse(await readFile(recordPath, "utf8")),
		})
		const dashboardRequests: Array<{ method: string; path: string; body: unknown }> = []
		let trackDashboard = false
		let publicationCase: { readonly replace: boolean } | undefined
		const revocations: Array<Awaited<ReturnType<typeof revokeDocumentedAddress>>["revocation"]> = []
		const exercise = async (url: string) => {
			const config = join(scratch, "config")
			const hostile = join(scratch, "hostile")
			await mkdir(hostile)
			await writeFile(
				join(hostile, ".env"),
				"CHECKFU_API_KEY=planted\nCHECKFU_BASE_URL=https://planted.invalid\n",
			)
			await writeFile(join(hostile, "bunfig.toml"), 'preload = ["./preload.js"]')
			await writeFile(
				join(hostile, "preload.js"),
				'require("node:fs").writeFileSync("PRELOAD_RAN", "yes")',
			)
			const run = (args: ReadonlyArray<string>, extra = {}, stdin = "") => {
				const child = execute(consumerNode, [cli, ...args], {
					cwd: hostile,
					env: env({ CHECKFU_CONFIG_DIR: config, ...extra }),
					timeout: 20_000,
				})
				child.child.stdin?.end(stdin)
				return child
			}
			await expect(run(["agents", "list"])).rejects.toMatchObject({
				code: 2,
				stderr: expect.stringContaining("Missing CHECKFU_API_KEY"),
			})
			await expect(
				run(["--base-url", url, "login"], { CHECKFU_API_KEY: "invalid" }),
			).rejects.toMatchObject({ code: 6 })
			await expect(readFile(join(config, "config.json"))).rejects.toMatchObject({
				code: "ENOENT",
			})
			const logged = await run(["--base-url", url, "login"], { CHECKFU_API_KEY: TEST_API_KEY })
			expect(logged.stderr).toContain("Connected to")
			expect(logged.stderr).not.toContain(TEST_API_KEY)
			if (process.platform !== "win32") {
				expect((await stat(join(config, "config.json"))).mode & 0o777).toBe(0o600)
			}
			const created = await run([
				"--format",
				"json",
				"agents",
				"create",
				"--name",
				"Installed CLI",
				"--model",
				"gpt-4o-mini",
			])
			const agent = decodeResourceId(created.stdout)
			const read = await run(["--format", "json", "agents", "retrieve", "--agent-id", agent.id])
			expect(JSON.parse(read.stdout)).toMatchObject({
				id: agent.id,
				name: "Installed CLI",
				version: 1,
			})
			const environment = decodeResourceId(
				(await run(["--format", "json", "environments", "create", "--name", "CLI pipes"])).stdout,
			)
			const session = decodeResourceId(
				(
					await run([
						"--format",
						"json",
						"sessions",
						"create",
						"--agent",
						agent.id,
						"--environment-id",
						environment.id,
					])
				).stdout,
			)
			const connected = await run(
				["sessions", "connect", session.id],
				{},
				"First piped message\nLast message without newline",
			)
			expect(connected.stdout).toContain("Echo: First piped message")
			expect(connected.stdout.trim().endsWith("Last message without newline")).toBe(true)
			await run(["sessions", "archive", "--session-id", session.id])
			const sdk = await execute(
				consumerNode,
				[join(consumer, "Consumer.mjs"), url, TEST_API_KEY, agent.id, session.id],
				{ cwd: consumer, env: env(), timeout: 30_000 },
			)
			expect(JSON.parse(sdk.stdout)).toMatchObject({ versions: [2, 1] })
			const dashboardExample = guide.split("```ts dashboard.mts\n")[1]?.split("\n```")[0]
			if (dashboardExample === undefined) {
				throw new Error("Expected a named dashboard.mts example.")
			}
			const dashboardProject = join(consumer, "dashboard-example")
			const templatePath = "packages/domain/src/Artifact/types/dashboard"
			const templateFiles = ["index.html", "artifact.json", "README.md"]
			const templateDirectory = join(dashboardProject, "checkfu", templatePath)
			await mkdir(templateDirectory, { recursive: true })
			await writeFile(
				join(dashboardProject, "package.json"),
				'{"name":"dashboard-example","private":true}',
			)
			for (const name of templateFiles) {
				await copyFile(join(repoRoot, templatePath, name), join(templateDirectory, name))
			}
			await writeFile(join(dashboardProject, "dashboard.mts"), dashboardExample)
			trackDashboard = true
			const dashboard = await execute(
				consumerNode,
				[fileURLToPath(import.meta.resolve("tsx/cli")), "dashboard.mts"],
				{
					cwd: dashboardProject,
					env: env({ CHECKFU_API_KEY: TEST_API_KEY, CHECKFU_BASE_URL: url }),
					timeout: 20_000,
				},
			).finally(() => {
				trackDashboard = false
			})
			expect(dashboard.stdout.trim()).toMatch(/^https?:\/\//u)
			expect(dashboardRequests).toHaveLength(5)
			expect(dashboardRequests[0]).toMatchObject({
				method: "POST",
				path: "/v1/artifacts",
				body: {
					name: "dashboard",
					files: templateFiles.map((path) => ({ path, content: expect.any(String) })),
				},
			})
			expect(dashboardRequests[1]).toMatchObject({
				method: "POST",
				path: "/v1/artifacts",
				body: {
					name: "Weekly numbers",
					made_from: { artifact_id: expect.stringMatching(/^art_/u), version: 1 },
				},
			})
			const dashboardPath = dashboardRequests[2]?.path.split("/data/")[0]
			expect(dashboardPath).toMatch(/^\/v1\/artifacts\/art_/u)
			expect(dashboardRequests.slice(2)).toEqual([
				{
					method: "PUT",
					path: `${dashboardPath}/data/numbers/title`,
					body: { data: "Weekly numbers" },
				},
				{
					method: "PUT",
					path: `${dashboardPath}/data/numbers/revenue`,
					body: { data: { label: "Revenue", value: 1200, unit: "USD" } },
				},
				{ method: "POST", path: `${dashboardPath}/publication`, body: { access: "read" } },
			])
			const publishExample = guide.split("```ts publish.mts\n")[1]?.split("\n```")[0]
			if (publishExample === undefined) {
				throw new Error("Expected a named publish.mts example.")
			}
			await writeFile(join(dashboardProject, "publish.mts"), publishExample)
			const runPublish = (replace: boolean) => {
				publicationCase = { replace }
				return execute(
					consumerNode,
					[fileURLToPath(import.meta.resolve("tsx/cli")), "publish.mts"],
					{
						cwd: dashboardProject,
						env: env({ CHECKFU_API_KEY: TEST_API_KEY, CHECKFU_BASE_URL: url }),
						timeout: 20_000,
					},
				).finally(() => {
					publicationCase = undefined
				})
			}
			expect((await runPublish(false)).stdout).toContain("\nunpublished\n")
			await expect(runPublish(true)).rejects.toMatchObject({ code: 1 })
			expect(revocations).toHaveLength(2)
			const [matching, stale] = revocations
			if (matching === undefined || stale === undefined) {
				throw new Error("Expected two revocation requests from the example.")
			}
			expect(matching).toMatchObject({
				query: [["if_current", matching.original.address]],
				before: matching.original,
				after: null,
				status: 200,
			})
			expect(stale.before?.address).toBeDefined()
			expect(stale.before?.address).not.toBe(stale.original.address)
			expect(stale).toMatchObject({
				query: [["if_current", stale.original.address]],
				after: stale.before,
				status: 409,
			})
			const journey = await execute(
				consumerNode,
				[join(consumer, "Cli.mjs"), cli, url, TEST_API_KEY, hostile],
				{
					cwd: hostile,
					env: env({ CHECKFU_CONFIG_DIR: config }),
					timeout: 90_000,
					maxBuffer: 4 * 1024 * 1024,
				},
			)
			const coverage = decodeCoverage(journey.stdout)
			const generated = [
				...(await readFile(join(repoRoot, "apps/cli/src/generated/Commands.ts"), "utf8")).matchAll(
					/cliLabel: "([^"]+)"/g,
				),
			].map((match) => match[1])
			expect(generated.filter((command) => !coverage.commands.includes(command ?? ""))).toEqual([])
			await expect(readFile(join(hostile, "PRELOAD_RAN"))).rejects.toMatchObject({
				code: "ENOENT",
			})
			await run(["logout"])
			await expect(run(["agents", "list"])).rejects.toMatchObject({ code: 2 })
		}
		const forward = async (request: Request, apiFetch: (request: Request) => Promise<Response>) => {
			const route = new URL(request.url)
			if (trackDashboard) {
				dashboardRequests.push({
					method: request.method,
					path: route.pathname,
					body: request.body === null ? undefined : await request.clone().json(),
				})
			}
			if (
				publicationCase === undefined ||
				request.method !== "DELETE" ||
				!route.pathname.endsWith("/publication")
			) {
				return apiFetch(request)
			}
			const { result, revocation } = await revokeDocumentedAddress(
				apiFetch,
				request,
				publicationCase.replace,
			)
			revocations.push(revocation)
			return result
		}
		await withTestApi(exercise, forward)
	},
)

it(
	"uses the released CLI and SDK against the candidate server",
	{ timeout: 120_000, tags: ["acceptance", "released-client-journey"] },
	async ({ task }) => {
		const previous = join(scratch, "released-clients")
		await mkdir(previous)
		await writeFile(
			join(previous, "package.json"),
			'{"name":"checkfu-released-client-user","private":true,"type":"module"}',
		)
		const tarballs = await fetchReleasedClients(join(previous, "artifacts"))
		installTarballs(previous, tarballs)
		await copyFile(join(consumer, "ReleasedTypes.ts"), join(previous, "ReleasedTypes.ts"))
		const configPath = join(previous, "tsconfig.json")
		await writeFile(
			configPath,
			JSON.stringify({
				extends: join(consumer, "tsconfig.json"),
				include: ["ReleasedTypes.ts"],
			}),
		)
		execFileSync("bun", ["x", "effect-tsgo", "tsc", "-p", configPath], {
			cwd: repoRoot,
			stdio: "inherit",
			timeout: 30_000,
		})
		const fixture = join(previous, "ReleasedConsumer.mjs")
		await copyFile(
			fileURLToPath(new URL("fixtures/ReleasedConsumer.mjs", import.meta.url)),
			fixture,
		)
		const releasedCli = join(previous, "node_modules", "checkfu", "bin", "checkfu.mjs")
		const config = join(previous, "config")
		const run = (executable: string, args: ReadonlyArray<string>) => {
			const child = execute(consumerNode, [executable, ...args], {
				cwd: previous,
				env: env({ CHECKFU_CONFIG_DIR: config, CHECKFU_API_KEY: TEST_API_KEY }),
				timeout: 20_000,
			})
			child.child.stdin?.end()
			return child
		}
		const { stdout: version } = await run(releasedCli, ["--version"])
		expect(version.trim()).toBe(`checkfu v${releasedClients[0].version}`)

		const probe = new URL(
			`data:text/javascript,${encodeURIComponent(`
				globalThis.fetch = async (input) => {
					process.stderr.write(String(input) + String.fromCharCode(10))
					return new Response(null, { status: 503 })
				}
			`)}`,
		)
		await expect(
			execute(consumerNode, ["--import", probe.href, releasedCli, "deploy", "--yes"], {
				cwd: previous,
				env: env({ CHECKFU_CONFIG_DIR: join(previous, "deploy-probe") }),
				timeout: 15_000,
			}),
		).rejects.toMatchObject({
			stderr: expect.stringContaining("https://api.github.com/repos/checkfu/checkfu/commits/main"),
		})

		await withTestApi(async (url) => {
			const models = await fetch(`${url}/v1/models?limit=1`, {
				headers: { authorization: `Bearer ${TEST_API_KEY}` },
			})
			expect(models.status).toBe(200)
			const firstModel = Schema.decodeSync(
				Schema.fromJsonString(
					Schema.Struct({
						data: Schema.NonEmptyArray(Schema.Struct({ id: Schema.String })),
					}),
				),
			)(await models.text()).data[0]
			const { stdout } = await run(releasedCli, [
				"--base-url",
				url,
				"--format",
				"json",
				"agents",
				"create",
				"--name",
				"Released CLI agent",
				"--model",
				firstModel.id,
			])
			const agent = decodeResourceId(stdout)
			const { stdout: result } = await run(fixture, [url, TEST_API_KEY, agent.id])
			const parsed = Schema.decodeSync(
				Schema.fromJsonString(
					Schema.Struct({
						agentId: Schema.String,
						sessionId: Schema.String,
						userEventId: Schema.String,
						vaultId: Schema.String,
						credentialId: Schema.String,
					}),
				),
			)(result)
			expect(parsed.agentId).toBe(agent.id)
			const { stdout: history } = await run(releasedCli, [
				"--base-url",
				url,
				"--format",
				"json",
				"sessions:events",
				"list",
				"--session-id",
				parsed.sessionId,
				"--type",
				"user.message",
			])
			expect(JSON.parse(history)).toMatchObject({
				data: [
					{
						id: parsed.userEventId,
						type: "user.message",
						content: [
							{ type: "text", text: "Released client" },
							{ type: "text", text: "message" },
						],
					},
				],
			})
			const { stdout: credentialOutput } = await run(releasedCli, [
				"--base-url",
				url,
				"--format",
				"json",
				"vaults:credentials",
				"retrieve",
				"--vault-id",
				parsed.vaultId,
				"--credential-id",
				parsed.credentialId,
			])
			const credential = Schema.decodeSync(
				Schema.fromJsonString(
					Schema.Struct({
						id: Schema.String,
						auth: Schema.Struct({
							type: Schema.Literal("static_bearer"),
							mcp_server_url: Schema.String,
						}),
						custody: Schema.Literal("erased"),
					}),
				),
			)(credentialOutput)
			expect(credential).toEqual({
				id: parsed.credentialId,
				auth: {
					type: "static_bearer",
					mcp_server_url: "https://mcp.example.test/connector?tenant=retained",
				},
				custody: "erased",
			})
			const observer = new Checkfu({ baseUrl: url, apiKey: TEST_API_KEY, allowInsecureHttp: true })
			try {
				const source = await observer.sessions.retrieve(parsed.sessionId)
				const task = "Read O'Brien's source and keep $CHECKFU_API_KEY literal. 🧪"
				const examples = await runIntegrationExamples(previous, {
					baseUrl: url,
					agentId: agent.id,
					version: 1,
					environmentId: source.environment_id,
					task,
				})
				expect(new Set(examples).size).toBe(3)
				for (const id of examples) {
					const session = await observer.sessions.retrieve(id)
					expect(session.agent).toMatchObject({ id: agent.id, version: 1 })
					expect(session.environment_id).toBe(source.environment_id)
					const events = await observer.sessions.events.list(id, { types: ["user.message"] })
					expect(events.data).toHaveLength(1)
					expect(events.data[0]).toMatchObject({ content: [{ type: "text", text: task }] })
					await observer.sessions.archive(id)
				}
			} finally {
				await observer.close()
			}
			const { stdout: archived } = await run(cli, [
				"--base-url",
				url,
				"--format",
				"json",
				"sessions",
				"archive",
				"--session-id",
				parsed.sessionId,
			])
			expect(decodeResourceId(archived).id).toBe(parsed.sessionId)
			const { stdout: read } = await run(releasedCli, [
				"--base-url",
				url,
				"--format",
				"json",
				"sessions",
				"retrieve",
				"--session-id",
				parsed.sessionId,
			])
			expect(JSON.parse(read)).toMatchObject({ id: parsed.sessionId, status: "terminated" })
		})
		Object.assign(task.meta, {
			releasedCliSource: "main at deployment time",
			releasedClients: releasedClients.map(({ name, version, integrity }) => ({
				name,
				version,
				integrity,
			})),
		})
	},
)
