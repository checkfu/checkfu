import * as Schema from "effect/Schema"
import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { afterAll, beforeAll, expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIAction, RecordedOpenAIRequest } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS } from "./PiSessionStack.ts"
import { AUTH_HEADERS, apiAt, sleep, startAlchemyDev, userMessage } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

const LIMITED = { status: 429, body: { error: { code: "workspace_concurrency_limited" } } }

let model: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
let gitHub: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
const { apiJson, apiFetch } = apiAt(() => worker.baseUrl)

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

const call = (
	method: string,
	path: string,
	body?: unknown,
	headers: Readonly<Record<string, string>> = {},
) => apiJson(path, { method, body, headers })

it(
	"keeps each workspace's resources, listings and mounts separate",
	{ timeout: 120_000, tags: ["acceptance"] },
	async () => {
		const IdJson = Schema.Struct({ id: Schema.String })
		const ListIdsJson = Schema.Struct({
			data: Schema.Array(Schema.Struct({ id: Schema.String })),
		})
		const decodeId = Schema.decodeUnknownSync(IdJson)
		const decodeListIds = Schema.decodeUnknownSync(ListIdsJson)

		const wsARes = await call("POST", "/v1/workspaces", { name: "Alpha" })
		expect(wsARes.status).toBe(201)
		const wsA = decodeId(wsARes.body).id

		const wsBRes = await call("POST", "/v1/workspaces", { name: "Beta" })
		expect(wsBRes.status).toBe(201)
		const wsB = decodeId(wsBRes.body).id

		const headersA = { [WORKSPACE_HEADER]: wsA }
		const headersB = { [WORKSPACE_HEADER]: wsB }

		const agentARes = await call(
			"POST",
			"/v1/agents",
			{ name: "Alpha Agent", model: TEST_MODEL, system: "Alpha." },
			{ ...headersA, "idempotency-key": "same-agent-key" },
		)
		expect(agentARes.status).toBe(201)
		const agentA = decodeId(agentARes.body).id

		const agentBRes = await call(
			"POST",
			"/v1/agents",
			{ name: "Beta Agent", model: TEST_MODEL, system: "Beta." },
			{ ...headersB, "idempotency-key": "same-agent-key" },
		)
		expect(agentBRes.status).toBe(201)
		const agentB = decodeId(agentBRes.body).id
		expect(agentA).not.toBe(agentB)

		expect(
			decodeListIds((await call("GET", "/v1/agents", undefined, headersA)).body).data.map(
				(item) => item.id,
			),
		).toEqual([agentA])
		expect(
			decodeListIds((await call("GET", "/v1/agents", undefined, headersB)).body).data.map(
				(item) => item.id,
			),
		).toEqual([agentB])
		expect(decodeListIds((await call("GET", "/v1/agents")).body).data).toEqual([])
		expect((await call("GET", `/v1/agents/${agentA}`, undefined, headersB)).status).toBe(404)
		expect(
			(await call("POST", `/v1/agents/${agentA}`, { version: 1, name: "Hijack" }, headersB)).status,
		).toBe(404)
		expect((await call("POST", `/v1/agents/${agentA}/archive`, undefined, headersB)).status).toBe(
			404,
		)

		const envARes = await call(
			"POST",
			"/v1/environments",
			{ name: "Alpha Env", config: { type: "cloud" } },
			{ ...headersA, "idempotency-key": "same-env-key" },
		)
		expect(envARes.status).toBe(201)
		const envA = decodeId(envARes.body).id

		const envBRes = await call(
			"POST",
			"/v1/environments",
			{ name: "Beta Env", config: { type: "cloud" } },
			{ ...headersB, "idempotency-key": "same-env-key" },
		)
		expect(envBRes.status).toBe(201)
		const envB = decodeId(envBRes.body).id
		expect(envA).not.toBe(envB)

		expect(
			decodeListIds((await call("GET", "/v1/environments", undefined, headersA)).body).data.map(
				(item) => item.id,
			),
		).toEqual([envA])
		expect((await call("GET", `/v1/environments/${envA}`, undefined, headersB)).status).toBe(404)
		expect(
			(await call("POST", `/v1/environments/${envA}/archive`, undefined, headersB)).status,
		).toBe(404)

		const fileARes = await fetch(`${worker.baseUrl}/v1/files?filename=alpha.txt`, {
			method: "POST",
			headers: { ...AUTH_HEADERS, ...headersA, "content-type": "text/plain" },
			body: "hello alpha",
		})
		expect(fileARes.status).toBe(201)
		const fileA = decodeId(await fileARes.json()).id
		const download = await apiFetch(`/v1/files/${fileA}/content`, { headers: headersA })
		expect(download.status).toBe(200)
		expect(await download.text()).toBe("hello alpha")
		expect((await apiFetch(`/v1/files/${fileA}/content`, { headers: headersB })).status).toBe(404)
		expect((await call("GET", `/v1/files/${fileA}`, undefined, headersA)).status).toBe(200)
		expect((await call("GET", `/v1/files/${fileA}`, undefined, headersB)).status).toBe(404)
		expect((await call("GET", `/v1/files/${fileA}`)).status).toBe(404)
		expect(
			decodeListIds((await call("GET", "/v1/files", undefined, headersA)).body).data.map(
				(item) => item.id,
			),
		).toEqual([fileA])
		expect(decodeListIds((await call("GET", "/v1/files", undefined, headersB)).body).data).toEqual(
			[],
		)
		expect((await call("DELETE", `/v1/files/${fileA}`, undefined, headersB)).status).toBe(404)

		const artARes = await call(
			"POST",
			"/v1/artifacts",
			{
				name: "alpha-art",
				files: [{ path: "notes.txt", content: "alpha artifact" }],
			},
			headersA,
		)
		expect(artARes.status).toBe(201)
		const artA = decodeId(artARes.body).id

		expect((await call("GET", `/v1/artifacts/${artA}`, undefined, headersA)).status).toBe(200)
		expect((await call("GET", `/v1/artifacts/${artA}`, undefined, headersB)).status).toBe(404)
		expect(
			decodeListIds((await call("GET", "/v1/artifacts", undefined, headersA)).body).data.map(
				(item) => item.id,
			),
		).toEqual([artA])
		expect(
			decodeListIds((await call("GET", "/v1/artifacts", undefined, headersB)).body).data,
		).toEqual([])
		expect((await call("DELETE", `/v1/artifacts/${artA}`, undefined, headersB)).status).toBe(404)

		expect(
			(
				await call(
					"POST",
					"/v1/artifacts",
					{ name: "steal-file", files: [{ path: "x.txt", file_id: fileA }] },
					headersB,
				)
			).status,
		).toBe(404)
		expect(
			(
				await call(
					"POST",
					"/v1/artifacts",
					{
						name: "steal-art",
						made_from: { artifact_id: artA, version: 1 },
						files: [{ path: "y.txt", content: "hi" }],
					},
					headersB,
				)
			).status,
		).toBe(404)

		const memStoreARes = await call("POST", "/v1/memory_stores", { name: "Alpha Memory" }, headersA)
		expect(memStoreARes.status).toBe(201)
		const memStoreA = decodeId(memStoreARes.body).id

		const writeMemA = await call(
			"POST",
			`/v1/memory_stores/${memStoreA}/memories`,
			{ path: "/notes.md", content: "secret alpha note" },
			headersA,
		)
		expect([200, 201]).toContain(writeMemA.status)

		expect((await call("GET", `/v1/memory_stores/${memStoreA}`, undefined, headersA)).status).toBe(
			200,
		)
		expect((await call("GET", `/v1/memory_stores/${memStoreA}`, undefined, headersB)).status).toBe(
			404,
		)
		expect(
			decodeListIds((await call("GET", "/v1/memory_stores", undefined, headersA)).body).data.map(
				(item) => item.id,
			),
		).toEqual([memStoreA])
		expect(
			decodeListIds((await call("GET", "/v1/memory_stores", undefined, headersB)).body).data,
		).toEqual([])
		expect(
			(await call("GET", `/v1/memory_stores/${memStoreA}/memories`, undefined, headersB)).status,
		).toBe(404)
		expect(
			(
				await call(
					"POST",
					`/v1/memory_stores/${memStoreA}/memories`,
					{ path: "/inject.md", content: "hijack" },
					headersB,
				)
			).status,
		).toBe(404)

		expect(
			(await call("POST", "/v1/sessions", { agent: agentA, environment_id: envB }, headersB))
				.status,
		).toBe(404)
		expect(
			(await call("POST", "/v1/sessions", { agent: agentB, environment_id: envA }, headersB))
				.status,
		).toBe(404)
		expect(
			(
				await call(
					"POST",
					"/v1/sessions",
					{
						agent: agentB,
						environment_id: envB,
						resources: [{ type: "file", file_id: fileA }],
					},
					headersB,
				)
			).status,
		).toBe(404)
		expect(
			(
				await call(
					"POST",
					"/v1/sessions",
					{
						agent: agentB,
						environment_id: envB,
						resources: [{ type: "artifact", artifact_id: artA }],
					},
					headersB,
				)
			).status,
		).toBe(404)
		expect(
			(
				await call(
					"POST",
					"/v1/sessions",
					{
						agent: agentB,
						environment_id: envB,
						resources: [{ type: "memory_store", memory_store_id: memStoreA }],
					},
					headersB,
				)
			).status,
		).toBe(404)

		const sessARes = await call(
			"POST",
			"/v1/sessions",
			{
				agent: agentA,
				environment_id: envA,
				title: "Alpha Session",
				resources: [
					{ type: "file", file_id: fileA },
					{ type: "artifact", artifact_id: artA },
					{ type: "memory_store", memory_store_id: memStoreA },
				],
			},
			headersA,
		)
		expect(sessARes.status).toBe(201)
		const sessA = decodeId(sessARes.body).id

		expect(
			decodeListIds((await call("GET", "/v1/sessions", undefined, headersA)).body).data.map(
				(item) => item.id,
			),
		).toEqual([sessA])
		expect(
			decodeListIds((await call("GET", "/v1/sessions", undefined, headersB)).body).data,
		).toEqual([])
		expect((await call("GET", `/v1/sessions/${sessA}`, undefined, headersB)).status).toBe(404)
		expect(
			(await call("POST", `/v1/sessions/${sessA}`, { title: "Hijack" }, headersB)).status,
		).toBe(404)
		expect(
			(
				await call(
					"POST",
					`/v1/sessions/${sessA}/events`,
					{ events: [{ type: "user.message", content: [{ type: "text", text: "hi" }] }] },
					headersB,
				)
			).status,
		).toBe(404)
		expect((await call("GET", `/v1/sessions/${sessA}/events`, undefined, headersB)).status).toBe(
			404,
		)
		expect((await call("POST", `/v1/sessions/${sessA}/archive`, undefined, headersB)).status).toBe(
			404,
		)
		expect((await call("DELETE", `/v1/sessions/${sessA}`, undefined, headersB)).status).toBe(404)

		expect(
			(
				await call(
					"POST",
					"/v1/automations",
					{
						name: "Bad Auto",
						agent: agentA,
						environment_id: envB,
						initial_events: [{ type: "user.message", content: [{ type: "text", text: "Run." }] }],
					},
					headersB,
				)
			).status,
		).toBe(404)

		const autoARes = await call(
			"POST",
			"/v1/automations",
			{
				name: "Alpha Auto",
				agent: agentA,
				environment_id: envA,
				initial_events: [{ type: "user.message", content: [{ type: "text", text: "Run alpha." }] }],
			},
			headersA,
		)
		expect(autoARes.status).toBe(201)
		const autoA = decodeId(autoARes.body).id

		expect(
			decodeListIds((await call("GET", "/v1/automations", undefined, headersA)).body).data.map(
				(item) => item.id,
			),
		).toEqual([autoA])
		expect(
			decodeListIds((await call("GET", "/v1/automations", undefined, headersB)).body).data,
		).toEqual([])
		expect((await call("GET", `/v1/automations/${autoA}`, undefined, headersB)).status).toBe(404)
		expect((await call("POST", `/v1/automations/${autoA}/pause`, undefined, headersB)).status).toBe(
			404,
		)
		expect((await call("POST", `/v1/automations/${autoA}/run`, undefined, headersB)).status).toBe(
			404,
		)
		expect(
			(await call("POST", `/v1/automations/${autoA}/archive`, undefined, headersB)).status,
		).toBe(404)
		expect((await call("GET", `/v1/automations/${autoA}/runs`, undefined, headersB)).status).toBe(
			404,
		)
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
