import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import type { FakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type {
	FakeOpenAIAction,
	FakeOpenAIResponsesServer,
	RecordedOpenAIRequest,
} from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { makeScriptedOpenAIHandler } from "./ScriptedOpenAIHandler.ts"
import { startTurnTelemetryCollector } from "./TurnTelemetryCollector.ts"
import type { TurnTelemetryCollector } from "./TurnTelemetryCollector.ts"
import { TEST_GITHUB_TOKEN, sleep, startAlchemyDev, userMessage } from "./WorkerdStack.ts"
import type { SessionResource } from "./WorkerdStack.ts"

// Longer than the recovery alarm's 30 s interval, so a due alarm has fired and finished.
const UNWATCHED_MS = 45_000

const TURN_BUDGET_FIXTURE = {
	config: "apps/api/test/workerd/TurnBudgetFixture.stack.ts",
	stack: "TurnBudgetFixture",
	worker: "ApiWorker",
} as const

describe("scripted recovery and spend invariants under workerd", () => {
	let collector: TurnTelemetryCollector
	let fakeOpenAI: FakeOpenAIResponsesServer
	let fakeGitHub: FakeGitHubServer
	let worker: Awaited<ReturnType<typeof startAlchemyDev>>
	let agentId: string
	let environmentId: string

	const scripted = makeScriptedOpenAIHandler()

	const helpers = () =>
		piSessionHelpers({
			baseUrl: () => worker.baseUrl,
			agentId: () => agentId,
			environmentId: () => environmentId,
		})

	const restartWorker = async () => {
		worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, worker.stage, {
			turnTelemetryUrl: collector.url,
			waitForApply: true,
			fixture: TURN_BUDGET_FIXTURE,
		})
	}

	const listedAs = async (status: string, sessionId: string) => {
		const page = await helpers().apiJson<{
			readonly data: ReadonlyArray<{ readonly id: string }>
		}>(`/v1/sessions?statuses=${status}`)
		expect(page.status).toBe(200)
		return page.body.data.some((session) => session.id === sessionId)
	}

	beforeAll(async () => {
		collector = await startTurnTelemetryCollector()
		fakeOpenAI = await startFakeOpenAIResponsesServer(scripted)
		fakeGitHub = await startFakeGitHubServer([
			{ name: "acme/api", files: { "README.md": "# Acme\n" }, token: TEST_GITHUB_TOKEN },
		])

		worker = await startAlchemyDev(fakeOpenAI.baseUrl, fakeGitHub.baseUrl, undefined, {
			turnTelemetryUrl: collector.url,
			waitForApply: true,
			fixture: TURN_BUDGET_FIXTURE,
		})

		const { createResource } = helpers()
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Scripted recovery spend agent",
			model: "gpt-4o-mini",
			system: "You follow scripted test instructions concisely.",
			subagents: { max_concurrent: 3 },
		})
		agentId = agent.id
		const environment = await createResource<{ readonly id: string }>("/v1/environments", {
			name: "Scripted recovery spend env",
		})
		environmentId = environment.id
	}, 360_000)

	afterAll(async () => {
		try {
			await worker?.stop()
		} finally {
			await Promise.all([collector?.close(), fakeOpenAI?.close(), fakeGitHub?.close()])
		}
	}, 60_000)

	it("ends a run whose cap cannot hold one more request at its most with budget_reached, sends nothing more, and leaves the next run free", async () => {
		const { apiJson, createResource, listAllEvents } = helpers()
		fakeOpenAI.setHandler(scripted)
		const session = await createResource<{ readonly id: string }>("/v1/sessions", {
			agent: agentId,
			environment_id: environmentId,
		})
		const run = (body: {
			readonly prompt: string
			readonly model_spend_limit_micro_usd?: number
		}) =>
			apiJson<{
				readonly status: string
				readonly stop_reason: { readonly type: string } | null
				readonly text: string | null
				readonly turn: number
			}>(`/v1/sessions/${session.id}/runs`, {
				method: "POST",
				body: { wait: true, timeout_ms: 60_000, ...body },
			})

		// One gpt-4o-mini request may cost several thousand micro-USD at its largest output; a 1,000 cap holds none.
		const before = fakeOpenAI.requests.length
		const capped = await run({ prompt: "[reply:must-not-run]", model_spend_limit_micro_usd: 1000 })
		expect(capped.body).toMatchObject({
			status: "stopped",
			stop_reason: { type: "budget_reached" },
			text: null,
		})
		expect(fakeOpenAI.requests.length).toBe(before)
		const events = await listAllEvents(session.id)
		expect(
			events.findLast(
				(event) => event.type === "session.status_idle" && event.turn === capped.body.turn,
			),
		).toMatchObject({ stop_reason: { type: "budget_reached" } })

		// A cap that holds one request lets it go and settles under the cap.
		const roomy = await run({
			prompt: "[cost:0.001][reply:fits]",
			model_spend_limit_micro_usd: 50_000,
		})
		expect(roomy.body).toMatchObject({ status: "completed", text: "fits" })

		const free = await run({ prompt: "[reply:free]" })
		expect(free.body).toMatchObject({ status: "completed", text: "free" })
	}, 120_000)

	it("recovers a mid-step crash without repeating an already-completed tool call", async () => {
		const { apiJson, createSession, listAllEvents, replyAfterTurn, waitForSession } = helpers()
		const writePrompt =
			'[call:write {"path":"/workspace/once.txt","content":"written-once"}][reply:after-write]'
		let holdSecondModelStep = true

		fakeOpenAI.setHandler(async (request: RecordedOpenAIRequest): Promise<FakeOpenAIAction> => {
			if (
				request.lastUserText === writePrompt &&
				request.toolOutputs.length > 0 &&
				holdSecondModelStep
			) {
				return { kind: "hold" }
			}
			return scripted(request)
		})

		const session = await createSession()
		collector.reset()

		const submitted = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [userMessage(writePrompt)] },
		})
		expect(submitted.status).toBe(200)

		// Wait until step 1's `write` tool completed and Pi dispatched step 2 (holding at FakeOpenAI).
		const heldSecondStep = await fakeOpenAI.waitForRequest(
			(req) => req.lastUserText === writePrompt && req.toolOutputs.length > 0,
			30_000,
		)
		expect(collector.snapshot().rpcByEdge["PiSession->SessionWorkspace.runTool"]).toBe(1)

		// Hard crash mid-step after `write` already succeeded and committed.
		await worker.crash()
		await expect.poll(heldSecondStep.aborted, { timeout: 15_000 }).toBe(true)
		holdSecondModelStep = false
		await restartWorker()

		await waitForSession(
			session.id,
			(current) => current.status === "idle" && current.turn === 1,
			90_000,
		)

		// The completed `write` tool call MUST NOT be repeated across recovery.
		expect(collector.snapshot().rpcByEdge["PiSession->SessionWorkspace.runTool"]).toBe(1)
		const turn1Events = await listAllEvents(session.id)
		const writeUses = turn1Events.filter(
			(event) => event.type === "agent.tool_use" && event.name === "write",
		)
		expect(writeUses).toHaveLength(1)
		expect(
			turn1Events.findLast((event) => event.type === "session.status_idle" && event.turn === 1),
		).toMatchObject({
			turn: 1,
			stop_reason: { type: "interrupted" },
		})

		// Turn 2 reads back the file written once before the crash and settles cleanly.
		const readReply = await replyAfterTurn(
			session.id,
			'[call:read {"path":"/workspace/once.txt"}][reply:resumed-cleanly]',
			2,
		)
		expect(readReply).toBe("resumed-cleanly")
		expect(collector.snapshot().rpcByEdge["PiSession->SessionWorkspace.runTool"]).toBe(2)
	}, 240_000)

	it("seals the run after three crash recovery strikes within fifteen minutes", async () => {
		const { apiJson, createSession, listAllEvents, waitForSession } = helpers()
		const strikePrompts = [
			"crash-strike-1 [reply:never-1]",
			"crash-strike-2 [reply:never-2]",
			"crash-strike-3 [reply:never-3]",
		] as const
		const restarted = new Set<string>()

		fakeOpenAI.setHandler(async (request: RecordedOpenAIRequest): Promise<FakeOpenAIAction> => {
			if (strikePrompts.some((prompt) => prompt === request.lastUserText)) {
				return restarted.has(request.lastUserText)
					? { kind: "reply", text: "unexpected replay after crash" }
					: { kind: "hold" }
			}
			return scripted(request)
		})

		const session = await createSession()

		for (const [index, prompt] of strikePrompts.entries()) {
			const turn = index + 1
			const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
				method: "POST",
				body: { events: [userMessage(prompt)] },
			})
			expect(sent.status).toBe(200)
			const held = await fakeOpenAI.waitForRequest((req) => req.lastUserText === prompt, 30_000)

			await worker.crash()
			await expect.poll(held.aborted, { timeout: 15_000 }).toBe(true)
			restarted.add(prompt)
			await restartWorker()

			await waitForSession(
				session.id,
				(current) => current.status === "idle" && current.turn === turn,
				90_000,
			)

			const events = await listAllEvents(session.id)
			const idleEvent = events.findLast(
				(event) => event.type === "session.status_idle" && event.turn === turn,
			)
			const errorEvents = events.filter((event) => event.type === "session.error")
			if (turn < 3) {
				expect(idleEvent).toMatchObject({ turn, stop_reason: { type: "interrupted" } })
				expect(errorEvents).toHaveLength(0)
			} else {
				// 3rd crash strike within 15 minutes seals the run with recovery_exhausted error.
				expect(idleEvent).toMatchObject({ turn, stop_reason: { type: "retries_exhausted" } })
				expect(errorEvents).toHaveLength(1)
				await worker.crash()
				await restartWorker()
				const replayed = (await listAllEvents(session.id)).filter((event) => event.turn === turn)
				expect(replayed).toEqual(events.filter((event) => event.turn === turn))
				expect(replayed.filter((event) => event.type === "session.status_idle")).toHaveLength(1)
				expect(errorEvents[0]).toMatchObject({
					type: "session.error",
					error: { type: "recovery_exhausted" },
				})
			}
		}

		// None of the crashed prompts were ever sent to the model a second time.
		const sentStrikePrompts = fakeOpenAI.requests
			.map((req) => req.lastUserText)
			.filter((text) => strikePrompts.some((prompt) => prompt === text))
		expect(sentStrikePrompts).toEqual([...strikePrompts])
	}, 360_000)

	it("ends a crashed turn that no client reads again", async () => {
		const { apiJson, createSession, listAllEvents } = helpers()
		const prompt = "abandoned-turn [reply:never]"
		let restarted = false

		fakeOpenAI.setHandler(async (request: RecordedOpenAIRequest): Promise<FakeOpenAIAction> => {
			if (request.lastUserText === prompt) {
				return restarted
					? { kind: "reply", text: "unexpected replay after crash" }
					: { kind: "hold" }
			}
			return scripted(request)
		})

		const session = await createSession()
		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [userMessage(prompt)] },
		})
		expect(sent.status).toBe(200)
		const held = await fakeOpenAI.waitForRequest((req) => req.lastUserText === prompt, 30_000)
		// A new Session is listed as idle until its turn reaches the list.
		await expect.poll(() => listedAs("running", session.id), { timeout: 15_000 }).toBe(true)

		await worker.crash()
		await expect.poll(held.aborted, { timeout: 15_000 }).toBe(true)
		restarted = true
		await restartWorker()

		// Nothing reads the Session, as when a schedule or webhook started it. The filter matters: a list
		// reads each Session that it returns, so an unfiltered one would be the client that this test
		// does without. This one leaves the Session out until the workspace's list has it as idle.
		await expect
			.poll(() => listedAs("idle", session.id), { timeout: UNWATCHED_MS, interval: 500 })
			.toBe(true)

		// A read returns the state from before it starts any recovery of its own.
		const first = await apiJson<SessionResource>(`/v1/sessions/${session.id}`)
		expect(first.status).toBe(200)
		expect(first.body).toMatchObject({ status: "idle", turn: 1 })
		const events = await listAllEvents(session.id)
		expect(
			events.findLast((event) => event.type === "session.status_idle" && event.turn === 1),
		).toMatchObject({ turn: 1, stop_reason: { type: "interrupted" } })
		expect(fakeOpenAI.requests.filter((req) => req.lastUserText === prompt)).toHaveLength(1)
	}, 240_000)

	it("leaves a healthy turn alone when it outlasts the recovery interval unread", async () => {
		const { apiJson, createSession, listAllEvents, waitForSession } = helpers()
		const prompt = "slow-healthy-turn"
		const release = Promise.withResolvers<string | null>()

		fakeOpenAI.setHandler(async (request: RecordedOpenAIRequest): Promise<FakeOpenAIAction> =>
			request.lastUserText === prompt
				? { kind: "hold", release: release.promise }
				: scripted(request),
		)

		const session = await createSession()
		collector.reset()
		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [userMessage(prompt)] },
		})
		expect(sent.status).toBe(200)
		await fakeOpenAI.waitForRequest((req) => req.lastUserText === prompt, 30_000)

		await sleep(UNWATCHED_MS)
		release.resolve("slow-and-healthy")
		await waitForSession(session.id, (current) => current.status === "idle", 5000)

		const first = await apiJson<SessionResource>(`/v1/sessions/${session.id}`)
		expect(first.status).toBe(200)
		expect(first.body).toMatchObject({ status: "idle", turn: 1 })
		const events = await listAllEvents(session.id)
		expect(
			events.findLast((event) => event.type === "session.status_idle" && event.turn === 1),
		).toMatchObject({ turn: 1, stop_reason: { type: "end_turn" } })
		expect(events.findLast((event) => event.type === "agent.message")?.content?.[0]?.text).toBe(
			"slow-and-healthy",
		)
		expect(events.filter((event) => event.type === "session.error")).toHaveLength(0)
		// The turn ran once: no recovery attached to it a second time.
		expect(collector.snapshot().rpcByEdge["SessionDO->SessionHostWorker.runTurn"]).toBe(1)
		expect(fakeOpenAI.requests.filter((req) => req.lastUserText === prompt)).toHaveLength(1)
	}, 180_000)

	it("ends a model stream that sends nothing for the agent's stream idle timeout", async () => {
		const { apiJson, createResource, listAllEvents, waitForSession } = helpers()
		const prompt = "stalled-stream"
		fakeOpenAI.setHandler(async (request: RecordedOpenAIRequest): Promise<FakeOpenAIAction> =>
			request.lastUserText === prompt ? { kind: "hold" } : scripted(request),
		)
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Stream idle agent",
			model: "gpt-4o-mini",
			stream_idle_timeout_seconds: 5,
		})
		const session = await createResource<{ readonly id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environmentId,
		})
		const startedAt = Date.now()
		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [userMessage(prompt)] },
		})
		expect(sent.status).toBe(200)
		const held = await fakeOpenAI.waitForRequest((req) => req.lastUserText === prompt, 30_000)
		await waitForSession(
			session.id,
			(current) => current.status === "idle" && current.turn === 1,
			60_000,
		)
		expect(Date.now() - startedAt).toBeGreaterThanOrEqual(5000)
		expect(held.aborted()).toBe(true)
		const events = await listAllEvents(session.id)
		expect(events.find((event) => event.type === "session.error")).toMatchObject({
			error: { type: "model_stream_idle" },
		})
		expect(
			events.findLast((event) => event.type === "session.status_idle" && event.turn === 1),
		).toMatchObject({ stop_reason: { type: "retries_exhausted" } })
	}, 180_000)

	it("ends a turn with a refusal once the model repeats the same call and result the agent's limit of times", async () => {
		const { apiJson, createResource, listAllEvents, waitForSession } = helpers()
		const prompt = "repeat-forever"
		fakeOpenAI.setHandler(async (request: RecordedOpenAIRequest): Promise<FakeOpenAIAction> =>
			request.lastUserText === prompt
				? { kind: "tool_call", name: "bash", arguments: { command: "echo same" } }
				: scripted(request),
		)
		const agent = await createResource<{ readonly id: string }>("/v1/agents", {
			name: "Repeating agent",
			model: "gpt-4o-mini",
			max_identical_tool_calls: 3,
		})
		const session = await createResource<{ readonly id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environmentId,
		})
		const sent = await apiJson(`/v1/sessions/${session.id}/events`, {
			method: "POST",
			body: { events: [userMessage(prompt)] },
		})
		expect(sent.status).toBe(200)
		await waitForSession(
			session.id,
			(current) => current.status === "idle" && current.turn === 1,
			120_000,
		)
		const events = await listAllEvents(session.id)
		expect(
			events.findLast((event) => event.type === "session.status_idle" && event.turn === 1),
		).toMatchObject({ stop_reason: { type: "refusal" } })
		expect(events.filter((event) => event.type === "agent.tool_use")).toHaveLength(3)
		expect(
			events.findLast((event) => event.type === "agent.message")?.content?.[0]?.text,
		).toContain("same tool call with the same arguments")
		expect(fakeOpenAI.requests.filter((req) => req.lastUserText === prompt)).toHaveLength(3)
	}, 240_000)
})
