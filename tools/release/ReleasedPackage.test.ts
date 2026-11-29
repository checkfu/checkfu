import { execFile, execFileSync } from "node:child_process"
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import * as Schema from "effect/Schema"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"
import { TEST_API_KEY } from "../../apps/mcp/test/helpers/McpHarness.ts"
import { Checkfu } from "@checkfu/sdk"
import { SendSessionEventsResponse } from "@checkfu/sdk/Api"
import { repoRoot, stageVerificationPackages } from "./Build.ts"
import { fetchReleasedClients, releasedClients } from "./ReleasedClients.ts"
import {
	consumerNode,
	consumerEnv as env,
	installTarballs,
	withTestApi,
	runIntegrationExamples,
} from "./PackageConsumer.ts"

const execute = promisify(execFile)
const decodeResourceId = Schema.decodeSync(
	Schema.fromJsonString(Schema.Struct({ id: Schema.String })),
)
let scratch: string
let recordIntegrity: string
let cli: string
beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), "checkfu-released-clients-"))
	const { candidate, paths } = await stageVerificationPackages(join(scratch, "packages"))
	recordIntegrity = candidate.integrity
	const current = join(scratch, "current-cli")
	await mkdir(current)
	await writeFile(join(current, "package.json"), '{"name":"current-cli-user","private":true}')
	installTarballs(current, [paths[0]])
	cli = join(current, "node_modules", "checkfu", "bin", "checkfu.mjs")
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
		await copyFile(
			fileURLToPath(new URL("fixtures/ReleasedTypes.ts", import.meta.url)),
			join(previous, "ReleasedTypes.ts"),
		)
		const configPath = join(previous, "tsconfig.json")
		await writeFile(
			configPath,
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
		const receipts = join(previous, "tool-result-receipts.json")
		await writeFile(
			receipts,
			JSON.stringify(
				[
					[],
					[
						{ type: "text" as const, text: "one" },
						{ type: "text" as const, text: "two" },
					],
				].map((content) => {
					const response = {
						data: [
							{
								type: "user.custom_tool_result" as const,
								id: "receipt",
								processed_at: Schema.decodeSync(Schema.DateTimeUtcFromString)(
									"2026-11-29T00:00:00.000Z",
								),
								custom_tool_use_id: "use",
								content,
							},
						],
					}
					const codec = Schema.toCodecJson(SendSessionEventsResponse)
					const wire = Schema.encodeSync(codec)(response)
					expect(Schema.decodeSync(codec)(wire)).toEqual(response)
					return { content, wire }
				}),
			),
		)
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
			const { stdout: result } = await run(fixture, [url, TEST_API_KEY, agent.id, receipts])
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
