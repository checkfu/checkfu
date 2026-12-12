import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS } from "./PiSessionStack.ts"
import { apiAt, sleep, startAlchemyDev, userMessage } from "./WorkerdStack.ts"

const PAUSED = { status: 409, body: { error: { code: "workspace_paused" } } }

it(
	"starts no turn or automation run in a paused workspace, leaves another alone, and resumes",
	{ timeout: 900_000, tags: ["acceptance"] },
	async () => {
		const model = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: "Done." }))
		const gitHub = await startFakeGitHubServer([])
		const worker = await startAlchemyDev(model.baseUrl, gitHub.baseUrl, undefined, {
			waitForApply: true,
			startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
			fixture: {
				config: "apps/api/test/workerd/TurnBudgetFixture.stack.ts",
				stack: "TurnBudgetFixture",
				worker: "ApiWorker",
			},
		})
		const { apiJson } = apiAt(() => worker.baseUrl)
		const created = async (path: string, body: unknown, workspace?: string): Promise<string> => {
			const headers = workspace === undefined ? {} : { [WORKSPACE_HEADER]: workspace }
			const made = await apiJson<{ readonly id: string }>(path, { method: "POST", body, headers })
			expect(made.status, path).toBe(201)
			return made.body.id
		}
		const prepare = async (name: string) => {
			const workspace = await created("/v1/workspaces", { name })
			const headers = { [WORKSPACE_HEADER]: workspace }
			const agent = await created(
				"/v1/agents",
				{ name, harness: "pi", model: "gpt-4o-mini" },
				workspace,
			)
			const environment_id = await created("/v1/environments", { name }, workspace)
			const session = await created("/v1/sessions", { agent, environment_id }, workspace)
			const automation = await created(
				"/v1/automations",
				{ name, start: "done", nodes: { done: { type: "end", result: "Done" } } },
				workspace,
			)
			const turn = () =>
				apiJson(`/v1/sessions/${session}/events`, {
					method: "POST",
					body: { events: [userMessage("Go")] },
					headers,
				})
			const run = () => apiJson(`/v1/automations/${automation}/run`, { method: "POST", headers })
			const settled = async () => {
				const deadline = Date.now() + 60_000
				for (;;) {
					const [current, runs] = await Promise.all([
						apiJson<{ readonly status: string; readonly turn: number }>(`/v1/sessions/${session}`, {
							headers,
						}),
						apiJson<{ readonly data: ReadonlyArray<{ readonly status: string }> }>(
							`/v1/automations/${automation}/runs`,
							{ headers },
						),
					])
					const state = {
						session: current.body.status,
						turn: current.body.turn,
						runs: runs.body.data.map(({ status }) => status),
					}
					if (state.session === "idle" || Date.now() > deadline) {
						return state
					}
					await sleep(200)
				}
			}
			const admit = (new_work: "allowed" | "paused") =>
				apiJson(`/v1/workspaces/${workspace}`, {
					method: "POST",
					body: { admission: { new_work } },
				})
			return { turn, run, settled, admit }
		}
		try {
			const paused = await prepare("Paused")
			const open = await prepare("Open")
			expect(await paused.admit("paused")).toMatchObject({
				status: 200,
				body: { admission: { new_work: "paused" } },
			})

			expect(await paused.turn()).toMatchObject(PAUSED)
			expect(await paused.run()).toMatchObject(PAUSED)
			expect(await paused.settled()).toEqual({ session: "idle", turn: 0, runs: [] })
			expect(model.requests).toHaveLength(0)

			expect((await open.turn()).status).toBe(200)
			expect((await open.run()).status).toBe(201)
			await expect
				.poll(open.settled, { timeout: 60_000 })
				.toMatchObject({ turn: 1, runs: ["succeeded"] })

			expect((await paused.admit("allowed")).status).toBe(200)
			expect((await paused.turn()).status).toBe(200)
			expect((await paused.run()).status).toBe(201)
			await expect
				.poll(paused.settled, { timeout: 60_000 })
				.toMatchObject({ session: "idle", turn: 1, runs: ["succeeded"] })
		} finally {
			try {
				await worker.stop()
			} finally {
				await Promise.all([model.close(), gitHub.close()])
			}
		}
	},
)
