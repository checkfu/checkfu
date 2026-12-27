import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { afterAll, beforeAll, expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS } from "./PiSessionStack.ts"
import { apiAt, sleep, startAlchemyDev, userMessage } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const LIMITED = { status: 429, body: { error: { code: "workspace_concurrency_limited" } } }

let model: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
let gitHub: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
const { apiJson } = apiAt(() => worker.baseUrl)

/** The fake model keeps every test's requests, so each test holds a text of its own. */
const holding =
	(text: string, release: Promise<string | null>) =>
	(request: RecordedOpenAIRequest): FakeOpenAIAction =>
		request.lastUserText === text
			? { kind: "hold", release }
			: { kind: "reply", text: `Reply to ${request.lastUserText}` }

beforeAll(async () => {
	model = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: "unused" }))
	gitHub = await startFakeGitHubServer([])
	worker = await startAlchemyDev(model.baseUrl, gitHub.baseUrl, undefined, {
		waitForApply: true,
		startupTimeoutMs: PI_WORKER_STARTUP_TIMEOUT_MS,
		fixture: {
			config: "apps/api/test/workerd/TurnBudgetFixture.stack.ts",
			stack: "TurnBudgetFixture",
			worker: "ApiWorker",
		},
	})
}, PI_WORKER_STARTUP_TIMEOUT_MS + 60_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		await Promise.all([model?.close(), gitHub?.close()])
	}
}, 60_000)

it(
	"refuses a turn past the workspace's running-session limit, holds an automation run's turn, and admits both once the running session goes idle",
	{ timeout: 900_000, tags: ["acceptance"] },
	async () => {
		const release = Promise.withResolvers<string | null>()
		model.setHandler(holding("Hold", release.promise))
		const made = await apiJson<{ readonly id: string }>("/v1/workspaces", {
			method: "POST",
			body: { name: "Limited" },
		})
		expect(made.status).toBe(201)
		const workspace = made.body.id
		const headers = { [WORKSPACE_HEADER]: workspace }
		const created = async (path: string, body: unknown): Promise<string> => {
			const res = await apiJson<{ readonly id: string }>(path, { method: "POST", body, headers })
			expect(res.status, path).toBe(201)
			return res.body.id
		}
		expect(
			await apiJson(`/v1/workspaces/${workspace}`, {
				method: "POST",
				body: { limits: { max_running_sessions: 1 } },
			}),
		).toMatchObject({ status: 200, body: { limits: { max_running_sessions: 1 } } })
		const agent = await created("/v1/agents", {
			name: "Limited",
			model: TEST_MODEL,
		})
		const environment_id = await created("/v1/environments", { name: "Limited" })
		const first = await created("/v1/sessions", { agent, environment_id })
		const second = await created("/v1/sessions", { agent, environment_id })
		const send = (session: string, text: string) =>
			apiJson(`/v1/sessions/${session}/events`, {
				method: "POST",
				body: { events: [userMessage(text)] },
				headers,
			})
		const status = async (session: string) =>
			(
				await apiJson<{ readonly status: string; readonly turn: number }>(
					`/v1/sessions/${session}`,
					{ headers },
				)
			).body

		expect((await send(first, "Hold")).status).toBe(200)
		await model.waitForRequest((request) => request.lastUserText === "Hold", 120_000)
		expect(await send(second, "Blocked")).toMatchObject(LIMITED)
		expect(
			await apiJson("/v1/sessions", {
				method: "POST",
				body: { agent, environment_id, initial_events: [userMessage("Blocked")] },
				headers,
			}),
		).toMatchObject(LIMITED)
		const automation = await created("/v1/automations", {
			name: "Limited",
			agent,
			environment_id,
			initial_events: [userMessage("Report")],
		})
		const run = await apiJson<{ readonly session_id: string }>(
			`/v1/automations/${automation}/run`,
			{ method: "POST", headers: { ...headers, "idempotency-key": "limited-run" } },
		)
		expect(run.status).toBe(201)
		const automationSession = run.body.session_id
		await sleep(3000)
		expect(await status(second)).toMatchObject({ status: "idle", turn: 0 })
		expect(await status(automationSession)).toMatchObject({ status: "idle", turn: 0 })
		expect(
			model.requests.filter((r) => r.lastUserText === "Blocked" || r.lastUserText === "Report"),
		).toHaveLength(0)

		release.resolve("Released.")
		await expect
			.poll(async () => (await send(second, "Admitted")).status, {
				timeout: 120_000,
				interval: 500,
			})
			.toBe(200)
		await expect
			.poll(() => status(second), { timeout: 120_000 })
			.toMatchObject({ status: "idle", turn: 1 })
		await expect
			.poll(() => status(automationSession), { timeout: 120_000 })
			.toMatchObject({ status: "idle", turn: 1 })
	},
)

it(
	"lets messages that ask to wait queue past the running-session limit and starts them in order as slots free",
	{ timeout: 900_000, tags: ["acceptance"] },
	async () => {
		const release = Promise.withResolvers<string | null>()
		model.setHandler(holding("Hold the queue", release.promise))
		const made = await apiJson<{ readonly id: string }>("/v1/workspaces", {
			method: "POST",
			body: { name: "Queued" },
		})
		expect(made.status).toBe(201)
		const workspace = made.body.id
		const headers = { [WORKSPACE_HEADER]: workspace }
		const created = async (path: string, body: unknown): Promise<string> => {
			const res = await apiJson<{ readonly id: string }>(path, { method: "POST", body, headers })
			expect(res.status, path).toBe(201)
			return res.body.id
		}
		expect(
			(
				await apiJson(`/v1/workspaces/${workspace}`, {
					method: "POST",
					body: { limits: { max_running_sessions: 1 } },
				})
			).status,
		).toBe(200)
		const agent = await created("/v1/agents", {
			name: "Queued",
			model: TEST_MODEL,
		})
		const environment_id = await created("/v1/environments", { name: "Queued" })
		const [first, second, third] = [
			await created("/v1/sessions", { agent, environment_id }),
			await created("/v1/sessions", { agent, environment_id }),
			await created("/v1/sessions", { agent, environment_id }),
		]
		const send = (session: string, text: string, admission?: "queue") =>
			apiJson(`/v1/sessions/${session}/events`, {
				method: "POST",
				body: {
					events: [{ ...userMessage(text), ...(admission === undefined ? {} : { admission }) }],
				},
				headers,
			})
		const status = async (session: string) =>
			(
				await apiJson<{ readonly status: string; readonly turn: number }>(
					`/v1/sessions/${session}`,
					{ headers },
				)
			).body

		expect((await send(first, "Hold the queue")).status).toBe(200)
		await model.waitForRequest((request) => request.lastUserText === "Hold the queue", 120_000)
		expect(await send(second, "Refused")).toMatchObject(LIMITED)
		expect((await send(second, "Second", "queue")).status).toBe(200)
		expect((await send(third, "Third", "queue")).status).toBe(200)
		await sleep(3000)
		expect(await status(second)).toMatchObject({ status: "idle", turn: 0 })
		expect(await status(third)).toMatchObject({ status: "idle", turn: 0 })

		release.resolve("Released.")
		await expect
			.poll(() => status(third), { timeout: 180_000, interval: 500 })
			.toMatchObject({ status: "idle", turn: 1 })
		expect(await status(second)).toMatchObject({ status: "idle", turn: 1 })
		expect(
			model.requests
				.map((request) => request.lastUserText)
				.filter((text) => text === "Second" || text === "Third"),
		).toEqual(["Second", "Third"])
	},
)

it("lets concurrent callers guard agent creation without reserving names after archive", async () => {
	const name = "Shared first agent"
	const create = (key: string, guard = true, headers: Record<string, string> = {}) =>
		apiJson<{ id: string }>("/v1/agents", {
			method: "POST",
			headers: { "idempotency-key": key, ...headers },
			body: { name, model: TEST_MODEL, ...(guard ? { if_name_exists: "fail" } : {}) },
		})
	const attempts = await Promise.all([create("one"), create("two")])
	expect(attempts.map((r) => r.status).sort((a, b) => a - b)).toEqual([201, 409])
	const winner = attempts.findIndex((r) => r.status === 201)
	const id = attempts[winner]?.body.id
	expect(id).toBeTypeOf("string")
	expect(attempts[1 - winner]?.body).toMatchObject({ error: { code: "agent_name_taken" } })
	expect(await create(winner === 0 ? "one" : "two")).toMatchObject({ status: 201, body: { id } })
	const workspace = await apiJson<{ id: string }>("/v1/workspaces", {
		method: "POST",
		body: { name: "Other first run" },
	})
	expect((await create("three", true, { [WORKSPACE_HEADER]: workspace.body.id })).status).toBe(201)
	expect((await apiJson(`/v1/agents/${id}/archive`, { method: "POST" })).status).toBe(200)
	expect((await create("four")).status).toBe(201)
	expect((await create("five", false)).status).toBe(201)
}, 60_000)
