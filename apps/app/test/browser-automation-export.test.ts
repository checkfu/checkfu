import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { projectLockfileName } from "@checkfu/authoring/lockfile"
import { Checkfu } from "@checkfu/sdk"
import { strFromU8, unzipSync } from "fflate"
import { expect, it } from "vitest"
import { installCodingClients } from "../../api/test/workerd/CodingClients.ts"
import { startToolPauseFixture } from "../../api/test/workerd/ToolPauseFixture.ts"
import { TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome)(
	"opens a downloaded Automation project with the installed CLI and updates the original Automation",
	{ timeout: 180_000, tags: ["acceptance", "browser-automation-export"] },
	async ({ signal, task }) => {
		assert.ok(chrome)
		const directory = await mkdtemp(join(tmpdir(), "automation-export-"))
		const cleanup = [() => rm(directory, { recursive: true, force: true })]
		try {
			const fixture = await startToolPauseFixture(signal)
			cleanup.unshift(fixture.close)
			const installed = await installCodingClients()
			cleanup.unshift(installed.close)
			Object.assign(task.meta, {
				packages: installed.evidence,
				candidateIntegrity: installed.candidateIntegrity,
			})
			const owner = new Checkfu({ baseUrl: fixture.baseUrl, apiKey: TEST_API_KEY })
			const original = await owner.waitForPending(
				await owner.automations.create(
					{
						name: "Monthly reading review",
						agent: fixture.agentId,
						environment_id: fixture.environmentId,
						start: "review",
						nodes: {
							review: {
								type: "if",
								cases: [
									{
										when: {
											all: [{ value: "{{trigger.body.has_updates}}", op: "equals", to: true }],
										},
										then: "done",
									},
								],
								else: null,
							},
							done: { type: "end", result: "Reading list reviewed." },
						},
						initial_events: [
							{
								type: "user.message",
								content: [{ type: "text", text: "Review the reading list." }],
							},
						],
					},
					{ idempotencyKey: "create-monthly-reading-review" },
				),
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
						let downloaded = false
						const stopListening = browser.onDownloadProgress((params) => {
							if (params["state"] === "completed") {
								downloaded = true
							}
						})
						try {
							await send("Browser.setDownloadBehavior", {
								behavior: "allow",
								eventsEnabled: true,
								downloadPath: directory,
							})
							await send("Page.navigate", { url: `${origin}/automations/${original.id}` })
							await enterDashboardKey(browser, TEST_API_KEY)
							await evaluate("document.querySelector('button[type=submit]').click()")
							await until(
								() =>
									evaluate<boolean>(`(() => {
									const button = [...document.querySelectorAll('button')].find((control) => control.textContent === 'Export as code');
									if (!button || button.disabled) return false;
									button.click();
									return true;
								})()`),
								"an enabled export action",
							)
							await until(() => downloaded, "the browser to finish the ZIP download")
							await until(
								() =>
									evaluate<boolean>(`[...document.querySelectorAll('main [role="status"]')].some(
									(status) => status.textContent.includes('Unzip') &&
										status.querySelector('code')?.textContent === 'checkfu apply . --dry-run'
								)`),
								"the CLI preview command after export",
								5000,
							)
						} finally {
							stopListening()
						}
					}),
				TEST_API_KEY,
				fixture.baseUrl,
			)
			const archive = unzipSync(new Uint8Array(await readFile(join(directory, `${stem}.zip`))))
			const file = `automations/${stem}.yaml`
			expect(Object.keys(archive).sort()).toEqual([file, projectLockfileName].sort())
			const definitionBytes = archive[file]
			const lock = archive[projectLockfileName]
			assert.ok(definitionBytes && lock)
			const definition = strFromU8(definitionBytes)
			expect(definition).not.toContain(TEST_API_KEY)
			expect(strFromU8(lock)).not.toContain(TEST_API_KEY)
			const project = join(directory, "project")
			await mkdir(join(project, "automations"), { recursive: true })
			await writeFile(join(project, projectLockfileName), lock)
			await writeFile(join(project, file), definitionBytes)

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
			await writeFile(
				join(project, file),
				definition.replace("name: Monthly reading review", `name: ${updatedName}`),
			)
			expect(await applyProject(project, "--dry-run")).toMatchObject([
				{ action: "update", id: original.id },
			])
			expect((await readOriginal()).name).toBe(original.name)
			expect(await applyProject(project, "--yes")).toMatchObject([
				{ action: "update", id: original.id },
			])
			expect(await readOriginal()).toMatchObject({
				name: updatedName,
				agent: original.agent,
				environment_id: original.environment_id,
				initial_events: original.initial_events,
				start: original.start,
				nodes: original.nodes,
			})
			expect((await owner.automations.list()).data.map(({ id }) => id)).toEqual([original.id])
			expect(await applyProject(project, "--dry-run")).toMatchObject([
				{ action: "unchanged", id: original.id },
			])
		} finally {
			await Promise.all(cleanup.map((close) => close()))
		}
	},
)
