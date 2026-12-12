import assert from "node:assert/strict"
import { Checkfu } from "@checkfu/sdk"
import { expect, it } from "vitest"
import { startAlchemyDev, TEST_API_KEY } from "../../api/test/workerd/WorkerdStack.ts"
import { enterDashboardKey, until, withChrome } from "./helpers/Chrome.ts"
import { connectionControls } from "./helpers/ConnectionControls.ts"
import { withDashboard } from "./helpers/Dashboard.ts"

const chrome = process.env["CHROME_PATH"]
const required = process.env["CHECKFU_REQUIRE_BROWSER"] === "1"

it.skipIf(!required && !chrome).for([
	{ scope: "in the workflow", inline: false },
	{ scope: "in an inline path", inline: true },
])(
	"loads and deletes a stored output $scope even without a delivery",
	{ timeout: 600_000, tags: ["acceptance"] },
	async ({ inline }, { signal }) => {
		assert.ok(chrome)
		const worker = await startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
			signal,
			waitForApply: true,
			startupTimeoutMs: 480_000,
			fixture: {
				config: "apps/api/test/workerd/AutomationWorkflowRestartFixture.stack.ts",
				stack: "AutomationWorkflowRestartFixture",
				worker: "ApiWorker",
			},
		})
		const sdk = new Checkfu({
			baseURL: worker.baseUrl,
			apiKey: TEST_API_KEY,
			dangerouslyAllowBrowser: true,
		})
		try {
			const automation = await sdk.automations.create({
				name: "Store a detailed result",
				start: inline ? "checks" : "script",
				nodes: {
					script: {
						type: "code",
						script: 'return { report: "Line of detail. ".repeat(1024) + "End of report." };',
						then: { out: "done", error: null },
					},
					done: { type: "end", result: "Report ready" },
					...(inline
						? {
								checks: {
									type: "parallel",
									branches: {
										detailed: { type: "inline", start: "script" },
										inventory: { type: "inline", start: "available" },
									},
									then: { out: "joined", error: null },
								},
								available: { type: "end", result: "Available" },
								joined: { type: "end", result: "Report ready" },
							}
						: {}),
				},
			})
			const queued = await sdk.automations.run(automation.id)
			const saved = await until(async () => {
				const run = await sdk.automationRuns.retrieve(queued.id)
				return run.status === "succeeded" ? run : undefined
			}, "the completed report workflow")
			const branchId = saved.steps?.[0]?.branch_runs?.["detailed"]
			if (inline && branchId === undefined) {
				throw new Error("The completed run has no detailed branch trace.")
			}
			const branch = branchId === undefined ? undefined : { branch_id: branchId }
			const steps =
				branch === undefined
					? saved.steps
					: (await sdk.automationRuns.retrieve(queued.id, branch)).branch_steps?.steps
			if (inline) {
				expect(saved.steps?.every((step) => step.stored_output === undefined)).toBe(true)
			}
			expect(steps?.[0]?.stored_output).toMatchObject({
				size_bytes: expect.any(Number),
				preview: expect.stringContaining("Line of detail."),
			})
			await expect(sdk.automationRuns.delivery(queued.id)).rejects.toMatchObject({ status: 404 })
			const requests: Array<string> = []
			const proxy: typeof fetch = (input, init) => {
				const request = new Request(input, init)
				const { pathname, search } = new URL(request.url)
				if (pathname.endsWith("/steps/1/output")) {
					requests.push(pathname)
				}
				return fetch(new Request(worker.baseUrl + pathname + search, request))
			}
			await withDashboard(
				proxy,
				(dashboard) =>
					withChrome(chrome, async (browser) => {
						const { send, evaluate } = browser
						const { click, text } = connectionControls(browser)
						await send("Page.navigate", {
							url: `${dashboard}/automations/${automation.id}/runs/${saved.run}`,
						})
						await enterDashboardKey(browser, TEST_API_KEY)
						await click("Sign in")
						if (inline) {
							await click("Steps in detailed", "summary")
						}
						await text("Line of detail.")
						expect(requests).toEqual([])
						await until(
							() =>
								evaluate<boolean>(`[...document.querySelectorAll('summary')].some((element) => {
								if (!element.textContent.startsWith("Output · ")) return false;
								element.click(); return true;
							})`),
							"expand stored output",
						)
						await text("End of report.")
						const full = JSON.stringify(
							{ report: "Line of detail. ".repeat(1024) + "End of report." },
							null,
							2,
						)
						expect(
							await evaluate<string | undefined>(
								`document.querySelector('details[open] > pre')?.textContent`,
							),
						).toBe(full)
						expect(requests).toEqual([`/v1/automation_runs/${queued.id}/steps/1/output`])
						await click("Delivery input", "summary")
						await text("No stored delivery.")
						await click("Delete stored outputs")
						await click("Keep outputs")
						expect(await sdk.automationRuns.stepOutput(queued.id, 1, branch)).toMatchObject({
							output: { report: expect.stringContaining("End of report.") },
						})
						await click("Delete stored outputs")
						await click("Delete outputs")
						await text("Stored outputs deleted.")
						await text("This output is no longer available.")
						expect(
							await evaluate<boolean>("document.body.innerText.includes('End of report.')"),
						).toBe(false)
						await expect(sdk.automationRuns.stepOutput(queued.id, 1, branch)).rejects.toMatchObject(
							{ status: 404 },
						)
						expect((await sdk.automationRuns.retrieve(queued.id)).result).toBe("Report ready")
					}),
				TEST_API_KEY,
			)
		} finally {
			await sdk.close()
			await worker.stop()
		}
	},
)
