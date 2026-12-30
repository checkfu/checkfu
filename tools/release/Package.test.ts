import { execFile, execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { withTestApi } from "./TestApi.ts"
import {
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { gzipSync } from "node:zlib"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { packTar } from "modern-tar"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { OAuthClientRegistry } from "../../apps/api/src/Connection/OAuthClientRegistry.ts"
import { ProviderCredentialRegistry } from "../../apps/api/src/Connection/ProviderCredentialRegistry.ts"
import {
	AutomationHttpNetwork,
	makeAutomationHttp,
} from "../../apps/api/src/Workflow/AutomationHttp.ts"
import { makeOAuthClientTestStore } from "../../apps/api/test/helpers/OAuthClientTestStore.ts"
import { makeProviderCredentialTestStore } from "../../apps/api/test/helpers/ProviderCredentialTestStore.ts"
import {
	JudgmentNetworkInTest,
	makeTestServer,
	TEST_API_KEY,
	WorkflowHttpInTest,
} from "../../apps/mcp/test/helpers/McpHarness.ts"
import {
	BUILD_CREDENTIAL_SENTINEL,
	integrityOf,
	qualifiedPackages,
	repoRoot,
	stageVerificationPackages,
	verifyQualifiedPackages,
} from "./Build.ts"
import { docsExampleErrors, docsExampleGlobals, docsExamples } from "./DocsExamples.ts"
import { Checkfu } from "@checkfu/sdk"
import type { File as FileResource } from "@checkfu/sdk/Api"
import type { JsonAgent, JsonEnvironment, JsonSession } from "@checkfu/sdk/client"
import type { IsoDateTimes } from "@checkfu/sdk/Runtime"
import { VaultId } from "@checkfu/sdk/Schemas"
import { integrationExamples } from "../../apps/app/src/integration-examples.ts"
import { CONFLICT_EXIT_CODE, USAGE_EXIT_CODE } from "../../apps/cli/src/Errors.ts"
import { unifiedSandboxImageTag } from "../../apps/cli/scripts/Image.ts"

const decodeResourceId = Schema.decodeSync(
	Schema.fromJsonString(Schema.Struct({ id: Schema.String })),
)
const decodeCoverage = Schema.decodeSync(
	Schema.fromJsonString(Schema.Struct({ commands: Schema.Array(Schema.String) })),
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
let sdkTarball: string
const effectVersion = Schema.decodeSync(
	Schema.fromJsonString(
		Schema.Struct({
			workspaces: Schema.Struct({ catalog: Schema.Struct({ effect: Schema.String }) }),
		}),
	),
)(await readFile(join(repoRoot, "package.json"), "utf8")).workspaces.catalog.effect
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

const verifyInstalledInbound = async (group: "sdk" | "bindings" | "channels") => {
	const { stdout } = await execute(consumerNode, [join(consumer, "InboundSdk.mjs"), group, cli], {
		cwd: consumer,
		env: env(),
		timeout: 30_000,
	})
	return group === "sdk" ? [] : decodeCoverage(stdout).commands
}

const installTarballs = (directory: string, tarballs: ReadonlyArray<string>) =>
	execFileSync(
		"npm",
		["install", "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund", ...tarballs],
		{ cwd: directory, stdio: "pipe", timeout: 60_000 },
	)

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
	sdkTarball = paths[1]
	// The SDK's Effect entries need effect, an optional peer dependency the user installs.
	installTarballs(consumer, [...paths, `effect@${effectVersion}`])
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
		fileURLToPath(new URL("fixtures/InboundSdk.mjs", import.meta.url)),
		join(consumer, "InboundSdk.mjs"),
	)
	await copyFile(
		fileURLToPath(new URL("fixtures/Cli.mjs", import.meta.url)),
		join(consumer, "Cli.mjs"),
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
			include: ["Types.ts", "Readme*.mts"],
		}),
	)
}, 120_000)

// The scratch directory holds installed packages; deleting it can take well over the default 10s on macOS runners.
afterAll(async () => {
	if (scratch !== undefined) {
		await rm(scratch, { recursive: true, force: true })
	}
}, 60_000)

beforeEach(({ task }) => {})

it(
	"selects a qualified release by default and uses main only for an explicit edge deploy",
	{ timeout: 20_000, tags: ["acceptance"] },
	async () => {
		const config = join(scratch, "deploy-source")
		const tag = "v1.2.3"
		const releaseApi = "https://api.github.com/repos/checkfu/checkfu/releases/latest"
		const releaseUrl = `https://github.com/checkfu/checkfu/releases/download/${tag}`
		const archiveUrl = `${releaseUrl}/checkfu-source.tar.gz`
		const digest = `sha256:${"a".repeat(64)}`
		const integrity = `sha512-${"A".repeat(86)}==`
		const archive = async (protocol: number) => {
			const body = JSON.stringify({ protocol })
			return gzipSync(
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
			)
		}
		const altered = (await archive(1)).toString("base64")
		const manifest = JSON.stringify({
			version: 1,
			tag,
			revision: "b".repeat(40),
			source_digest: `sha256:${createHash("sha256")
				.update(await archive(3))
				.digest("hex")}`,
			storage_lock_digest: digest,
			workspace_image: digest,
			native_image: digest,
			cli: { version: "1.2.3", filename: "checkfu-1.2.3.tgz", integrity },
			sdk: { version: "1.2.3", filename: "checkfu-sdk-1.2.3.tgz", integrity },
			upgrade_from: [],
			rollback_to: [],
		})
		const published = {
			tag_name: tag,
			draft: false,
			prerelease: false,
			immutable: true,
			assets: [
				{
					name: "checkfu-release.json",
					digest: `sha256:${createHash("sha256").update(manifest).digest("hex")}`,
				},
			],
		}
		const intercept = new URL(
			`data:text/javascript,${encodeURIComponent(`
			globalThis.fetch = async (input) => {
				const url = typeof input === "object" && "url" in input ? input.url : String(input)
				process.stderr.write("fixture-request: " + String(url) + "\\n")
				if (url === ${JSON.stringify(releaseApi)}) {
					return process.env.UPSTREAM_REVISION === "unavailable"
						? new Response(null, { status: 404 })
						: Response.json(${JSON.stringify(published)})
				}
				if (url === ${JSON.stringify(releaseUrl + "/checkfu-release.json")}) {
					return new Response(${JSON.stringify(manifest)})
				}
				if (url === ${JSON.stringify(archiveUrl)} && process.env.UPSTREAM_REVISION === "altered") {
					return new Response(Buffer.from(${JSON.stringify(altered)}, "base64"))
				}
				if (url.split("?")[0] === "https://api.github.com/repos/checkfu/checkfu/git/ref/heads/main") {
					return Response.json({ref: "refs/heads/main", object: {type: "commit", sha: process.env.UPSTREAM_REVISION}})
				}
				if (process.env.UPSTREAM_REVISION === "d".repeat(40)) throw new TypeError("fetch failed")
				return new Response(null, { status: 503 })
			}
		`)}`,
		)
		const deploy = (revision: string, ...args: Array<string>) =>
			execute(consumerNode, ["--import", intercept.href, cli, "deploy", ...args], {
				cwd: consumer,
				env: env({ CHECKFU_CONFIG_DIR: config, UPSTREAM_REVISION: revision }),
				timeout: 15_000,
			})
		const help = await deploy("c".repeat(40), "--help")
		expect(help.stderr).toBe("")
		expect(help.stdout).toMatch(/^ +--release TAG +.*latest qualified release/m)
		expect(help.stdout).toMatch(/^ +--edge +.*main.*separate development stage/m)
		expect(help.stdout).toMatch(/^ +--rollback +.*verified rollback.*--release TAG/m)
		await expect(stat(config)).rejects.toMatchObject({ code: "ENOENT" })
		await expect(deploy("c".repeat(40))).rejects.toMatchObject({
			code: 2,
			stderr: expect.stringContaining("checkfu deploy --yes"),
		})
		await expect(stat(config)).rejects.toMatchObject({ code: "ENOENT" })
		const rejected = Schema.decodeUnknownSync(
			Schema.Struct({ code: Schema.Int, stderr: Schema.String }),
		)
		const requestsFrom = (stderr: string) =>
			stderr
				.split("\n")
				.filter((line) => line.startsWith("fixture-request: "))
				.map((line) => line.slice("fixture-request: ".length))
		const releaseRequests = [releaseApi, `${releaseUrl}/checkfu-release.json`, archiveUrl]
		const stable = await deploy("stable", "--yes").catch(rejected)
		expect(stable).toMatchObject({ code: 7 })
		expect(requestsFrom(stable.stderr)).toEqual(releaseRequests)
		const corrupt = await deploy("altered", "--yes").catch(rejected)
		expect(corrupt).toMatchObject({ code: 2 })
		expect(corrupt.stderr).toContain("The release source archive failed its integrity check")
		expect(requestsFrom(corrupt.stderr)).toEqual(releaseRequests)
		await expect(stat(join(config, "deploy", "stages"))).rejects.toMatchObject({ code: "ENOENT" })
		const unavailable = await deploy("unavailable", "--yes").catch(rejected)
		expect(unavailable).toMatchObject({
			code: 2,
			stderr: expect.stringContaining("No qualified Checkfu release was found"),
		})
		expect(requestsFrom(unavailable.stderr)).toEqual([releaseApi])
		for (const { revision, diagnostic } of [
			{ revision: "c".repeat(40), diagnostic: "Deployment asset download failed (HTTP 503)" },
			{ revision: "d".repeat(40), diagnostic: "Could not fetch the deployment asset." },
		]) {
			const result = await deploy(revision, "--yes", "--edge", "--stage", "qualification").catch(
				rejected,
			)
			const lines = result.stderr.split("\n")
			const message = lines.filter((line) => !line.startsWith("fixture-request: ")).join("\n")
			const sourceUrl = `https://codeload.github.com/checkfu/checkfu/tar.gz/${revision}`
			const requests = requestsFrom(result.stderr)
			expect(requests).toHaveLength(2)
			expect(requests[0]?.split("?")[0]).toBe(
				"https://api.github.com/repos/checkfu/checkfu/git/ref/heads/main",
			)
			expect(requests[1]).toBe(sourceUrl)
			expect(result).toMatchObject({ code: 7 })
			expect(message).toContain(diagnostic)
			expect(message).not.toContain(sourceUrl)
			expect(message).toMatch(/retry/i)
		}
	},
)

it.skipIf(
	(process.platform !== "linux" && process.platform !== "darwin") ||
		(process.arch !== "arm64" && process.arch !== "x64"),
)(
	"checks the current managed deployment protocol before preparing the runtime",
	{ timeout: 30_000, tags: ["acceptance"] },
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
				globalThis.fetch = async (input) => {
					const url = typeof input === "object" && "url" in input ? input.url : String(input)
					process.stderr.write(String(url) + "\\n")
					if (url.split("?")[0] === "https://api.github.com/repos/checkfu/checkfu/git/ref/heads/main") {
						return Response.json({ref: "refs/heads/main", object: {type: "commit", sha: ${JSON.stringify(commit)}}})
					}
					return String(url) === ${JSON.stringify(sourceUrl)}
						? new Response(Buffer.from(${JSON.stringify(archive)}, "base64"))
						: new Response(null, { status: 503 })
				}
			`)}`,
			)
			return execute(
				consumerNode,
				["--import", module.href, cli, "deploy", "--yes", "--edge", "--stage", "qualification"],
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

const readmeExample = (readme: string, heading: string) => {
	const fence = `${heading}\n\n\`\`\`ts\n`
	const start = readme.indexOf(fence)
	const end = readme.indexOf("\n```", start + fence.length)
	if (start === -1 || end === -1) {
		throw new Error(`The SDK README has no TypeScript example under ${heading}.`)
	}
	return readme.slice(start + fence.length, end)
}

const readmeOrigin = "https://installed-readme.test"
const readmeAgent = {
	id: "agent_readme",
	type: "agent",
	name: "README fixture",
	version: 1,
	model: { id: "fixture-model" },
	system: null,
	description: null,
	mcp_servers: [],
	tools: [],
	skills: [],
	subagents: null,
	metadata: {},
	created_at: "2026-11-28T00:00:00Z",
	updated_at: "2026-11-28T00:00:00Z",
	archived_at: null,
}
const readmeTransport = `
globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	const url = new URL(request.url)
	if (url.origin !== ${JSON.stringify(readmeOrigin)} || request.headers.get("authorization") !== "Bearer ck_readme") {
		throw new Error("The README example used the wrong deployment or credential.")
	}
	if (url.pathname === "/v1/sessions/sess_readme/events") {
		return Response.json({ data: [], next_page: null })
	}
	if (url.pathname !== "/v1/agents/agent_readme") {
		throw new Error("Unexpected README request: " + url.pathname)
	}
	return Response.json(${JSON.stringify(readmeAgent)}, { headers: { "request-id": "req_readme" } })
}
`

const writeInstalledReadmeExamples = async (installedSdk: string) => {
	const readme = await readFile(join(installedSdk, "README.md"), "utf8")
	expect(readme).toBe(await readFile(join(repoRoot, "packages/sdk/README.md"), "utf8"))
	const metadata = readmeExample(readme, "### Auto-pagination and response metadata (Effect)")
	const promise = readmeExample(readme, "## Promise / `AsyncIterable` usage")
	const errors = readmeExample(readme, "### Handling SDK errors")
	const firstRequest = promise.indexOf("\nconst agent = ")
	if (firstRequest === -1) {
		throw new Error("The SDK README has no Promise client startup example.")
	}
	const programEnd = metadata.lastIndexOf("\n})")
	if (programEnd === -1) {
		throw new Error("The SDK README has no Effect metadata program.")
	}
	await writeFile(
		join(consumer, "ReadmeMetadata.mts"),
		`
${readmeTransport}
const agentId = "agent_readme"
const sessionId = "sess_readme"
${metadata.slice(0, programEnd)}
	if (data.name !== "README fixture" || status !== 200 || requestId !== "req_readme") {
		throw new Error("The README example did not return the decoded Agent and response metadata.")
	}
${metadata.slice(programEnd)}
await Effect.runPromise(program.pipe(Effect.provide(CheckfuClient.layerFetchFromEnv())))
`,
	)
	await writeFile(
		join(consumer, "ReadmePromise.mts"),
		`
${readmeTransport}
${promise.slice(0, firstRequest)}
try {
	const agent = await client.agents.retrieve("agent_readme")
	if (agent.name !== "README fixture") {
		throw new Error("The README client did not retrieve the fixture Agent.")
	}
} finally {
	await client.close()
}
`,
	)
	await writeFile(
		join(consumer, "ReadmeErrors.mts"),
		`
${errors}
const attempts: Array<string> = []
const client = new Checkfu({
	apiKey: "ck_readme",
	baseURL: ${JSON.stringify(readmeOrigin)},
	maxRetries: 0,
	fetch: async (input, init) => {
		const pathname = new URL(new Request(input, init).url).pathname
		attempts.push(pathname)
		if (pathname === "/v1/agents/agent_missing") {
			return Response.json(
				{ type: "error", error: { type: "not_found_error", message: "The Agent was not found." } },
				{ status: 404, headers: { "request-id": "req_readme_missing" } },
			)
		}
		throw new TypeError("The connection was dropped.")
	},
})
try {
	const missing = await runRequest(() => client.agents.retrieve("agent_missing"))
	const invalid = await runRequest(() => client.agents.retrieve("../invalid"))
	const offline = await runRequest(() => client.agents.retrieve("agent_offline"))
	const aborted = await runRequest(() =>
		client.agents.retrieve("agent_aborted", undefined, { signal: AbortSignal.abort() }),
	)
	const applicationError = new Error("An application error.")
	const rethrown = await runRequest(async () => {
		throw applicationError
	}).then(() => false, (error: unknown) => error === applicationError)
	console.log(JSON.stringify({ missing, invalid, offline, aborted, attempts, rethrown }))
} finally {
	await client.close()
}
`,
	)
}

it(
	"installs independently of the checkout and exposes working JavaScript and TypeScript entry points",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		expect(await readFile(cli, "utf8")).not.toContain(BUILD_CREDENTIAL_SENTINEL)
		expect((await lstat(join(consumer, "node_modules", "@checkfu", "sdk"))).isSymbolicLink()).toBe(
			false,
		)
		const installedSdk = join(consumer, "node_modules", "@checkfu", "sdk")
		const sdk = Schema.decodeSync(
			Schema.fromJsonString(
				Schema.Struct({
					version: Schema.String,
					dependencies: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
					peerDependencies: Schema.Record(Schema.String, Schema.String),
					peerDependenciesMeta: Schema.Record(
						Schema.String,
						Schema.Struct({ optional: Schema.Boolean }),
					),
					engines: Schema.Struct({ node: Schema.String }),
					exports: Schema.Record(
						Schema.String,
						Schema.Union([
							Schema.String,
							Schema.Struct({ types: Schema.String, default: Schema.String }),
						]),
					),
				}),
			),
		)(await readFile(join(installedSdk, "package.json"), "utf8"))
		expect(sdk.version).toBe(sdkVersion)
		expect(sdk.engines.node).toBe(">=22.0.0")
		expect(Object.keys(sdk.exports)).toEqual(
			expect.arrayContaining([".", "./effect", "./Api", "./MachineCredentialEnv", "./ModelEffort"]),
		)
		expect(Object.keys(sdk.exports).some((key) => key.includes("*"))).toBe(false)
		expect(sdk.exports["./openapi.json"]).toBe("./openapi.json")
		expect(sdk.exports["./provenance.json"]).toBe("./provenance.json")
		const { commit, source } = Schema.decodeSync(
			Schema.fromJsonString(Schema.Struct({ commit: Schema.String, source: Schema.String })),
		)(await readFile(recordPath, "utf8"))
		const openapi = await readFile(join(installedSdk, "openapi.json"))
		expect(openapi.equals(await readFile(join(repoRoot, "apps/api/public/openapi.json")))).toBe(
			true,
		)
		expect(JSON.parse(await readFile(join(installedSdk, "provenance.json"), "utf8"))).toEqual({
			version: sdkVersion,
			commit,
			source,
			openapi: { sha256: createHash("sha256").update(openapi).digest("hex") },
		})
		await verifyInstalledInbound("sdk")
		const cliManifest = Schema.decodeSync(
			Schema.fromJsonString(Schema.Struct({ engines: Schema.Struct({ node: Schema.String }) })),
		)(await readFile(join(consumer, "node_modules", "checkfu", "package.json"), "utf8"))
		expect(cliManifest.engines.node).toBe(">=22.0.0")
		expect(sdk.dependencies).toBeUndefined()
		expect(sdk.peerDependencies).toEqual({ effect: `~${effectVersion}` })
		expect(sdk.peerDependenciesMeta).toEqual({ effect: { optional: true } })
		await writeInstalledReadmeExamples(installedSdk)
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
		const runReadme = (script: string) =>
			execute(consumerNode, [fileURLToPath(import.meta.resolve("tsx/cli")), script], {
				cwd: consumer,
				env: env({ CHECKFU_BASE_URL: readmeOrigin, CHECKFU_API_KEY: "ck_readme" }),
				timeout: 10_000,
			})
		for (const script of ["ReadmeMetadata.mts", "ReadmePromise.mts"]) {
			await runReadme(script)
		}
		const { stdout: sdkErrors } = await runReadme("ReadmeErrors.mts")
		expect(JSON.parse(sdkErrors)).toEqual({
			missing: { kind: "status_error", status: 404, requestId: "req_readme_missing" },
			invalid: { kind: "status_error", status: 400 },
			offline: { kind: "sdk_error", tag: "APIConnectionError", message: expect.any(String) },
			aborted: { kind: "sdk_error", tag: "APIUserAbortError", message: expect.any(String) },
			attempts: ["/v1/agents/agent_missing", "/v1/agents/agent_offline"],
			rethrown: true,
		})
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
import { AgentEffort } from "@checkfu/sdk/ModelEffort"
import { AgentEffort as AgentModelEffort } from "@checkfu/sdk/Schemas"
import { decodeUnknownSync } from "effect/Schema"

assert.equal(AgentEffort, AgentModelEffort)
const decodeEffort = decodeUnknownSync(AgentEffort)
assert.equal(decodeEffort("xhigh"), "xhigh")
assert.throws(() => decodeEffort("unsupported"))`,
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
	{ timeout: 30_000, tags: ["acceptance"] },
	async () => {
		const { commit, source } = Schema.decodeSync(
			Schema.fromJsonString(Schema.Struct({ commit: Schema.String, source: Schema.String })),
		)(await readFile(recordPath, "utf8"))
		const [cli, sdk] = await qualifiedPackages(recordPath, recordIntegrity)
		const altered = join(scratch, "altered")
		await mkdir(altered)
		const alteredRecord = join(altered, "candidates.json")
		const writeRecord = (packages = [cli.metadata, sdk.metadata], sourceCommit = commit) =>
			writeFile(alteredRecord, JSON.stringify({ commit: sourceCommit, source, packages }))
		await writeRecord()
		const pinned = integrityOf(await readFile(alteredRecord))
		await expect(qualifiedPackages(alteredRecord, pinned)).rejects.toMatchObject({ code: "ENOENT" })
		await writeFile(join(altered, cli.metadata.filename), cli.bytes)
		await writeFile(join(altered, sdk.metadata.filename), sdk.bytes)
		await expect(qualifiedPackages(alteredRecord, pinned)).resolves.toHaveLength(2)
		await writeFile(
			join(altered, "qualified.json"),
			JSON.stringify({ commit, source: "working-tree", packages: [cli.metadata, sdk.metadata] }),
		)
		await expect(verifyQualifiedPackages(altered)).rejects.toThrow(
			"Release qualification requires packages built from committed source.",
		)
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

it(
	"reads Automations with default and wait approvals through the installed CLI and SDK",
	{ timeout: 30_000, tags: ["acceptance"] },
	async () => {
		await withTestApi(async (url) => {
			const owner = new Checkfu({ baseURL: url, apiKey: TEST_API_KEY })
			try {
				const agent = await owner.agents.create({ name: "Report reviewer", model: "gpt-4o-mini" })
				const environment = await owner.environments.create({ name: "Review workspace" })
				const input = {
					agent: agent.id,
					environment_id: environment.id,
					initial_events: [
						{
							type: "user.message" as const,
							content: [{ type: "text" as const, text: "Review a report." }],
						},
					],
				}
				const refused = await owner.automations.create({
					...input,
					name: "Existing report review",
				})
				const waiting = await owner.automations.create({
					...input,
					name: "Review with approval",
					approvals: "wait",
				})
				const sdkRead = `
					import { Checkfu } from '@checkfu/sdk'
					const client = new Checkfu({ baseURL: process.env.CHECKFU_BASE_URL, apiKey: process.env.CHECKFU_API_KEY })
					try { console.log(JSON.stringify(await client.automations.retrieve(process.argv[1]))) }
					finally { await client.close() }
				`
				const options = {
					cwd: consumer,
					env: env({ CHECKFU_BASE_URL: url, CHECKFU_API_KEY: TEST_API_KEY }),
					timeout: 10_000,
				}
				for (const { id, name, approvals } of [refused, waiting]) {
					for (const args of [
						["--input-type=module", "--eval", sdkRead, id],
						[cli, "--format", "json", "automations", "retrieve", "--automation-id", id],
					]) {
						const { stdout } = await execute(consumerNode, args, options)
						expect(JSON.parse(stdout)).toMatchObject({ id, name, approvals })
					}
				}
				expect(refused.approvals).toBe("refuse")
				expect(waiting.approvals).toBe("wait")
			} finally {
				await owner.close()
			}
		})
	},
)

it(
	"lists and retrieves released and current Sessions through the installed CLI and SDK",
	{ timeout: 45_000, tags: ["acceptance"] },
	async () => {
		let releasedPath: string | undefined
		let releasedId: string | undefined
		const legacyReads: Array<string> = []
		const sessionPath = "/v1/sessions"
		await withTestApi(
			async (url) => {
				const owner = new Checkfu({ baseURL: url, apiKey: TEST_API_KEY })
				try {
					const agent = await owner.agents.create({
						name: "Reading room reviewer",
						model: "gpt-4o-mini",
					})
					const environment = await owner.environments.create({ name: "Reading room" })
					const vault = await owner.vaults.create({ display_name: "Reading room accounts" })
					const input = { agent: agent.id, environment_id: environment.id }
					const released = await owner.sessions.create({ ...input, title: "Archive review" })
					const current = await owner.sessions.create({
						...input,
						title: "Current review",
						vault_ids: [VaultId.make(vault.id)],
						metadata: { desk: "east" },
					})
					releasedPath = `${sessionPath}/${released.id}`
					releasedId = released.id
					const sdkRead = `
						import { Checkfu } from '@checkfu/sdk'
						const client = new Checkfu({ baseURL: process.env.CHECKFU_BASE_URL, apiKey: process.env.CHECKFU_API_KEY })
						const id = process.argv[1]
						try { console.log(JSON.stringify(id === undefined ? await client.sessions.list() : await client.sessions.retrieve(id))) }
						finally { await client.close() }
					`
					const options = {
						cwd: consumer,
						env: env({ CHECKFU_BASE_URL: url, CHECKFU_API_KEY: TEST_API_KEY }),
						timeout: 10_000,
					}
					const expected = [
						{ id: released.id, title: "Archive review", vault_ids: [], metadata: {} },
						{
							id: current.id,
							title: "Current review",
							vault_ids: [vault.id],
							metadata: { desk: "east" },
						},
					]
					for (const args of [
						["--input-type=module", "--eval", sdkRead],
						[cli, "--format", "json", "sessions", "list"],
					]) {
						const { stdout } = await execute(consumerNode, args, options)
						const { data }: { readonly data: ReadonlyArray<JsonSession> } = JSON.parse(stdout)
						expect(data).toHaveLength(expected.length)
						for (const row of expected) {
							expect(data.find(({ id }) => id === row.id)).toMatchObject(row)
						}
					}
					for (const record of expected) {
						for (const args of [
							["--input-type=module", "--eval", sdkRead, record.id],
							[cli, "--format", "json", "sessions", "retrieve", "--session-id", record.id],
						]) {
							const { stdout } = await execute(consumerNode, args, options)
							expect(JSON.parse(stdout)).toMatchObject(record)
						}
					}
					expect(legacyReads).toEqual([sessionPath, sessionPath, releasedPath, releasedPath])
				} finally {
					await owner.close()
				}
			},
			async (request, apiFetch) => {
				const result = await apiFetch(request)
				const { pathname } = new URL(request.url)
				if (releasedId === undefined || request.method !== "GET" || !result.ok) {
					return result
				}
				const toReleasedWire = (record: JsonSession) => {
					if (record.id !== releasedId) {
						return record
					}
					const { vault_ids: _vaults, metadata: _metadata, ...rest } = record
					legacyReads.push(pathname)
					return rest
				}
				if (pathname === releasedPath) {
					return Response.json(toReleasedWire(await result.json()))
				}
				if (pathname !== sessionPath) {
					return result
				}
				const page: { readonly data: ReadonlyArray<JsonSession> } = await result.json()
				return Response.json({ ...page, data: page.data.map(toReleasedWire) })
			},
		)
	},
)

it(
	"reads core resources from the released wire format through both installed clients",
	{ timeout: 45_000, tags: ["acceptance"] },
	async () => {
		const omitted = {
			agents: ["skills", "subagents"],
			environments: ["runner_key"],
			files: ["expires_at"],
		}
		const readPaths: Array<string> = []
		await withTestApi(
			async (url) => {
				const owner = new Checkfu({ baseURL: url, apiKey: TEST_API_KEY })
				try {
					const agent = await owner.agents.create({
						name: "Reading room reviewer",
						model: "gpt-4o-mini",
					})
					const environment = await owner.environments.create({ name: "Reading room" })
					const file = await owner.files.upload({
						body: Buffer.from("Borrowed notes.\n"),
						filename: "notes.txt",
						content_type: "text/plain",
					})
					const cases = [
						{
							group: "agents",
							flag: "--agent-id",
							expected: { id: agent.id, skills: [], subagents: null },
						},
						{
							group: "environments",
							flag: "--environment-id",
							expected: { id: environment.id, runner_key: null },
						},
						{ group: "files", flag: "--file-id", expected: { id: file.id, expires_at: null } },
					]
					const sdkRead = `
						import { Checkfu } from '@checkfu/sdk'
						const client = new Checkfu({ baseURL: process.env.CHECKFU_BASE_URL, apiKey: process.env.CHECKFU_API_KEY })
						const [group, op, id] = process.argv.slice(1)
						try {
							const resource = group === 'agents:versions' ? client.agents.versions : client[group]
							console.log(JSON.stringify(id === undefined ? await resource[op]() : await resource[op](id)))
						} finally { await client.close() }
					`
					const options = {
						cwd: consumer,
						env: env({ CHECKFU_BASE_URL: url, CHECKFU_API_KEY: TEST_API_KEY }),
						timeout: 10_000,
					}
					for (const { group, flag, expected } of cases) {
						for (const [args, list] of [
							[["--input-type=module", "--eval", sdkRead, group, "retrieve", expected.id], false],
							[[cli, "--format", "json", group, "retrieve", flag, expected.id], false],
							[["--input-type=module", "--eval", sdkRead, group, "list"], true],
							[[cli, "--format", "json", group, "list"], true],
						] as const) {
							const { stdout } = await execute(consumerNode, args, options)
							expect(JSON.parse(stdout)).toMatchObject(list ? { data: [expected] } : expected)
						}
					}
					for (const args of [
						["--input-type=module", "--eval", sdkRead, "agents:versions", "list", agent.id],
						[cli, "--format", "json", "agents:versions", "list", "--agent-id", agent.id],
					]) {
						const { stdout } = await execute(consumerNode, args, options)
						expect(JSON.parse(stdout)).toMatchObject({
							data: [{ id: agent.id, version: 1, skills: [], subagents: null }],
						})
					}
					expect(readPaths).toEqual([
						...cases.flatMap(({ group, expected }) => [
							`/v1/${group}/${expected.id}`,
							`/v1/${group}/${expected.id}`,
							`/v1/${group}`,
							`/v1/${group}`,
						]),
						`/v1/agents/${agent.id}/versions`,
						`/v1/agents/${agent.id}/versions`,
					])
				} finally {
					await owner.close()
				}
			},
			async (request, apiFetch) => {
				const result = await apiFetch(request)
				const { pathname } = new URL(request.url)
				const match = /^\/v1\/(agents|environments|files)(?:\/[^/]+(\/versions)?)?$/u.exec(pathname)
				const group = match?.[1]
				if (
					request.method !== "GET" ||
					!result.ok ||
					(group !== "agents" && group !== "environments" && group !== "files")
				) {
					return result
				}
				const fields: ReadonlyArray<string> = omitted[group]
				type Resource = JsonAgent | JsonEnvironment | IsoDateTimes<FileResource>
				const toReleasedWire = (resource: Resource) =>
					Object.fromEntries(Object.entries(resource).filter(([field]) => !fields.includes(field)))
				readPaths.push(pathname)
				if (pathname === `/v1/${group}` || match?.[2] !== undefined) {
					const page: { readonly data: ReadonlyArray<Resource> } = await result.json()
					return Response.json({ ...page, data: page.data.map(toReleasedWire) })
				}
				return Response.json(toReleasedWire(await result.json()))
			},
		)
	},
)

it(
	"honors the selected workspace's lifecycle through the installed CLI",
	{ timeout: 45_000, tags: ["acceptance"] },
	async () => {
		const delivered: Array<string | null> = []
		await withTestApi(
			async (url) => {
				const owner = new Checkfu({ baseURL: url, apiKey: TEST_API_KEY })
				let reader: Checkfu | undefined
				const createEnvironment = (workspace: string) => {
					const child = execute(
						consumerNode,
						[cli, "--format", "json", "environments", "create", "--name", "Report workspace"],
						{
							cwd: consumer,
							env: env({
								CHECKFU_BASE_URL: url,
								CHECKFU_API_KEY: TEST_API_KEY,
								CHECKFU_WORKSPACE: workspace,
							}),
							timeout: 15_000,
						},
					)
					child.child.stdin?.end()
					return child
				}
				try {
					const workspace = await owner.workspaces.create({ name: "Editorial" })
					reader = owner.withOptions({ workspace: workspace.id })
					await owner.workspaces.archive(workspace.id)
					const archived = await createEnvironment(` ${workspace.id} `).catch(
						(error: unknown) => error,
					)
					expect(delivered).toEqual([workspace.id])
					expect(archived).toMatchObject({
						code: CONFLICT_EXIT_CODE,
						stderr: expect.stringContaining(`Workspace ${workspace.id} is archived`),
					})
					expect((await reader.environments.list()).data).toEqual([])
					await expect(createEnvironment("editorial/another")).rejects.toMatchObject({
						code: USAGE_EXIT_CODE,
						stderr: expect.stringContaining("Invalid workspace ID"),
					})
					await owner.workspaces.restore(workspace.id)
					const { stdout } = await createEnvironment(workspace.id)
					const { id } = decodeResourceId(stdout)
					expect(await reader.environments.retrieve(id)).toMatchObject({
						id,
						name: "Report workspace",
					})
					expect(delivered).toEqual([workspace.id, workspace.id])
				} finally {
					await Promise.all([reader?.close(), owner.close()])
				}
			},
			(request, apiFetch) => {
				if (request.method === "POST" && new URL(request.url).pathname === "/v1/environments") {
					delivered.push(request.headers.get("x-checkfu-workspace"))
				}
				return apiFetch(request)
			},
		)
	},
)

const withRuntimeSelectionApi = (use: (url: string) => Promise<void>) => withTestApi(use)

const originalRuntime = { model: "gpt-4o-mini" } as const
const alternateRuntime = { model: "claude-sonnet-4-6" } as const
const incompatibleRuntime = { model: "unknown-unsupported-model-v0" } as const

const startRuntimeSelectionJourney = async (owner: Checkfu) => {
	const agent = await owner.agents.create({
		name: "Reading assistant",
		model: originalRuntime.model,
	})
	const environment = await owner.environments.create({ name: "Reading room" })
	const session = await owner.sessions.create({
		agent: agent.id,
		environment_id: environment.id,
		initial_events: [
			{ type: "user.message", content: [{ type: "text", text: "Summarize the reading list." }] },
		],
	})
	for (let attempt = 0; attempt < 200; attempt += 1) {
		const current = await owner.sessions.retrieve(session.id)
		if (current.status === "idle" && current.turn === 1) {
			break
		}
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 10)
		})
	}
	const switched = (runtime: { readonly model: string }, generation: number) => ({
		id: session.id,
		agent: { id: agent.id, model: { id: originalRuntime.model } },
		runtime: { model: { id: runtime.model }, generation },
	})
	const persisted = async (runtime: { readonly model: string }, generation: number) => {
		expect(await owner.sessions.retrieve(session.id)).toMatchObject(switched(runtime, generation))
	}
	return { id: session.id, switched, persisted }
}

// The runner needs Docker, which GitHub's macOS machines do not have.
describe.skipIf(process.platform === "darwin" && process.env["GITHUB_ACTIONS"] === "true")(
	"installed runner",
	() => {
		const runnerEnv = env({
			PATH:
				process.platform === "darwin"
					? env().PATH + ":/usr/local/bin:/opt/homebrew/bin"
					: env().PATH,
		})
		let image: string
		beforeAll(async () => {
			image = `ghcr.io/checkfu/sandbox:${await unifiedSandboxImageTag()}`
			const { stdout } = await execute("docker", ["image", "ls", "--quiet", image], {
				env: runnerEnv,
				timeout: 5000,
			})
			if (!stdout.trim()) {
				await execute("docker", ["pull", "--platform", "linux/amd64", image], {
					env: runnerEnv,
					timeout: 60_000,
				})
			}
		}, 75_000)

		it(
			"starts the installed runner with the packaged default image from an empty project",
			{ timeout: 25_000, tags: ["acceptance"] },
			async () => {
				const environmentId = `env_${"a".repeat(24)}`
				const key = "ckr_package_fixture"
				const leased = Promise.withResolvers<Request>()
				await withTestApi(
					async (url) => {
						const runner = execute(
							consumerNode,
							[
								cli,
								"--base-url",
								url,
								"runner",
								"--environment",
								environmentId,
								"--runner-id",
								"package-fixture",
							],
							{ cwd: consumer, env: { ...runnerEnv, CHECKFU_RUNNER_KEY: key }, timeout: 12_000 },
						)
						try {
							const request = await Promise.race([
								leased.promise,
								runner.then(() => {
									throw new Error("The installed runner exited before leasing work")
								}),
							])
							expect(request.method).toBe("POST")
							expect(new URL(request.url).pathname).toBe(
								`/v1/environments/${environmentId}/work/lease`,
							)
							expect(request.headers.get("authorization")).toBe(`Bearer ${key}`)
							expect(await request.json()).toMatchObject({
								runner_id: "package-fixture",
								capacity: 16,
							})
							runner.child.kill("SIGINT")
							const { stderr } = await runner
							expect(stderr).toContain(image)
							expect(stderr).not.toContain(key)
						} finally {
							if (runner.child.exitCode === null && runner.child.signalCode === null) {
								runner.child.kill("SIGKILL")
								await runner.catch(() => undefined)
							}
						}
					},
					(request) => {
						leased.resolve(request)
						return Promise.resolve(Response.json({ type: "work_lease", items: [] }))
					},
				)
			},
		)
	},
)

for (const surface of ["cli", "yaml"] as const) {
	it(
		`switches a saved Session and reads its unchanged context through installed ${surface}`,
		{ timeout: 45_000, tags: ["acceptance"] },
		() =>
			withRuntimeSelectionApi(async (url) => {
				const owner = new Checkfu({ baseURL: url, apiKey: TEST_API_KEY })
				try {
					const journey = await startRuntimeSelectionJourney(owner)
					const select = async ({ model }: { model: string }) => {
						const args = [
							cli,
							"--base-url",
							url,
							"--format",
							"json",
							"sessions",
							"select-runtime",
							"--session-id",
							journey.id,
						]
						if (surface === "cli") {
							args.push("--model", model)
						}
						const child = execute(consumerNode, args, {
							cwd: consumer,
							env: env({ CHECKFU_API_KEY: TEST_API_KEY }),
							timeout: 10_000,
						})
						child.child.stdin?.end(surface === "yaml" ? `model: ${model}\n` : "")
						return JSON.parse((await child).stdout) as unknown
					}
					expect(await select(alternateRuntime)).toMatchObject(
						journey.switched(alternateRuntime, 1),
					)
					expect(await select(alternateRuntime)).toMatchObject(
						journey.switched(alternateRuntime, 1),
					)
					await expect(select(incompatibleRuntime)).rejects.toMatchObject({
						stderr: expect.stringContaining(incompatibleRuntime.model),
					})
					await journey.persisted(alternateRuntime, 1)
				} finally {
					await owner.close()
				}
			}),
	)
}

it(
	"switches a saved Session through the installed SDK without replacing its context",
	{ timeout: 35_000, tags: ["acceptance"] },
	() =>
		withRuntimeSelectionApi(async (url) => {
			const owner = new Checkfu({ baseURL: url, apiKey: TEST_API_KEY })
			try {
				const journey = await startRuntimeSelectionJourney(owner)
				const select = async (runtime: { model: string }) => {
					const { stdout } = await execute(
						consumerNode,
						[
							"--input-type=module",
							"-e",
							`
						import { Checkfu } from "@checkfu/sdk"
						const [baseUrl, apiKey, id, runtime] = process.argv.slice(1)
						const client = new Checkfu({ baseURL: baseUrl, apiKey })
						try {
							const selected = await client.sessions.selectRuntime(id, JSON.parse(runtime))
							console.log(JSON.stringify({ selected }))
						} catch (error) {
							if (error.status !== 400) throw error
							console.log(JSON.stringify({ status: error.status }))
						} finally {
							await client.close()
						}
					`,
							url,
							TEST_API_KEY,
							journey.id,
							JSON.stringify(runtime),
						],
						{ cwd: consumer, env: env(), timeout: 10_000 },
					)
					return JSON.parse(stdout) as unknown
				}
				expect(await select(alternateRuntime)).toMatchObject({
					selected: journey.switched(alternateRuntime, 1),
				})
				expect(await select(alternateRuntime)).toMatchObject({
					selected: journey.switched(alternateRuntime, 1),
				})
				expect(await select(incompatibleRuntime)).toEqual({ status: 400 })
				await journey.persisted(alternateRuntime, 1)
			} finally {
				await owner.close()
			}
		}),
)

const recoveredAgent = { name: "Reading list helper", model: "gpt-6.2-sol", replies_only: true }
const changedAgent = { ...recoveredAgent, name: "A different reading list" }
const recoveryKey = "recover-original-agent-create"

const recoverCreate = (attempts: number, exercise: (url: string) => Promise<string>) => {
	const requests: Array<{ key: string | null; body: unknown }> = []
	let committedId: string | undefined
	return withTestApi(
		async (url) => {
			const id = await exercise(url)
			expect(id).toBe(committedId)
			expect(requests).toHaveLength(attempts)
			expect(requests[0]?.key).toEqual(expect.any(String))
			expect(requests[1]).toEqual(requests[0])
			if (attempts === 3) {
				expect(requests[2]).toMatchObject({ key: requests[0]?.key, body: changedAgent })
			}
			const headers = { authorization: `Bearer ${TEST_API_KEY}` }
			const list = await fetch(url + "/v1/agents", { headers })
			expect(list.status).toBe(200)
			expect(await list.json()).toMatchObject({
				data: [expect.objectContaining({ id, name: recoveredAgent.name, version: 1 })],
			})
			const stored = await fetch(url + "/v1/agents/" + id, { headers })
			expect(stored.status).toBe(200)
			expect(await stored.json()).toMatchObject({
				id,
				name: recoveredAgent.name,
				model: { id: recoveredAgent.model },
				replies_only: recoveredAgent.replies_only,
				version: 1,
			})
		},
		async (request, apiFetch) => {
			if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/agents") {
				return apiFetch(request)
			}
			requests.push({
				key: request.headers.get("idempotency-key"),
				body: await request.clone().json(),
			})
			const reply = await apiFetch(request)
			if (requests.length !== 1) {
				return reply
			}
			expect(reply.ok).toBe(true)
			committedId = decodeResourceId(await reply.text()).id
			throw new Error("Connection lost after the Agent was committed")
		},
	)
}

it(
	"recovers a lost committed Agent create over HTTP and refuses a changed payload",
	{ timeout: 25_000, tags: ["acceptance"] },
	() =>
		recoverCreate(3, async (url) => {
			const post = (body: typeof recoveredAgent) =>
				fetch(url + "/v1/agents", {
					method: "POST",
					headers: {
						authorization: `Bearer ${TEST_API_KEY}`,
						"content-type": "application/json",
						"idempotency-key": recoveryKey,
					},
					body: JSON.stringify(body),
				})
			await expect(post(recoveredAgent)).rejects.toBeInstanceOf(TypeError)
			const replay = await post(recoveredAgent)
			expect(replay.ok).toBe(true)
			const conflict = await post(changedAgent)
			expect(conflict.status).toBe(409)
			expect(await conflict.json()).toMatchObject({ error: { code: "idempotency_key_reused" } })
			return decodeResourceId(await replay.text()).id
		}),
)

const runRecoveryCli = (url: string, cwd: string, ...args: Array<string>) => {
	const child = execute(consumerNode, [cli, "--base-url", url, "--format", "json", ...args], {
		cwd,
		env: env({
			CHECKFU_API_KEY: TEST_API_KEY,
			CHECKFU_CONFIG_DIR: join(scratch, "recover-agent-config"),
		}),
		timeout: 15_000,
	})
	child.child.stdin?.end()
	return child
}

it(
	"recovers an Agent create from a fresh installed CLI process using the original key",
	{ timeout: 45_000, tags: ["acceptance"] },
	() =>
		recoverCreate(3, async (url) => {
			const create = (name: string) =>
				runRecoveryCli(
					url,
					consumer,
					"agents",
					"create",
					"--name",
					name,
					"--model",
					recoveredAgent.model,
					"--replies-only",
					"--idempotency-key",
					recoveryKey,
				)
			await expect(create(recoveredAgent.name)).rejects.toMatchObject({ code: 7 })
			const recovered = await create(recoveredAgent.name)
			await expect(create(changedAgent.name)).rejects.toMatchObject({ code: 5 })
			return decodeResourceId(recovered.stdout).id
		}),
)

it(
	"uses the installed SDK's automatic retry to recover the committed Agent",
	{ timeout: 25_000, tags: ["acceptance"] },
	() =>
		recoverCreate(3, async (url) => {
			const { stdout } = await execute(
				consumerNode,
				[
					"--input-type=module",
					"-e",
					`
			import assert from "node:assert/strict"
			import { Checkfu } from "@checkfu/sdk"
			const [baseUrl, apiKey, serialized, changed, idempotencyKey] = process.argv.slice(1)
			const client = new Checkfu({ baseURL: baseUrl, apiKey })
			try {
				const agent = await client.agents.create(JSON.parse(serialized), { idempotencyKey })
				await assert.rejects(client.agents.create(JSON.parse(changed), { idempotencyKey }), { status: 409 })
				console.log(JSON.stringify({ id: agent.id }))
			} finally {
				await client.close()
			}
		`,
					url,
					TEST_API_KEY,
					JSON.stringify(recoveredAgent),
					JSON.stringify(changedAgent),
					recoveryKey,
				],
				{
					cwd: consumer,
					env: env(),
					timeout: 15_000,
				},
			)
			return decodeResourceId(stdout).id
		}),
)

it(
	"refuses to replace an uncertain YAML Agent create and recovers it from the project lock",
	{ timeout: 45_000, tags: ["acceptance"] },
	() =>
		recoverCreate(2, async (url) => {
			const project = join(scratch, "recover-yaml-project")
			const source = join(project, "agents", "reading.yaml")
			const lock = join(project, "checkfu-lock.json")
			await mkdir(dirname(source), { recursive: true })
			const writeAgent = (name: string) =>
				writeFile(source, `name: ${name}\nmodel: ${recoveredAgent.model}\nreplies_only: true\n`)
			const apply = (...flags: Array<string>) =>
				runRecoveryCli(url, project, "apply", "./agents", "--yes", ...flags)
			await writeAgent(recoveredAgent.name)
			await expect(apply()).rejects.toMatchObject({ code: 7 })
			const pending = await readFile(lock, "utf8")
			expect(JSON.parse(pending)).toHaveProperty("pending_creates")
			await writeAgent(changedAgent.name)
			await expect(apply("--force")).rejects.toMatchObject({ code: 2 })
			expect(await readFile(lock, "utf8")).toBe(pending)
			await writeAgent(recoveredAgent.name)
			const recovered = await apply()
			expect(JSON.parse(await readFile(lock, "utf8"))).not.toHaveProperty("pending_creates")
			const rows = Schema.decodeSync(
				Schema.fromJsonString(
					Schema.Array(
						Schema.Struct({
							id: Schema.String,
							action: Schema.String,
						}),
					),
				),
			)(recovered.stdout)
			expect(rows).toEqual([expect.objectContaining({ id: expect.any(String) })])
			expect(JSON.parse((await apply()).stdout)).toMatchObject([
				{ id: rows[0]?.id, action: "unchanged" },
			])
			return rows[0]?.id ?? ""
		}),
)

it.skipIf(process.platform === "win32")(
	"runs both documented File round trips with the installed checkout CLI",
	{ timeout: 60_000 },
	async () => {
		const fences = [
			{ path: "apps/docs/concepts/files.mdx", start: "```sh CLI\n" },
			{ path: "apps/docs/reference/cli.mdx", start: "## Files\n\n```sh\n" },
		]
		const bytes = Buffer.from([37, 80, 68, 70, 0, 128, 255, 10])
		await withTestApi(async (url) => {
			for (const [index, { path, start }] of fences.entries()) {
				const guide = await readFile(join(repoRoot, path), "utf8")
				const source = guide.split(start)[1]?.split("\n```")[0]
				if (source === undefined) {
					throw new Error("Expected a File round trip in " + path)
				}
				const cwd = join(scratch, "file-guide-" + index)
				await mkdir(cwd)
				const upload = join(cwd, "report.pdf")
				const download = join(cwd, "downloaded-report.pdf")
				await writeFile(upload, bytes)
				await execute("/bin/sh", ["-c", source], {
					cwd,
					timeout: 20_000,
					env: env({
						CHECKFU_API_KEY: TEST_API_KEY,
						CHECKFU_BASE_URL: url,
						CHECKFU_CONFIG_DIR: join(cwd, "config"),
						PATH: [
							join(consumer, "node_modules", ".bin"),
							dirname(consumerNode),
							"/usr/bin",
							"/bin",
						].join(":"),
					}),
				})
				expect(await readFile(upload)).toEqual(bytes)
				expect(await readFile(download)).toEqual(bytes)
			}
		})
	},
)

it(
	"cancels private artifact and file downloads at the caller limit through both installed SDK clients",
	{ timeout: 30_000, tags: ["acceptance"] },
	async () => {
		const fixture = join(consumer, "BoundedDownloads.mjs")
		await copyFile(
			fileURLToPath(new URL("fixtures/BoundedDownloads.mjs", import.meta.url)),
			fixture,
		)
		await execute(consumerNode, [fixture], { cwd: consumer, env: env(), timeout: 15_000 })
	},
)

it(
	"preserves ranges and conditional responses through both installed SDK clients",
	{ timeout: 30_000, tags: ["acceptance"] },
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
	{ timeout: 60_000, tags: ["acceptance"] },
	async ({ task }) => {
		await withTestApi(async (url) => {
			const observer = new Checkfu({
				baseURL: url,
				apiKey: TEST_API_KEY,
				allowInsecureHttp: true,
			})
			try {
				const model = (await observer.models.list({ limit: 1 })).data[0]
				if (model === undefined) {
					throw new Error("The fixture has no model")
				}
				const agent = await observer.agents.create({ name: "Source reviewer", model: model.id })
				const environment = await observer.environments.create({ name: "Example workspace" })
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
				await writeFile(script, example)
				const quickstart = await execute(
					consumerNode,
					[fileURLToPath(import.meta.resolve("tsx/cli")), script],
					{
						cwd: consumer,
						env: env({
							CHECKFU_BASE_URL: url,
							CHECKFU_API_KEY: TEST_API_KEY,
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
	"follows the installed CLI and curl quickstart in the same session",
	{ timeout: 60_000, tags: ["acceptance"] },
	async () => {
		const guide = await readFile(join(repoRoot, "apps/docs/quickstart.mdx"), "utf8")
		const examples = new Map(
			Array.from(
				guide.matchAll(/^[ \t]*```sh (Agent|Session|curl)\r?\n([\s\S]*?)\r?\n[ \t]*```/gmu),
				([, name, script]) => [name, script] as const,
			),
		)
		expect([...examples.keys()]).toEqual(["Agent", "Session", "curl"])
		await withTestApi(async (url) => {
			const base = env({ CHECKFU_BASE_URL: url, CHECKFU_API_KEY: TEST_API_KEY })
			const child = execute(
				"sh",
				[
					"-ec",
					[
						"CHECKFU_API_KEY=$(checkfu api-keys create --name quickstart --transform secret -r)",
						examples.get("Agent"),
						`${examples.get("Session")} <<'MESSAGE'\nSay hello.\nMESSAGE`,
						'echo "$SESSION_ID"',
						examples.get("curl"),
					].join("\n"),
				],
				{
					cwd: consumer,
					env: { ...base, PATH: join(consumer, "node_modules/.bin") + ":" + base.PATH },
					timeout: 45_000,
				},
			)
			child.child.stdin?.end()
			const { stdout } = await child
			expect(stdout).toContain("Echo: Say hello.")
			const [session, run] = stdout.trim().split("\n").slice(-2)
			expect(session).toMatch(/^sess_/u)
			expect(JSON.parse(run ?? "")).toMatchObject({
				session_id: session,
				status: "completed",
				text: "Echo: Summarize our conversation.",
			})
		})
	},
)

const installedCli = async (url: string) => {
	const root = await mkdtemp(join(scratch, "installed-cli-"))
	const config = join(root, "config")
	const hostile = join(root, "hostile")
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

	const journey = async (group: "sessions" | "administration" | "webhooks") => {
		const child = execute(
			consumerNode,
			[join(consumer, "Cli.mjs"), cli, url, TEST_API_KEY, hostile, group],
			{
				cwd: hostile,
				env: env({ CHECKFU_CONFIG_DIR: config }),
				timeout: 240_000,
				maxBuffer: 4 * 1024 * 1024,
			},
		)
		let last = ""
		if (child.child.stderr) {
			createInterface({ input: child.child.stderr }).on("line", (line: string) => {
				const command = /^\[CLI journey\] ([a-z:-]+ [a-z-]+)$/u.exec(line)?.[1]
				if (command) {
					last = command
					if (group === "webhooks") {
						process.stderr.write(line + "\n")
					}
				}
			})
		}
		// A child error can contain the login key, signing secrets or assertion payloads.
		return child.then(
			({ stdout }) => stdout,
			() => {
				const rerun =
					group === "webhooks" || last.startsWith("webhooks")
						? "bun run --cwd tools/release test:webhooks"
						: "bun run verify clients"
				throw new Error(`Installed CLI failed during ${last || group}. Reproduce with ${rerun}`)
			},
		)
	}
	return { run, hostile, config, journey }
}

it.runIf(process.env["CHECKFU_CLI_WEBHOOKS"] === "1")(
	"diagnoses installed CLI webhooks",
	{ timeout: 270_000 },
	async () => {
		await withTestApi(async (url) => {
			const { run, journey, hostile } = await installedCli(url)
			await run(["--base-url", url, "login"], { CHECKFU_API_KEY: TEST_API_KEY })
			await journey("webhooks")
			await expect(readFile(join(hostile, "PRELOAD_RAN"))).rejects.toMatchObject({ code: "ENOENT" })
		})
	},
)

it(
	"drives installed CLI login and CRUD, and installed Promise/Effect SDK retry, history, errors and event streams against the domain backend",
	{ timeout: 270_000, tags: ["acceptance"] },
	async ({ task }) => {
		const guide = await readFile(join(repoRoot, "apps/docs/concepts/artifacts.mdx"), "utf8")
		expect(guide).toContain(
			'checkfu artifacts:versions retrieve --artifact-id "$ARTIFACT_ID" --at-version 2',
		)
		const withJudgments = Effect.provideService(JudgmentNetworkInTest, async () =>
			Response.json({
				answers: { answer: { type: "noul", noul: 0.93 } },
				usage: { input_tokens: 10 },
			}),
		)
		const workflowRequests: Array<string> = []
		let directStreamsOpened = 0
		let directStreamsClosed = 0
		const directStreamClosed = Promise.withResolvers<void>()
		const exercise = async (url: string) => {
			const { run, hostile, config, journey } = await installedCli(url)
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
			const clientFile = join(scratch, "client.json")
			await writeFile(
				clientFile,
				JSON.stringify({ mcpServers: { existing: { url: "https://example.com" } } }),
			)
			const add = ["mcp", "add", clientFile, "--dashboard", "https://app.test"]
			await run(add)
			expect(JSON.parse(await readFile(clientFile, "utf8"))).toEqual({
				mcpServers: {
					existing: { url: "https://example.com" },
					checkfu: { type: "http", url: "https://app.test/mcp" },
				},
			})
			await expect(run(add)).rejects.toMatchObject({
				stderr: expect.stringContaining("already has"),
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
			const publishExample = guide.split("```ts publish.mts\n")[1]?.split("\n```")[0]
			if (publishExample === undefined) {
				throw new Error("Expected a named publish.mts example.")
			}
			const artifactProject = join(consumer, "artifact-example")
			await mkdir(artifactProject, { recursive: true })
			await writeFile(
				join(artifactProject, "package.json"),
				'{"name":"artifact-example","private":true}',
			)
			await writeFile(join(artifactProject, "publish.mts"), publishExample)
			const published = await execute(
				consumerNode,
				[fileURLToPath(import.meta.resolve("tsx/cli")), "publish.mts"],
				{
					cwd: artifactProject,
					env: env({ CHECKFU_API_KEY: TEST_API_KEY, CHECKFU_BASE_URL: url }),
					timeout: 20_000,
				},
			)
			expect(published.stdout).toContain("version: 2")
			const covered = new Set<string>()
			const record = (commands: ReadonlyArray<string>) => {
				for (const command of commands) {
					covered.add(command)
				}
			}
			const sessions = async (sessionUrl: string) => {
				const client = await installedCli(sessionUrl)
				await client.run(["--base-url", sessionUrl, "login"], { CHECKFU_API_KEY: TEST_API_KEY })
				record(decodeCoverage(await client.journey("sessions")).commands)
				await expect(readFile(join(client.hostile, "PRELOAD_RAN"))).rejects.toMatchObject({
					code: "ENOENT",
				})
			}
			const administration = async () => {
				record(decodeCoverage(await journey("administration")).commands)
				record(await verifyInstalledInbound("bindings"))
				record(await verifyInstalledInbound("channels"))
			}
			// Both clients must finish before the test server or installed packages are torn down.
			const results = await Promise.allSettled([
				withTestApi(sessions, undefined, makeTestServer.pipe(withJudgments)),
				administration(),
			])
			for (const result of results) {
				if (result.status === "rejected") {
					throw result.reason
				}
			}
			const generated = [
				...(await readFile(join(repoRoot, "apps/cli/src/generated/Commands.ts"), "utf8")).matchAll(
					/cliLabel: "([^"]+)"/g,
				),
			].map((match) => match[1])
			expect(generated.filter((command) => !covered.has(command ?? ""))).toEqual([])
			await expect(readFile(join(hostile, "PRELOAD_RAN"))).rejects.toMatchObject({
				code: "ENOENT",
			})
			await run(["logout"])
			await expect(run(["agents", "list"])).rejects.toMatchObject({ code: 2 })
		}
		const forward = async (request: Request, apiFetch: (request: Request) => Promise<Response>) => {
			const route = new URL(request.url)
			if (route.pathname === "/__fixture/direct-event-stream") {
				await directStreamClosed.promise
				return Response.json({ opened: directStreamsOpened, closed: directStreamsClosed })
			}
			if (request.headers.get("x-checkfu-fixture") === "direct-event-stream") {
				expect(route.pathname).toMatch(/^\/v1\/sessions\/sess_[^/]+\/events\/stream$/u)
				directStreamsOpened += 1
				request.signal.addEventListener(
					"abort",
					() => {
						directStreamsClosed += 1
						directStreamClosed.resolve()
					},
					{ once: true },
				)
			}
			return apiFetch(request)
		}
		await withTestApi(
			exercise,
			forward,
			Effect.gen(function* () {
				const { registry } = yield* Effect.acquireRelease(
					Effect.sync(makeProviderCredentialTestStore),
					({ close }) => Effect.sync(close),
				)
				const oauthClients = yield* Effect.acquireRelease(
					Effect.sync(() => makeOAuthClientTestStore()),
					({ close }) => Effect.sync(close),
				)
				const workflowHttp = yield* makeAutomationHttp().pipe(
					Effect.provideService(AutomationHttpNetwork, async (input, init) => {
						const request = new Request(input, init)
						const url = new URL(request.url)
						expect(url.origin).toBe("https://publisher.example.com")
						workflowRequests.push(`${request.method} ${url.pathname}`)
						if (request.method === "POST") {
							return Response.json({ id: "article-42" })
						}
						return workflowRequests.length === 2
							? new Response(null, { status: 503 })
							: Response.json({ state: "Published" })
					}),
				)
				return yield* makeTestServer.pipe(
					Effect.provideService(ProviderCredentialRegistry, registry),
					Effect.provideService(OAuthClientRegistry, oauthClients.registry),
					Effect.provideService(WorkflowHttpInTest, workflowHttp),
				)
			}).pipe(withJudgments),
		)
		expect(directStreamsOpened).toBe(1)
		expect(directStreamsClosed).toBe(1)
		expect(workflowRequests).toEqual([
			"POST /articles",
			"GET /articles/article-42",
			"GET /articles/article-42",
		])
	},
)

it(
	"type-checks every TypeScript example of the docs against the installed SDK",
	{ timeout: 90_000, tags: ["acceptance"] },
	async () => {
		const directory = join(consumer, "docs-examples")
		const examples = await docsExamples(join(repoRoot, "apps", "docs"), [
			"../../packages/sdk/README.md",
		])
		expect(examples.length).toBeGreaterThanOrEqual(90)
		expect(examples.filter(({ complete }) => complete).length).toBeGreaterThanOrEqual(30)
		for (const { path, source } of examples) {
			await mkdir(dirname(join(directory, path)), { recursive: true })
			await writeFile(join(directory, path), source)
		}
		await mkdir(join(directory, "node_modules", "@modelcontextprotocol"), { recursive: true })
		await symlink(
			join(repoRoot, "apps", "mcp", "node_modules", "@modelcontextprotocol", "client"),
			join(directory, "node_modules", "@modelcontextprotocol", "client"),
			"junction",
		)
		await writeFile(join(directory, "globals.d.ts"), docsExampleGlobals)
		// Errors that must be found show that the examples were checked, and that the SDK's types need no DOM library.
		await writeFile(
			join(directory, "wrong.mts"),
			`import { createFetchClient } from "@checkfu/sdk/fetch"
export const wrong: number = agentId
export const client = createFetchClient({ headers: 5 })
`,
		)
		await writeFile(
			join(directory, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: {
					strict: true,
					noEmit: true,
					skipLibCheck: true,
					allowImportingTsExtensions: true,
					module: "NodeNext",
					moduleResolution: "NodeNext",
					target: "ES2023",
					lib: ["ES2024", "ESNext.Disposable"],
					typeRoots: [join(repoRoot, "tools", "release", "node_modules", "@types")],
					types: ["node"],
				},
				include: ["**/*.ts", "**/*.mts"],
			}),
		)
		// The compiler exits with an error because of the wrong lines; its output holds what it found.
		const { stdout } = spawnSync(
			join(repoRoot, "node_modules", ".bin", "effect-tsgo"),
			["tsc", "--pretty", "false", "-p", "tsconfig.json"],
			{ cwd: directory, encoding: "utf8", timeout: 60_000 },
		)
		expect(docsExampleErrors(examples, stdout)).toEqual([
			"wrong.mts: TS2322 Type 'string' is not assignable to type 'number'.",
			expect.stringMatching(/^wrong\.mts: TS2322 Type 'number' is not assignable to type /u),
		])
	},
)

it(
	"runs the Promise client and the channel bridge helpers from an install without effect or any other package",
	{ timeout: 45_000, tags: ["acceptance"] },
	async () => {
		const bare = join(scratch, "bare")
		await mkdir(bare)
		await writeFile(
			join(bare, "package.json"),
			'{"name":"checkfu-bare-user","private":true,"type":"module"}',
		)
		installTarballs(bare, [sdkTarball])
		await expect(stat(join(bare, "node_modules", "effect"))).rejects.toMatchObject({
			code: "ENOENT",
		})
		const { stdout } = await execute(
			consumerNode,
			[
				"--input-type=module",
				"--eval",
				`import Checkfu, { NotFoundError } from "@checkfu/sdk"
import { channelBridgeOptions } from "@checkfu/sdk/ChannelBridge"
const seen = []
const client = new Checkfu({
	apiKey: "ck_bare",
	baseURL: "http://127.0.0.1:9",
	maxRetries: 0,
	fetch: async (input, init) => {
		const request = new Request(input, init)
		seen.push(request.method + " " + new URL(request.url).pathname)
		if (request.url.endsWith("/v1/agents/agent_missing")) {
			return Response.json(
				{ type: "error", error: { type: "not_found_error", message: "No such agent." } },
				{ status: 404 },
			)
		}
		return Response.json({ data: [{ id: "agent_1" }], next_page: null })
	},
})
const ids = []
for await (const agent of client.agents.list()) ids.push(agent.id)
const missing = await client.agents.retrieve("agent_missing").catch((error) => error instanceof NotFoundError)
const bridge = channelBridgeOptions("https://bridge.example.com/reply").reply_url
console.log(JSON.stringify({ ids, missing, seen, bridge }))`,
			],
			{ cwd: bare, env: env(), timeout: 10_000 },
		)
		expect(JSON.parse(stdout)).toEqual({
			ids: ["agent_1"],
			missing: true,
			seen: ["GET /v1/agents", "GET /v1/agents/agent_missing"],
			bridge: "https://bridge.example.com/reply",
		})
		// The declarations of the Promise and fetch clients must compile without effect installed.
		await writeFile(join(bare, "Consumer.ts"), bareTypeConsumer)
		await writeFile(join(bare, "FetchConsumer.ts"), fetchTypeConsumer)
		await writeFile(
			join(bare, "tsconfig.json"),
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
					exactOptionalPropertyTypes: true,
				},
				include: ["Consumer.ts"],
			}),
		)
		execFileSync("bun", ["x", "effect-tsgo", "tsc", "-p", join(bare, "tsconfig.json")], {
			cwd: repoRoot,
			stdio: "inherit",
			timeout: 30_000,
		})
		await writeFile(
			join(bare, "tsconfig.fetch.json"),
			JSON.stringify({ extends: "./tsconfig.json", include: ["FetchConsumer.ts"] }),
		)
		const diagnostics = execFileSync(
			"bun",
			["x", "effect-tsgo", "tsc", "--extendedDiagnostics", "-p", join(bare, "tsconfig.fetch.json")],
			{ cwd: repoRoot, encoding: "utf8", timeout: 30_000 },
		)
		// One call resolves the types of its own operation; those of every operation took 2,090,018.
		expect(Number(/^Instantiations:\s+(\d+)$/mu.exec(diagnostics)?.[1])).toBeLessThan(500_000)
	},
)

const fetchTypeConsumer = `import { createFetchClient, inboundBindingsRevoke } from "@checkfu/sdk/fetch"
export const revoked = createFetchClient()(inboundBindingsRevoke, { path: { binding_id: "x" } })
`

const bareTypeConsumer = `import Checkfu, { NotFoundError, secret } from "@checkfu/sdk"
import type { SessionEvent } from "@checkfu/sdk"

export const spent = async (client: Checkfu): Promise<number | null> => {
	const page = await client.usage.list({ group_by: "model" })
	return (await page.getNextPage()).totals.cost_micro_usd
}

export const run = async (client: Checkfu): Promise<string> => {
	const agent = await client.agents.create({ name: "Typed", model: "model-id" })
	const environment = await client.environments.create({ name: "Typed" })
	const session = await client.sessions.create({ agent: agent.id, environment_id: environment.id })
	await client.vaults.credentials.create("vlt_1", {
		auth: {
			type: "static_secret",
			token: secret("token-value"),
			scope: { match: "exact", targets: ["https://example.com/mcp"] },
			send: { type: "header", name: "Authorization", value: "Bearer {token}" },
		},
	})
	const seen: Array<SessionEvent["type"]> = []
	for await (const event of client.sessions.events.stream(session.id, {}, { onOpen: () => {} })) {
		if (event.type === "unknown_event") continue
		seen.push(event.type)
		if (event.type === "session.status_idle") break
	}
	for await (const each of client.agents.list({ limit: 5 })) seen.length += each.name.length
	try {
		await client.agents.retrieve("agent_missing")
	} catch (error) {
		if (error instanceof NotFoundError) return error.message
	}
	return seen.join(",")
}
`
