import { execFile } from "node:child_process"
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { integrityOf } from "../../../../tools/release/Build.ts"
import { enterDashboardKey, until, withChrome } from "../../../app/test/helpers/Chrome.ts"
import type { openDevtools } from "../../../app/test/helpers/Chrome.ts"
import { withDashboard } from "../../../app/test/helpers/Dashboard.ts"
import { extract, makeGithubDistribution } from "../../../cli/src/Deployment/Distribution.ts"
import {
	DeploymentRelease,
	RELEASE_SOURCE,
	releaseAsset,
	sha256Digest,
} from "../../../cli/src/Deployment/Release.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startScriptedCustomHarnessServer } from "./ScriptedCustomHarnessServer.ts"
import { REPO_ROOT, TEST_API_KEY, startAlchemyDev } from "./WorkerdStack.ts"

const run = promisify(execFile)
const chrome = process.env["CHROME_PATH"]
const browserRequired = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"
const parkedPrompt = "Fetch test order 42."
const savePrompt = "Save the animal."
const savedText = "marten\n"
const savedReply = "I saved it."
const resultText = "shipped on Tuesday"
const sessionApi = (baseUrl: string) =>
	piSessionHelpers({ baseUrl: () => baseUrl, agentId: () => "", environmentId: () => "" })
const readSdkOutput = Schema.decodeSync(
	Schema.fromJsonString(
		Schema.Struct({
			fileIds: Schema.Array(Schema.String),
			bytes: Schema.String,
		}),
	),
)

const registry = "--registry=https://registry.npmjs.org/"
const readPublishedSdk = Schema.decodeSync(
	Schema.fromJsonString(
		Schema.Struct({
			version: Schema.String.check(
				Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u),
			),
			"dist.integrity": DeploymentRelease.fields.sdk.fields.integrity,
		}),
	),
)

const installPreviousSdk = async (scratch: string, signal: AbortSignal) => {
	const directory = join(scratch, "consumer")
	await mkdir(directory)
	const record = await run(
		"npm",
		[
			"view",
			"@checkfu/sdk@latest",
			"version",
			"dist.integrity",
			"--json",
			"--prefer-online",
			registry,
		],
		{ cwd: directory, timeout: 120_000, signal },
	)
	const published = readPublishedSdk(record.stdout)
	await run(
		"npm",
		[
			"pack",
			`@checkfu/sdk@${published.version}`,
			registry,
			"--ignore-scripts",
			"--pack-destination",
			directory,
		],
		{ cwd: directory, timeout: 120_000, signal },
	)
	const sdk = join(directory, `checkfu-sdk-${published.version}.tgz`)
	const integrity = integrityOf(await readFile(sdk))
	expect(integrity).toBe(published["dist.integrity"])
	await run(
		"npm",
		["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", sdk],
		{
			cwd: directory,
			timeout: 120_000,
			signal,
		},
	)
	const script = join(directory, "session.mjs")
	await writeFile(
		script,
		`import { Checkfu } from "@checkfu/sdk"
const [baseUrl, apiKey, session, file] = process.argv.slice(2)
const client = new Checkfu({ baseUrl, apiKey, maxRetries: 0 })
const output = await client.sessions.outputs.retrieve(session)
const bytes = Buffer.from(await client.files.content(file)).toString("base64")
process.stdout.write(JSON.stringify({ fileIds: output.files.map(({ id }) => id), bytes }))
`,
	)
	const readFileThroughSdk = async (baseUrl: string, session: string, file: string) => {
		const result = await run("node", [script, baseUrl, TEST_API_KEY, session, file], {
			cwd: directory,
			timeout: 30_000,
			signal,
		})
		return readSdkOutput(result.stdout)
	}
	return { readFileThroughSdk, version: published.version, integrity }
}

const withSessionDashboard = <A>(
	executable: string,
	apiFetch: typeof fetch,
	assets: string,
	sessionId: string,
	inspect: (
		browser: Awaited<ReturnType<typeof openDevtools>>,
		contains: (text: string) => Promise<boolean>,
	) => Promise<A>,
): Promise<A> =>
	withDashboard(
		apiFetch,
		(origin) =>
			withChrome(executable, async (browser) => {
				const { send, evaluate } = browser
				const go = () => send("Page.navigate", { url: `${origin}/sessions/${sessionId}` })
				await go()
				await enterDashboardKey(browser, TEST_API_KEY)
				await until(
					() =>
						evaluate<boolean>(
							`[...document.querySelectorAll('button')].some(button => { if (button.textContent.trim() !== 'Sign in' || button.disabled) return false; button.click(); return true; })`,
						),
					"the sign-in button",
				)
				await until(
					() => evaluate<boolean>("!document.querySelector('input[name=key]')"),
					"the signed-in dashboard",
				)
				await go()
				return inspect(browser, (text) =>
					until(
						async () => {
							const body = await evaluate<string>("document.body?.innerText ?? ''")
							if (body.includes("Could not load this page.")) {
								throw new Error(`Dashboard could not load session ${sessionId}.`)
							}
							return body.includes(text)
						},
						text,
						90_000,
					),
				)
			}),
		TEST_API_KEY,
		undefined,
		assets,
	)

it.skipIf(!browserRequired && !chrome)(
	"preserves a saved output and resumes a parked Session across releases",
	{ tags: ["acceptance", "retained-session-upgrade"], timeout: 1_500_000 },
	async ({ signal, task }) => {
		if (chrome === undefined) {
			throw new Error("Set CHROME_PATH to run the retained dashboard during the upgrade rehearsal.")
		}
		const scratch = await mkdtemp(join(tmpdir(), "checkfu-upgrade-"))
		const previousRoot = join(scratch, "previous")
		const alchemyDirectory = join(scratch, "alchemy")
		const candidateAssets = join(scratch, "candidate-dashboard")
		let harness: Awaited<ReturnType<typeof startScriptedCustomHarnessServer>> | undefined
		let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
		try {
			const releaseToken = process.env["CHECKFU_RELEASE_READ_TOKEN"]
			delete process.env["CHECKFU_RELEASE_READ_TOKEN"]
			const distribution = makeGithubDistribution(fetch, releaseToken)
			const retained = await distribution.release(undefined, signal)
			const archive = await distribution.download(
				releaseAsset(retained.tag, RELEASE_SOURCE),
				signal,
			)
			expect(sha256Digest(archive)).toBe(retained.source_digest)
			await mkdir(previousRoot)
			await extract(archive, previousRoot)
			expect(
				sha256Digest(
					await readFile(join(previousRoot, "apps/api/test/persisted/Persisted.lock.json")),
				),
			).toBe(retained.storage_lock_digest)
			await run("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], {
				cwd: previousRoot,
				timeout: 120_000,
				signal,
			})
			const [previousSdk] = await Promise.all([
				installPreviousSdk(scratch, signal),
				run("bun", ["run", "--bun", "--cwd", "apps/app", "build"], {
					cwd: previousRoot,
					timeout: 150_000,
					signal,
					maxBuffer: 4 * 1024 * 1024,
				}),
				run("bun", ["run", "--bun", "--cwd", "apps/app", "build", "--outDir", candidateAssets], {
					cwd: REPO_ROOT,
					timeout: 150_000,
					signal,
					maxBuffer: 4 * 1024 * 1024,
				}),
			])
			Object.assign(task.meta, {
				retainedTag: retained.tag,
				retainedRevision: retained.revision,
				retainedSdkVersion: previousSdk.version,
				retainedSdkIntegrity: previousSdk.integrity,
			})
			const custom = await startScriptedCustomHarnessServer()
			harness = custom
			const registration = custom.registration
			const start = (root: string, stage?: string, storage = alchemyDirectory) =>
				startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", stage, {
					customHarness: registration,
					source: { root, alchemyDirectory: storage },
					startupTimeoutMs: 600_000,
					signal,
				})
			worker = await start(previousRoot)
			const previous = sessionApi(worker.baseUrl)
			const agent = await previous.createResource("/v1/agents", {
				name: "Retained upgrade Agent",
				harness: "custom",
				model: { id: "custom-model-v1" },
				tools: [
					{
						type: "custom",
						name: "lookup_order",
						description: "Ask the user to look up an order.",
						input_schema: { type: "object", properties: { order: { type: "string" } } },
					},
				],
			})
			const environment = await previous.createResource("/v1/environments", { name: "Upgrade" })
			const session = await previous.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
			})
			expect(await previous.replyAfterTurn(session.id, savePrompt, 1)).toBe(savedReply)
			const outputs = await previous.outputsAt(session.id, 1)
			const output = outputs.files.find(({ origin }) => origin.path === "custom.txt")
			if (output === undefined) {
				throw new Error("The retained release did not save its output.")
			}
			expect(await previous.fileBytes(output.id)).toEqual(Buffer.from(savedText))

			// Keep the saved session open in Chrome while a separate session waits for its tool result.
			const browserSession = await previous.createResource("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
			})
			expect(await previous.replyAfterTurn(browserSession.id, savePrompt, 1)).toBe(savedReply)

			const eventsPath = `/v1/sessions/${session.id}/events`
			const parked = await previous.apiJson(eventsPath, {
				method: "POST",
				body: {
					events: [{ type: "user.message", content: [{ type: "text", text: parkedPrompt }] }],
				},
			})
			expect(parked.status).toBe(200)
			await expect
				.poll(
					async () =>
						(await previous.listAllEvents(session.id)).findLast(
							({ type }) => type === "session.status_idle",
						)?.stop_reason?.type,
					{ timeout: 60_000 },
				)
				.toBe("requires_action")
			const history = await previous.listAllEvents(session.id)
			const tool = history.find(({ type }) => type === "agent.custom_tool_use")?.tool_use_id
			const pendingMessage = history.findLast(({ type }) => type === "user.message")
			if (tool === undefined || pendingMessage === undefined) {
				throw new Error("The retained release did not park the expected tool call.")
			}
			expect(pendingMessage.processed_at).toBeNull()
			const stage = worker.stage
			const priorWorker = worker
			let dashboardTarget: typeof priorWorker | undefined = priorWorker
			const forward: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const url = new URL(request.url)
				if (dashboardTarget === undefined) {
					return Promise.resolve(new Response("Upgrade in progress", { status: 503 }))
				}
				return fetch(new Request(dashboardTarget.baseUrl + url.pathname + url.search, request))
			}
			await withSessionDashboard(
				chrome,
				forward,
				join(previousRoot, "apps/app/dist"),
				browserSession.id,
				async ({ evaluate }, contains) => {
					await contains(savedReply)
					const documentTimeOrigin = await evaluate<number>("performance.timeOrigin")
					dashboardTarget = undefined
					await priorWorker.halt()
					worker = await start(REPO_ROOT, stage)

					const candidate = sessionApi(worker.baseUrl)
					expect(await candidate.listAllEvents(session.id)).toEqual(history)
					const filtered = await candidate.apiJson<{ data: ReadonlyArray<{ id: string }> }>(
						`/v1/sessions?agent_id=${encodeURIComponent(agent.id)}&agent_version=1`,
					)
					expect(filtered.status).toBe(200)
					expect(filtered.body.data.map(({ id }) => id).sort()).toEqual(
						[browserSession.id, session.id].sort(),
					)
					expect((await candidate.outputsAt(session.id, 1)).files).toContainEqual(output)
					expect(await candidate.fileBytes(output.id)).toEqual(Buffer.from(savedText))
					expect(
						await previousSdk.readFileThroughSdk(worker.baseUrl, session.id, output.id),
					).toEqual({
						fileIds: [output.id],
						bytes: Buffer.from(savedText).toString("base64"),
					})
					const answer = () =>
						candidate.apiJson(eventsPath, {
							method: "POST",
							headers: { "idempotency-key": "retained-tool-result" },
							body: {
								events: [
									{
										type: "user.custom_tool_result",
										custom_tool_use_id: tool,
										content: [{ type: "text", text: resultText }],
									},
								],
							},
						})
					const accepted = await answer()
					expect(accepted.status).toBe(200)
					expect(await answer()).toEqual(accepted)
					await expect
						.poll(
							async () =>
								(await candidate.listAllEvents(session.id)).findLast(
									({ type }) => type === "session.status_idle",
								)?.stop_reason?.type,
							{ timeout: 60_000 },
						)
						.toBe("end_turn")
					const continued = await candidate.listAllEvents(session.id)
					const processedAt = continued.find(({ id }) => id === pendingMessage.id)?.processed_at
					expect(typeof processedAt).toBe("string")
					expect(continued.slice(0, history.length)).toEqual(
						history.map((event) =>
							event.id === pendingMessage.id ? { ...event, processed_at: processedAt } : event,
						),
					)
					expect(continued.filter(({ type }) => type === "user.custom_tool_result")).toHaveLength(1)
					expect(
						continued
							.filter(({ type }) => type === "agent.message")
							.map(({ content }) => content?.[0]?.text),
					).toEqual([savedReply, `Order result: ${resultText}`])
					expect(
						custom.calls.filter(({ input }) => input === parkedPrompt).map(({ step }) => step),
					).toEqual([1, 2])
					dashboardTarget = worker
					const newReply = "I will remember the marten."
					expect(await candidate.replyAfterTurn(browserSession.id, "Remember the marten.", 2)).toBe(
						newReply,
					)
					await contains(newReply)
					expect(await evaluate<number>("performance.timeOrigin")).toBe(documentTimeOrigin)
					await withSessionDashboard(
						chrome,
						forward,
						candidateAssets,
						session.id,
						async (_browser, candidateContains) => {
							await candidateContains(savedReply)
							await candidateContains(`Order result: ${resultText}`)
						},
					)
					await worker.halt()
					const restoredState = join(scratch, "restored")
					await cp(alchemyDirectory, restoredState, { recursive: true })
					await rename(alchemyDirectory, join(scratch, "before-restore"))
					worker = await start(previousRoot, stage, restoredState)
					const rolledBack = sessionApi(worker.baseUrl)
					expect(await rolledBack.listAllEvents(session.id)).toEqual(continued)
					expect(await rolledBack.fileBytes(output.id)).toEqual(Buffer.from(savedText))
				},
			)
		} finally {
			try {
				await worker?.stop()
			} finally {
				await harness?.close()
				await rm(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
			}
		}
	},
)
