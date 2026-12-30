import type { CreateSessionRunBody } from "@checkfu/sdk/Api"
import { MAX_PENDING_USER_MESSAGES } from "@checkfu/sdk/Limits"
import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type {
	FakeOpenAIAction,
	FakeOpenAIResponsesServer,
	RecordedOpenAIRequest,
} from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS } from "./PiSessionStack.ts"
import { apiAt, startAlchemyDev, userMessage } from "./WorkerdStack.ts"
import { TEST_MODEL } from "./TestModel.ts"

interface SessionEvent {
	readonly seq: number
	readonly type: string
	readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>
}

interface SessionRun {
	readonly id: string
	readonly turn: number
	readonly status: string
	readonly text: string | null
	readonly tool_call_count: number
}

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

interface Held {
	readonly released: PromiseWithResolvers<void>
	readonly then: FakeOpenAIAction | undefined
}
const held = new Map<string, Held>()
/** Holds the model's first call for `text` until released, then answers it, or does `then` first. */
const holdOn = (text: string, then?: FakeOpenAIAction) => {
	const released = Promise.withResolvers<void>()
	held.set(text, { released, then })
	return released
}

const answer = async (request: RecordedOpenAIRequest): Promise<FakeOpenAIAction> => {
	const hold = held.get(request.lastUserText)
	if (hold !== undefined && request.toolOutputs.length === 0) {
		await hold.released.promise
		return hold.then ?? { kind: "reply", text: `First answer to ${request.lastUserText}` }
	}
	return { kind: "reply", text: `Answer after: ${request.userTexts.join(" | ")}` }
}
let model: FakeOpenAIResponsesServer
let gitHub: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
const { apiJson } = apiAt(() => worker?.baseUrl ?? "")
let workspace = ""
let agent = ""
let environment_id = ""

const created = async (path: string, body: unknown): Promise<string> => {
	const res = await apiJson<{ readonly id: string }>(path, {
		method: "POST",
		body,
		headers: { [WORKSPACE_HEADER]: workspace },
	})
	if (res.status !== 201) {
		throw new Error(`${path} not created: ${JSON.stringify(res.body)}`)
	}
	return res.body.id
}
const send = (session: string, message: unknown) =>
	apiJson(`/v1/sessions/${session}/events`, {
		method: "POST",
		body: { events: [message] },
		headers: { [WORKSPACE_HEADER]: workspace },
	})
const read = async (session: string) =>
	(
		await apiJson<{ readonly status: string; readonly turn: number }>(`/v1/sessions/${session}`, {
			headers: { [WORKSPACE_HEADER]: workspace },
		})
	).body
const messages = async (session: string) => {
	const events = await apiJson<{ readonly data: ReadonlyArray<SessionEvent> }>(
		`/v1/sessions/${session}/events?limit=100`,
		{ headers: { [WORKSPACE_HEADER]: workspace } },
	)
	expect(events.status).toBe(200)
	return events.body.data.flatMap((event) =>
		event.type === "user.message" || event.type === "agent.message"
			? [`${event.type}: ${(event.content ?? []).map((block) => block.text ?? "").join("")}`]
			: [],
	)
}
const steering = (text: string) => ({ ...userMessage(text), while_running: "steer" as const })
const eventsOf = async (session: string) => {
	const events = await apiJson<{ readonly data: ReadonlyArray<SessionEvent> }>(
		`/v1/sessions/${session}/events?limit=100`,
		{ headers: { [WORKSPACE_HEADER]: workspace } },
	)
	expect(events.status).toBe(200)
	return events.body.data
}
const fork = async (session: string, body: { readonly at_seq?: number } = {}) => {
	const res = await apiJson<{ readonly id: string; readonly turn: number }>(
		`/v1/sessions/${session}/fork`,
		{ method: "POST", body, headers: { [WORKSPACE_HEADER]: workspace } },
	)
	expect(res.status).toBe(201)
	return res.body
}
const settled = (session: string, turn: number) =>
	expect
		.poll(() => read(session), { timeout: 120_000, interval: 500 })
		.toMatchObject({ status: "idle", turn })

beforeAll(async () => {
	model = await startFakeOpenAIResponsesServer(answer)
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
	const made = await apiJson<{ readonly id: string }>("/v1/workspaces", {
		method: "POST",
		body: { name: "Messages" },
	})
	if (made.status !== 201) {
		throw new Error(`Workspace not created: ${JSON.stringify(made.body)}`)
	}
	workspace = made.body.id
	agent = await created("/v1/agents", { name: "Reports", model: TEST_MODEL })
	environment_id = await created("/v1/environments", { name: "Reports" })
}, PI_WORKER_STARTUP_TIMEOUT_MS + 60_000)

afterAll(async () => {
	for (const hold of held.values()) {
		hold.released.resolve()
	}
	try {
		await worker?.stop()
	} finally {
		await Promise.all([model?.close(), gitHub?.close()])
	}
})

const waitingRun = async (first: string, prompt: string, then?: FakeOpenAIAction) => {
	const session = await created("/v1/sessions", { agent, environment_id })
	const hold = holdOn(first, then)
	expect((await send(session, userMessage(first))).status).toBe(200)
	await model.waitForRequest((request) => request.lastUserText === first, 120_000)
	const pending = apiJson<SessionRun>(`/v1/sessions/${session}/runs`, {
		method: "POST",
		body: { prompt, wait: true, timeout_ms: 120_000, while_running: "steer" },
		headers: { [WORKSPACE_HEADER]: workspace },
	})
	await expect
		.poll(() => messages(session), { timeout: 120_000, interval: 500 })
		.toContain(`user.message: ${prompt}`)
	hold.resolve()
	const run = await pending
	expect(run.status).toBe(201)
	const runs = await apiJson<{ readonly data: ReadonlyArray<SessionRun> }>(
		`/v1/sessions/${session}/runs`,
		{ headers: { [WORKSPACE_HEADER]: workspace } },
	)
	return { run: run.body, runs: runs.body.data }
}

describe(
	"messages sent to a session on the whole stack",
	{ timeout: 300_000, tags: ["acceptance"] },
	() => {
		it("keeps queued run settings separate through cancellation while ordinary messages still share a turn", async () => {
			const session = await created("/v1/sessions", { agent, environment_id })
			const headers = { [WORKSPACE_HEADER]: workspace }
			const path = `/v1/sessions/${session}`
			const start = "Hold for configured runs"
			const hold = holdOn(start)
			const run = async (
				prompt: string,
				settings: Pick<CreateSessionRunBody, "output_schema" | "model_spend_limit_micro_usd"> = {},
			) => {
				const res = await apiJson<SessionRun>(`${path}/runs`, {
					method: "POST",
					headers,
					body: { prompt, ...settings },
				})
				expect(res.status, JSON.stringify(res.body)).toBe(201)
				return res.body
			}
			try {
				expect((await send(session, userMessage(start))).status).toBe(200)
				await model.waitForRequest((request) => request.lastUserText === start, 120_000)
				expect(await run("plain")).toMatchObject({ turn: 2 })
				expect(await run("also plain")).toMatchObject({ turn: 2 })
				expect(await run("checked", { output_schema: { type: "object" } })).toMatchObject({
					turn: 3,
				})
				expect(await run("limited", { model_spend_limit_micro_usd: 1_000_000 })).toMatchObject({
					turn: 4,
				})
				expect(await run("another", { model_spend_limit_micro_usd: 2_000_000 })).toMatchObject({
					turn: 5,
				})
				expect(await run("ordinary follow-up")).toMatchObject({ turn: 6 })
				expect(await run("ordinary again")).toMatchObject({ turn: 6 })
				const queued = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
					`${path}/inputs`,
					{ headers },
				)
				expect(queued.body.data).toMatchObject([
					{ turn: 2 },
					{ turn: 2 },
					{ turn: 3 },
					{ turn: 4 },
					{ turn: 5 },
					{ turn: 6 },
					{ turn: 6 },
				])
				for (const row of queued.body.data.slice(2, 4)) {
					expect(
						(await apiJson(`${path}/inputs/${row.id}`, { method: "DELETE", headers })).status,
					).toBe(200)
				}
			} finally {
				hold.resolve()
			}
			await settled(session, 6)
			const runs = await apiJson<{ readonly data: ReadonlyArray<SessionRun> }>(`${path}/runs`, {
				headers,
			})
			expect(runs.body.data).toMatchObject([
				{ turn: 1, status: "completed" },
				{ turn: 2, status: "completed" },
				{ turn: 5, status: "completed" },
				{ turn: 6, status: "completed" },
			])
		})
		it("takes a queued message back or hands it to the active turn, never both", async () => {
			const session = await created("/v1/sessions", { agent, environment_id })
			const prompt = "Hold for concurrent requests"
			const follow = "Add the second page"
			const hold = holdOn(prompt)
			const headers = { [WORKSPACE_HEADER]: workspace }
			const path = `/v1/sessions/${session}/inputs`
			let handed = false
			try {
				expect((await send(session, userMessage(prompt))).status).toBe(200)
				await model.waitForRequest((request) => request.lastUserText === prompt, 120_000)
				expect((await send(session, userMessage(follow))).status).toBe(200)
				const waiting = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
					path,
					{ headers },
				)
				const item = waiting.body.data[0]
				expect(item).toBeDefined()
				const input = `${path}/${item?.id}`
				const [steer, cancel] = await Promise.all([
					apiJson(input + "/steer", { method: "POST", headers }),
					apiJson(input, { method: "DELETE", headers }),
				])
				expect([
					[200, 404],
					[404, 200],
				]).toContainEqual([steer.status, cancel.status])
				handed = steer.status === 200
			} finally {
				hold.resolve()
			}
			// A late steer leaves turn 2 and queues again after the model answers turn 1.
			await settled(session, handed ? 3 : 1)
			expect(model.requests.filter((request) => request.lastUserText === follow)).toHaveLength(
				handed ? 1 : 0,
			)
		})
		it("lists waiting messages at capacity, refuses overflow and reuses a cancelled slot", async () => {
			const session = await created("/v1/sessions", { agent, environment_id })
			const headers = { [WORKSPACE_HEADER]: workspace }
			const path = `/v1/sessions/${session}`
			const inputs = async () => {
				const page = await apiJson<{
					readonly data: ReadonlyArray<{ readonly id: string }>
					readonly next_page: string | null
				}>(`${path}/inputs`, { headers })
				expect(page.status).toBe(200)
				expect(page.body.next_page).toBeNull()
				return page.body.data
			}
			const cancel = (id: string) => apiJson(`${path}/inputs/${id}`, { method: "DELETE", headers })
			const start = "Hold the queue"
			const hold = holdOn(start)
			try {
				expect((await send(session, userMessage(start))).status).toBe(200)
				await model.waitForRequest((request) => request.lastUserText === start, 120_000)
				const waiting = Array.from({ length: MAX_PENDING_USER_MESSAGES }, (_, i) => `wait ${i + 1}`)
				for (const text of waiting) {
					expect((await send(session, userMessage(text))).status).toBe(200)
				}
				const full = await send(session, userMessage("one too many"))
				expect(full.status).toBe(429)
				expect(full.body).toHaveProperty("error.code", "session_queue_full")
				expect(full.body).toHaveProperty(
					"error.message",
					expect.stringContaining(`${MAX_PENDING_USER_MESSAGES} messages waiting`),
				)
				const listed = await inputs()
				expect(listed).toMatchObject(
					waiting.map((text) => ({
						type: "session_input",

						turn: 2,
						content: [{ type: "text", text }],
					})),
				)
				const ids = listed.map((input) => input.id)
				expect(new Set(ids).size).toBe(MAX_PENDING_USER_MESSAGES)
				for (const id of ids) {
					expect(id).toEqual(expect.any(String))
				}
				const first = ids[0] ?? ""
				expect(await cancel(first)).toEqual({
					status: 200,
					body: { type: "session_input_cancelled", id: first },
				})
				expect((await cancel(first)).status).toBe(404)
				const after = await inputs()
				expect(after.map((input) => input.id)).toEqual(ids.slice(1))
				const events = await apiJson<{ readonly data: ReadonlyArray<{ readonly id: string }> }>(
					`${path}/events?limit=100`,
					{ headers },
				)
				expect(events.status).toBe(200)
				expect(events.body.data.map((event) => event.id)).not.toContain(first)
				expect((await send(session, userMessage("room again"))).status).toBe(200)
				expect(await inputs()).toHaveLength(MAX_PENDING_USER_MESSAGES)
				for (const input of after) {
					expect((await cancel(input.id)).status).toBe(200)
				}
			} finally {
				hold.resolve()
			}
			await expect
				.poll(() => messages(session), { timeout: 120_000, interval: 500 })
				.toContain("agent.message: Answer after: Hold the queue | room again")
		})

		it("answers a text message sent before a turn's next model call within that turn", async () => {
			const session = await created("/v1/sessions", { agent, environment_id })
			const hold = holdOn("Find the report", {
				kind: "tool_call",
				name: "write",
				arguments: { path: "/workspace/notes/report.txt", content: "found" },
			})
			expect((await send(session, userMessage("Find the report"))).status).toBe(200)
			await model.waitForRequest((request) => request.lastUserText === "Find the report", 120_000)
			expect((await send(session, steering("Only the March one"))).status).toBe(200)
			hold.resolve()

			await settled(session, 1)
			const answered = model.requests.filter(
				(request) => request.lastUserText === "Only the March one",
			)
			expect(answered).toHaveLength(1)
			expect(answered[0]?.userTexts).toEqual(["Find the report", "Only the March one"])
			expect(await messages(session)).toEqual([
				"user.message: Find the report",
				"user.message: Only the March one",
				"agent.message: Answer after: Find the report | Only the March one",
			])
		})

		it("answers a text message sent after a turn's last model call in a turn of its own", async () => {
			const session = await created("/v1/sessions", { agent, environment_id })
			const hold = holdOn("Summarize the quarter")
			expect((await send(session, userMessage("Summarize the quarter"))).status).toBe(200)
			await model.waitForRequest(
				(request) => request.lastUserText === "Summarize the quarter",
				120_000,
			)
			expect((await send(session, steering("And compare it to last year"))).status).toBe(200)
			hold.resolve()

			await settled(session, 2)
			// The turn keeps the answer it had already produced; the message is asked once, after that answer.
			const next = model.requests.findLast(
				(request) => request.lastUserText === "And compare it to last year",
			)
			expect(next?.userTexts).toEqual(["Summarize the quarter", "And compare it to last year"])
			expect(next?.assistantTexts).toEqual(["First answer to Summarize the quarter"])
			expect(await messages(session)).toEqual([
				"user.message: Summarize the quarter",
				"user.message: And compare it to last year",
				"agent.message: First answer to Summarize the quarter",
				"agent.message: Answer after: Summarize the quarter | And compare it to last year",
			])
		})

		it("returns from a waiting run the turn that read its prompt", async () => {
			// Read before the turn's next model call: the prompt is answered by the turn it joined.
			const joined = await waitingRun("Find the invoice", "Only the paid one", {
				kind: "tool_call",
				name: "write",
				arguments: { path: "/workspace/notes/invoice.txt", content: "found" },
			})
			expect(joined.run).toMatchObject({
				turn: 1,
				status: "completed",
				text: "Answer after: Find the invoice | Only the paid one",
				tool_call_count: 1,
			})
			expect(joined.runs).toEqual([joined.run])

			// Sent after the turn's last model call: the prompt is carried into a turn of its own.
			const carried = await waitingRun("Summarize the month", "And compare it to last month")
			expect(carried.run).toMatchObject({
				turn: 2,
				status: "completed",
				text: "Answer after: Summarize the month | And compare it to last month",
			})
			expect(carried.runs.map((run) => [run.turn, run.status, run.text])).toEqual([
				[1, "completed", "First answer to Summarize the month"],
				[2, "completed", "Answer after: Summarize the month | And compare it to last month"],
			])
		})

		it("answers a message sent while a turn runs in the next turn unless it asks to steer", async () => {
			const session = await created("/v1/sessions", { agent, environment_id })
			const hold = holdOn("Plan the launch", {
				kind: "tool_call",
				name: "write",
				arguments: { path: "/workspace/notes/launch.txt", content: "planned" },
			})
			expect((await send(session, userMessage("Plan the launch"))).status).toBe(200)
			await model.waitForRequest((request) => request.lastUserText === "Plan the launch", 120_000)
			expect((await send(session, userMessage("Then draft the email"))).status).toBe(200)
			hold.resolve()

			await settled(session, 2)
			// The running turn made another model call after the message arrived, and still never saw it.
			expect(await messages(session)).toEqual([
				"user.message: Plan the launch",
				"user.message: Then draft the email",
				"agent.message: Answer after: Plan the launch",
				"agent.message: Answer after: Plan the launch | Then draft the email",
			])
		})

		it("steers a turn with a session token's message only when the token is for the turn's person", async () => {
			const session = await created("/v1/sessions", { agent, environment_id })
			const sendAs = async (actor: string, text: string) => {
				const token = await apiJson<{ readonly token: string }>(`/v1/sessions/${session}/token`, {
					method: "POST",
					body: { actor },
					headers: { [WORKSPACE_HEADER]: workspace },
				})
				const sent = await apiJson(`/v1/sessions/${session}/events`, {
					method: "POST",
					body: { events: [steering(text)] },
					headers: { authorization: `Bearer ${token.body.token}` },
				})
				expect(sent.status).toBe(200)
			}
			const hold = holdOn("Plan the trip", {
				kind: "tool_call",
				name: "write",
				arguments: { path: "/workspace/notes/trip.txt", content: "planned" },
			})
			await sendAs("alice", "Plan the trip")
			await model.waitForRequest((request) => request.lastUserText === "Plan the trip", 120_000)
			await sendAs("bob", "By plane")
			await sendAs("alice", "By train")
			hold.resolve()

			await settled(session, 2)
			expect((await messages(session)).slice(-2)).toEqual([
				"agent.message: Answer after: Plan the trip | By train",
				"agent.message: Answer after: Plan the trip | By train | By plane",
			])
		})

		it("queues a message with an image sent while a turn runs and answers it in the next turn", async () => {
			const session = await created("/v1/sessions", { agent, environment_id })
			const hold = holdOn("Draft the summary")
			expect((await send(session, userMessage("Draft the summary"))).status).toBe(200)
			await model.waitForRequest((request) => request.lastUserText === "Draft the summary", 120_000)
			const image = {
				type: "user.message",
				content: [
					{ type: "text", text: "Use this chart" },
					{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } },
				],
			}
			expect((await send(session, image)).status).toBe(200)
			hold.resolve()

			await settled(session, 2)
			// The queued message is recorded when it arrives, and answered in a turn of its own.
			expect(await messages(session)).toEqual([
				"user.message: Draft the summary",
				"user.message: Use this chart",
				"agent.message: First answer to Draft the summary",
				"agent.message: Answer after: Draft the summary | Use this chart",
			])
		})

		it("starts one turn at a time when messages reach an idle session at once", async () => {
			const session = await created("/v1/sessions", { agent, environment_id })
			const texts = ["Race 1", "Race 2", "Race 3", "Race 4", "Race 5"]
			const sent = await Promise.all(texts.map((text) => send(session, userMessage(text))))
			expect(sent.map((res) => res.status)).toEqual([200, 200, 200, 200, 200])

			// The session is idle for a moment between two turns, so it is done only once an answer covers
			// every message: each answer lists the messages the model was shown.
			await expect
				.poll(
					async () => {
						const status = await read(session)
						const answer = (await messages(session)).at(-1) ?? ""
						return (
							status.status === "idle" &&
							answer.startsWith("agent.message") &&
							texts.every((text) => answer.includes(text))
						)
					},
					{ timeout: 120_000, interval: 500 },
				)
				.toBe(true)
			const { turn } = await read(session)
			const recorded = await messages(session)
			// Each message is recorded once, every turn ends with one answer, and turns never overlap.
			for (const text of texts) {
				expect(recorded.filter((line) => line.endsWith(`user.message: ${text}`))).toHaveLength(1)
			}
			expect(recorded.filter((line) => line.startsWith("agent.message"))).toHaveLength(turn)
			// The model saw every message exactly once, in the order the session recorded them.
			const history = model.requests.filter((request) =>
				texts.some((text) => request.userTexts.join("\n").includes(text)),
			)
			const last = history.at(-1)?.userTexts.join("\n") ?? ""
			for (const text of texts) {
				expect(last.split(text).length - 1, text).toBe(1)
			}
			const order = recorded
				.filter((line) => line.includes("user.message"))
				.map((line) => line.slice(line.indexOf(": ") + 2))
			expect(order.map((text) => last.indexOf(text))).toEqual(
				order.map((text) => last.indexOf(text)).toSorted((a, b) => a - b),
			)
		})
	},
)

describe("a forked session on the whole stack", { timeout: 300_000, tags: ["acceptance"] }, () => {
	it("continues the conversation its source had", async () => {
		const session = await created("/v1/sessions", { agent, environment_id })
		expect((await send(session, userMessage("The code word is heron"))).status).toBe(200)
		await settled(session, 1)
		expect((await send(session, userMessage("The colour is teal"))).status).toBe(200)
		await settled(session, 2)

		const forked = await fork(session)
		expect(forked.turn).toBe(2)
		expect((await send(forked.id, userMessage("What is the code word?"))).status).toBe(200)
		await settled(forked.id, 3)

		const asked = model.requests.findLast(
			(request) => request.lastUserText === "What is the code word?",
		)
		expect(asked?.userTexts).toEqual([
			"The code word is heron",
			"The colour is teal",
			"What is the code word?",
		])
		expect(asked?.assistantTexts).toEqual([
			"Answer after: The code word is heron",
			"Answer after: The code word is heron | The colour is teal",
		])
		// The source goes on from its own conversation, without what the fork was asked.
		expect((await send(session, userMessage("And the shape?"))).status).toBe(200)
		await settled(session, 3)
		expect(
			model.requests.findLast((request) => request.lastUserText === "And the shape?")?.userTexts,
		).toEqual(["The code word is heron", "The colour is teal", "And the shape?"])
	})

	it("leaves out the turns after the event it was forked at", async () => {
		const session = await created("/v1/sessions", { agent, environment_id })
		expect((await send(session, userMessage("The river is the Tay"))).status).toBe(200)
		await settled(session, 1)
		const cut = (await eventsOf(session)).at(-1)?.seq ?? 0
		expect(cut).toBeGreaterThan(0)
		expect((await send(session, userMessage("The hill is Schiehallion"))).status).toBe(200)
		await settled(session, 2)

		const forked = await fork(session, { at_seq: cut })
		expect(forked.turn).toBe(1)
		expect(await messages(forked.id)).toEqual([
			"user.message: The river is the Tay",
			"agent.message: Answer after: The river is the Tay",
		])
		expect((await send(forked.id, userMessage("Which river?"))).status).toBe(200)
		await settled(forked.id, 2)

		const asked = model.requests.findLast((request) => request.lastUserText === "Which river?")
		expect(asked?.userTexts).toEqual(["The river is the Tay", "Which river?"])
		expect(asked?.assistantTexts).toEqual(["Answer after: The river is the Tay"])
	})
})
