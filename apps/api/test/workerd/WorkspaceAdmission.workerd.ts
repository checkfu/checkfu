import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS } from "./PiSessionStack.ts"
import { apiAt, sleep, startAlchemyDev, userMessage } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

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
			const agent = await created("/v1/agents", { name, model: TEST_MODEL }, workspace)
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
			return { workspace, turn, run, settled, admit }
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

			// Workspace-scoped named API keys cannot enumerate, create, or mutate foreign workspaces,
			// and forged tenant-routed cfk_ keys fail closed with 401.
			const scopedKey = await apiJson<{ readonly secret: string }>("/v1/api_keys", {
				method: "POST",
				body: { name: "paused-scoped", workspace_id: paused.workspace },
			})
			expect(scopedKey.status).toBe(201)
			const scoped = { authorization: `Bearer ${scopedKey.body.secret}` }

			const listedScoped = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
				"/v1/workspaces",
				{ headers: scoped },
			)
			expect(listedScoped.status).toBe(200)
			expect(listedScoped.body.data.map(({ id }) => id)).toEqual([paused.workspace])

			const filteredMatch = await apiJson<{
				readonly data: ReadonlyArray<{ readonly id: string }>
			}>("/v1/workspaces?name=paused", { headers: scoped })
			expect(filteredMatch.status).toBe(200)
			expect(filteredMatch.body.data.map(({ id }) => id)).toEqual([paused.workspace])

			const filteredMiss = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
				"/v1/workspaces?name=open",
				{ headers: scoped },
			)
			expect(filteredMiss.status).toBe(200)
			expect(filteredMiss.body.data).toEqual([])

			const ownWorkspace = await apiJson<{ readonly id: string }>(
				`/v1/workspaces/${paused.workspace}`,
				{ headers: scoped },
			)
			expect(ownWorkspace.status).toBe(200)
			expect(ownWorkspace.body.id).toBe(paused.workspace)

			const renamedOwn = await apiJson<{ readonly name: string }>(
				`/v1/workspaces/${paused.workspace}`,
				{ method: "POST", body: { name: "Paused Renamed" }, headers: scoped },
			)
			expect(renamedOwn.status).toBe(200)
			expect(renamedOwn.body.name).toBe("Paused Renamed")

			const crossHeader = await apiJson("/v1/agents", {
				headers: { ...scoped, [WORKSPACE_HEADER]: open.workspace },
			})
			expect(crossHeader.status).toBe(403)

			const forbiddenCrossTenant: ReadonlyArray<readonly [string, string, unknown?]> = [
				["POST", "/v1/workspaces", { name: "Unauthorized" }],
				["GET", `/v1/workspaces/${open.workspace}`],
				["POST", `/v1/workspaces/${open.workspace}`, { name: "Hijacked" }],
				["POST", `/v1/workspaces/${open.workspace}/archive`],
				["POST", `/v1/workspaces/${open.workspace}/restore`],
				["DELETE", `/v1/workspaces/${open.workspace}`],
				["GET", "/v1/workspaces/ws_missing"],
			]
			for (const [method, path, body] of forbiddenCrossTenant) {
				const denied = await apiJson(path, {
					method,
					headers: scoped,
					...(body === undefined ? {} : { body }),
				})
				expect(denied.status, `${method} ${path}`).toBe(403)
			}

			// Archiving the scoped workspace hides it from default list, keeps include_archived working,
			// still returns 403 on cross-workspace/create requests, and leaves restoring to the root key.
			const archivedOwn = await apiJson(`/v1/workspaces/${paused.workspace}/archive`, {
				method: "POST",
			})
			expect(archivedOwn.status).toBe(200)
			const listWhileArchived = await apiJson<{
				readonly data: ReadonlyArray<{ readonly id: string }>
			}>("/v1/workspaces", { headers: scoped })
			expect(listWhileArchived.body.data).toEqual([])
			const listWithArchived = await apiJson<{
				readonly data: ReadonlyArray<{ readonly id: string }>
			}>("/v1/workspaces?include_archived=true", { headers: scoped })
			expect(listWithArchived.body.data.map(({ id }) => id)).toEqual([paused.workspace])
			const createWhileArchived = await apiJson("/v1/workspaces", {
				method: "POST",
				body: { name: "StillBlocked" },
				headers: scoped,
			})
			expect(createWhileArchived.status).toBe(403)
			const deleteOtherWhileArchived = await apiJson(`/v1/workspaces/${open.workspace}`, {
				method: "DELETE",
				headers: scoped,
			})
			expect(deleteOtherWhileArchived.status).toBe(403)
			const restoreByScoped = await apiJson(`/v1/workspaces/${paused.workspace}/restore`, {
				method: "POST",
				headers: scoped,
			})
			expect(restoreByScoped.status).toBe(403)
			const restoredOwn = await apiJson(`/v1/workspaces/${paused.workspace}/restore`, {
				method: "POST",
			})
			expect(restoredOwn.status).toBe(200)

			const forgedTenantKey = await apiJson("/v1/auth/verify", {
				headers: {
					authorization: "Bearer cfk_nonexistent_tenant_xyz.0123456789abcdef0123456789abcdef",
				},
			})
			expect(forgedTenantKey.status).toBe(401)

			const ephemeral = await created("/v1/workspaces", { name: "Ephemeral" })
			expect((await apiJson(`/v1/workspaces/${ephemeral}`, { method: "DELETE" })).status).toBe(200)
			const erasedTenantKey = await apiJson("/v1/auth/verify", {
				headers: {
					authorization: `Bearer cfk_${ephemeral}.0123456789abcdef0123456789abcdef`,
				},
			})
			expect(erasedTenantKey.status).toBe(401)

			const openAfter = await apiJson<{ readonly name: string; readonly status: string }>(
				`/v1/workspaces/${open.workspace}`,
			)
			expect(openAfter.status).toBe(200)
			expect(openAfter.body).toMatchObject({ name: "Open", status: "active" })
		} finally {
			try {
				await worker.stop()
			} finally {
				await Promise.all([model.close(), gitHub.close()])
			}
		}
	},
)
