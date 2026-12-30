import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { projectLockfileName } from "@checkfu/authoring/lockfile"
import { Checkfu } from "@checkfu/sdk"
import { strFromU8, unzipSync } from "fflate"
import { beforeEach, expect, it } from "vitest"
import { codingMcpClient, installCodingClients } from "../../api/test/workerd/CodingClients.ts"
import { startToolPauseFixture } from "../../api/test/workerd/ToolPauseFixture.ts"
import { TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

let fixture: Awaited<ReturnType<typeof startToolPauseFixture>>

beforeEach(async ({ signal }) => {
	fixture = await startToolPauseFixture(signal)
	return fixture.close
}, 360_000)

const unpackProject = async (zip: string, project: string, file: string) => {
	const archive = unzipSync(new Uint8Array(await readFile(zip)))
	expect(Object.keys(archive).sort()).toEqual([file, projectLockfileName].sort())
	const bytes = archive[file]
	const lock = archive[projectLockfileName]
	assert.ok(bytes && lock)
	const definition = strFromU8(bytes)
	expect(definition).not.toContain(TEST_API_KEY)
	expect(strFromU8(lock)).not.toContain(TEST_API_KEY)
	expect(JSON.parse(strFromU8(lock)) as unknown).toMatchObject({
		version: 3,
		workspace_id: "ws_default",
	})
	const path = join(project, file)
	await mkdir(dirname(path), { recursive: true })
	await writeFile(join(project, projectLockfileName), lock)
	await writeFile(path, bytes)
	return { definition, path }
}

it.skipIf(!required && !chrome)(
	"applies downloaded Agent and Automation projects to their original saved resources with the installed CLI",
	{
		timeout: 180_000,
		tags: ["acceptance"],
	},
	async ({ signal }) => {
		assert.ok(chrome)
		const directory = await mkdtemp(join(tmpdir(), "automation-export-"))
		const cleanup = [() => rm(directory, { recursive: true, force: true })]
		try {
			const installed = await installCodingClients()
			cleanup.unshift(installed.close)
			const owner = new Checkfu({
				dangerouslyAllowBrowser: true,
				baseURL: fixture.baseUrl,
				apiKey: TEST_API_KEY,
			})
			cleanup.unshift(() => owner.close())
			const agent = await owner.agents.retrieve(fixture.agentId)
			const original = await owner.automations.create(
				{
					name: "Monthly reading review",
					agent: fixture.agentId,
					environment_id: fixture.environmentId,
					approvals: "wait",
					start: "review",
					nodes: {
						review: {
							type: "if",
							cases: [
								{
									when: {
										all: [{ value: "{{trigger.body.has_updates}}", op: "equals", to: true }],
									},
									then: "label_books",
								},
							],
							else: null,
						},
						label_books: {
							type: "each",
							items: "{{trigger.body.titles}}",
							max_items: 3,
							concurrency: 2,
							do: {
								type: "code",
								script: "return { title: trigger.item, position: trigger.index + 1 };",
							},
							then: { out: "done", error: null },
						},
						done: {
							type: "end",
							result:
								"Reviewed {{nodes.label_books.output.0.title}} and {{nodes.label_books.output.1.title}}.",
						},
					},
					initial_events: [
						{
							type: "user.message",
							content: [{ type: "text", text: "Review the reading list." }],
						},
					],
				},
				{ idempotencyKey: "create-monthly-reading-review" },
			)
			const stem = `monthly-reading-review--${original.id}`
			await withDashboard(
				(input, init) => {
					const request = new Request(input, init)
					const { pathname, search } = new URL(request.url)
					return fetch(new Request(fixture.baseUrl + pathname + search, request))
				},
				(origin) =>
					withChrome(chrome, async (browser) => {
						const { send, evaluate } = browser
						let completedDownloads = 0
						const stopListening = browser.onDownloadProgress((params) => {
							if (params["state"] === "completed") {
								completedDownloads++
							}
						})
						const downloadProject = async (label: string) => {
							const previous = completedDownloads
							await until(
								() =>
									evaluate<boolean>(`(() => {
										const button = [...document.querySelectorAll('button')].find(
											control => control.textContent === ${JSON.stringify(label)},
										);
										if (!button || button.disabled) return false;
										button.click();
										return true;
									})()`),
								label,
							)
							await until(
								() => completedDownloads === previous + 1,
								"the browser to finish the ZIP download",
							)
						}
						try {
							await send("Browser.setDownloadBehavior", {
								behavior: "allow",
								eventsEnabled: true,
								downloadPath: directory,
							})
							await send("Page.navigate", { url: `${origin}/automations/${original.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await evaluate("document.querySelector('button[type=submit]').click()")
							await downloadProject("Export as code")
							await until(
								() =>
									evaluate<boolean>(`[...document.querySelectorAll('main [role="status"]')].some(
									(status) => status.textContent.includes('Unzip') &&
										status.querySelector('code')?.textContent === 'checkfu apply . --dry-run'
								)`),
								"the CLI preview command after export",
								5000,
							)
							await send("Page.navigate", { url: `${origin}/agents/${agent.id}` })
							await downloadProject("Export as code")
						} finally {
							stopListening()
						}
					}),
				TEST_API_KEY,
				fixture.baseUrl,
			)
			const project = join(directory, "automation")
			const { definition, path } = await unpackProject(
				join(directory, `${stem}.zip`),
				project,
				`automations/${stem}.yaml`,
			)
			expect(definition).toContain("approvals: wait")

			const { applyProject } = await installed.connect(
				fixture.baseUrl,
				fixture.agentId,
				fixture.environmentId,
				signal,
			)
			const readOriginal = () => owner.automations.retrieve(original.id)
			expect(await applyProject(project, "--dry-run")).toMatchObject([
				{ action: "unchanged", id: original.id },
			])
			const updatedName = "Friday reading review"
			expect(definition).toContain("name: Monthly reading review")
			expect(definition).toContain("start: review")
			const loop = original.nodes?.label_books
			assert.ok(loop?.type === "each" && loop.do.type === "code")
			expect(definition).toContain(loop.do.script)
			const script = loop.do.script.replace("+ 1", "+ 10")
			await writeFile(
				path,
				definition
					.replace("name: Monthly reading review", `name: ${updatedName}`)
					.replace(loop.do.script, script),
			)
			expect(await applyProject(project, "--dry-run")).toMatchObject([
				{ action: "update", id: original.id },
			])
			expect(await readOriginal()).toMatchObject({ name: original.name, nodes: original.nodes })
			expect(await applyProject(project, "--yes")).toMatchObject([
				{ action: "update", id: original.id },
			])
			expect(await readOriginal()).toMatchObject({
				name: updatedName,
				agent: original.agent,
				environment_id: original.environment_id,
				approvals: "wait",
				initial_events: original.initial_events,
				start: original.start,
				nodes: { ...original.nodes, label_books: { ...loop, do: { ...loop.do, script } } },
			})
			expect((await owner.automations.list()).data.map(({ id }) => id)).toEqual([original.id])
			expect(await applyProject(project, "--dry-run")).toMatchObject([
				{ action: "unchanged", id: original.id },
			])
			const address = await until(fixture.mcpAddress, "the management MCP endpoint")
			const mcp = await codingMcpClient(
				`${address}/mcp`,
				fixture.baseUrl,
				agent.id,
				fixture.environmentId,
			)
			cleanup.unshift(mcp.close)
			const run = await mcp.runWorkflow(original.id, {
				has_updates: true,
				titles: ["River Maps", "City Walks"],
			})
			await expect
				.poll(() => owner.automationRuns.retrieve(run.id), { timeout: 20_000 })
				.toMatchObject({
					automation_id: original.id,
					session_id: null,
					status: "succeeded",
					result: "Reviewed River Maps and City Walks.",
					steps: [
						{ node: "review", exit: "case_1" },
						{
							node: "label_books",
							exit: "out",
							output: [
								{ position: 10, title: "River Maps" },
								{ position: 11, title: "City Walks" },
							],
						},
						{ node: "done" },
					],
				})
			expect(fixture.calls).toEqual([])
			const agentProject = join(directory, "agent")
			const exported = await unpackProject(
				join(directory, "reading-list-helper.zip"),
				agentProject,
				"agents/reading-list-helper.md",
			)
			const nextAgentName = "Reading room catalog helper"
			const originalAgentName = `name: ${agent.name}`
			expect(await applyProject(agentProject, "--dry-run")).toMatchObject([
				{ action: "unchanged", id: agent.id },
			])
			expect(exported.definition).toContain(originalAgentName)
			await writeFile(
				exported.path,
				exported.definition.replace(originalAgentName, `name: ${nextAgentName}`),
			)
			expect(await applyProject(agentProject, "--dry-run")).toMatchObject([
				{ action: "update", id: agent.id },
			])
			expect((await owner.agents.retrieve(agent.id)).version).toBe(agent.version)
			expect(await applyProject(agentProject, "--yes")).toMatchObject([
				{ action: "update", id: agent.id },
			])
			expect(await owner.agents.retrieve(agent.id)).toMatchObject({
				name: nextAgentName,
				version: agent.version + 1,
				model: agent.model,
				tools: agent.tools,
			})
			expect((await owner.agents.list()).data.map(({ id }) => id)).toEqual([agent.id])
			expect((await readOriginal()).agent).toEqual(original.agent)
			expect(await applyProject(agentProject, "--dry-run")).toMatchObject([
				{ action: "unchanged", id: agent.id },
			])
		} finally {
			await Promise.all(cleanup.map((close) => close()))
		}
	},
)
