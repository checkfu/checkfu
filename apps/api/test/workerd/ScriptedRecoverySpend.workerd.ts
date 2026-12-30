import type { SessionRunResource } from "@checkfu/sdk/Api"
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
import { OTHER_TEST_MODEL, TEST_MODEL } from "./TestModel.ts"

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
			model: TEST_MODEL,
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

		// One request may cost several thousand micro-USD at its largest output; a 1,000 cap holds none.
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
			model_spend_limit_micro_usd: 100_000,
		})
		expect(roomy.body).toMatchObject({ status: "completed", text: "fits" })

		const free = await run({ prompt: "[reply:free]" })
		expect(free.body).toMatchObject({ status: "completed", text: "free" })
	}, 120_000)

	it("keeps the gateway failure and skips retries and backups until the caller clears the session cap", async () => {
		const { apiJson, createResource } = helpers()
		const agent = await createResource("/v1/agents", {
			name: "Capped with a backup",
			model: { id: TEST_MODEL, fallbacks: [{ id: OTHER_TEST_MODEL }] },
		})
		const session = await createResource("/v1/sessions", {
			agent: agent.id,
			environment_id: environmentId,
			model_spend_limit_micro_usd: 1_000_000,
		})
		const path = `/v1/sessions/${session.id}`
		const run = (prompt: string) =>
			apiJson<typeof SessionRunResource.Encoded>(`${path}/runs`, {
				method: "POST",
				body: { prompt, wait: true, timeout_ms: 60_000 },
			})
		const before = fakeOpenAI.requests.length
		fakeOpenAI.setHandler((request) =>
			request.lastUserText === "Read the report."
				? { kind: "http_error", status: 522, message: "Connection timed out" }
				: scripted(request),
		)
		const failed = await run("Read the report.")
		expect(failed.body.status).toBe("failed")
		expect(failed.body.error?.message).toContain("522")
		expect((await run("[reply:blocked]")).body).toMatchObject({
			status: "stopped",
			stop_reason: { type: "budget_unavailable" },
		})
		expect((await apiJson(`${path}/usage`)).body).toMatchObject({
			requests_started: 1,
			unpriced_requests: 1,
		})
		expect(fakeOpenAI.requests).toHaveLength(before + 1)
		expect(
			(await apiJson(path, { method: "POST", body: { model_spend_limit_micro_usd: null } })).status,
		).toBe(200)
		expect((await run("[reply:resumed]")).body).toMatchObject({
			status: "completed",
			text: "resumed",
		})
		expect(fakeOpenAI.requests).toHaveLength(before + 2)
	}, 180_000)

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

	// One wait serves both: neither Session is read during it, as when a schedule or webhook started them.
	it("ends a crashed turn that no client reads again, and leaves a healthy turn alone when it outlasts the recovery interval unread", async () => {
		const { apiJson, createSession, listAllEvents, waitForSession } = helpers()
		const abandonedPrompt = "abandoned-turn [reply:never]"
		const healthyPrompt = "slow-healthy-turn"
		const release = Promise.withResolvers<string | null>()
		let restarted = false

		fakeOpenAI.setHandler(async (request: RecordedOpenAIRequest): Promise<FakeOpenAIAction> => {
			if (request.lastUserText === abandonedPrompt) {
				return restarted
					? { kind: "reply", text: "unexpected replay after crash" }
					: { kind: "hold" }
			}
			return request.lastUserText === healthyPrompt
				? { kind: "hold", release: release.promise }
				: scripted(request)
		})
		const start = async (sessionId: string, prompt: string) => {
			const sent = await apiJson(`/v1/sessions/${sessionId}/events`, {
				method: "POST",
				body: { events: [userMessage(prompt)] },
			})
			expect(sent.status).toBe(200)
			return fakeOpenAI.waitForRequest((req) => req.lastUserText === prompt, 30_000)
		}

		const abandoned = await createSession()
		const held = await start(abandoned.id, abandonedPrompt)
		await worker.crash()
		await expect.poll(held.aborted, { timeout: 15_000 }).toBe(true)
		restarted = true
		await restartWorker()

		const healthy = await createSession()
		collector.reset()
		await start(healthy.id, healthyPrompt)
		await sleep(UNWATCHED_MS)

		// A read returns the state from before it starts any recovery of its own.
		const ended = await apiJson<SessionResource>(`/v1/sessions/${abandoned.id}`)
		expect(ended.status).toBe(200)
		expect(ended.body).toMatchObject({ status: "idle", turn: 1 })
		const abandonedEvents = await listAllEvents(abandoned.id)
		expect(
			abandonedEvents.findLast((event) => event.type === "session.status_idle" && event.turn === 1),
		).toMatchObject({ turn: 1, stop_reason: { type: "interrupted" } })

		release.resolve("slow-and-healthy")
		await waitForSession(healthy.id, (current) => current.status === "idle", 5000)
		const first = await apiJson<SessionResource>(`/v1/sessions/${healthy.id}`)
		expect(first.status).toBe(200)
		expect(first.body).toMatchObject({ status: "idle", turn: 1 })
		const events = await listAllEvents(healthy.id)
		expect(
			events.findLast((event) => event.type === "session.status_idle" && event.turn === 1),
		).toMatchObject({ turn: 1, stop_reason: { type: "end_turn" } })
		expect(events.findLast((event) => event.type === "agent.message")?.content?.[0]?.text).toBe(
			"slow-and-healthy",
		)
		expect(events.filter((event) => event.type === "session.error")).toHaveLength(0)
		// The healthy turn ran once, with no recovery attached to it, and the crashed one never ran again.
		expect(collector.snapshot().rpcByEdge["SessionDO->SessionHostWorker.runTurn"]).toBe(1)
		for (const prompt of [abandonedPrompt, healthyPrompt]) {
			expect(fakeOpenAI.requests.filter((req) => req.lastUserText === prompt)).toHaveLength(1)
		}
	}, 240_000)

	describe.concurrent("model stream idle timeout", () => {
		const cases = [
			{ cap: "no spend cap", sent: 2, session: {}, run: {} },
			{
				cap: "a Session limit",
				sent: 1,
				session: { model_spend_limit_micro_usd: 1_000_000 },
				run: {},
			},
			{ cap: "a run cap", sent: 1, session: {}, run: { model_spend_limit_micro_usd: 1_000_000 } },
		].map((limits) => ({ ...limits, prompt: `stalled-stream under ${limits.cap}` }))

		beforeAll(() => {
			fakeOpenAI.setHandler((request) =>
				cases.some(({ prompt }) => request.lastUserText === prompt)
					? { kind: "hold" }
					: scripted(request),
			)
		})

		it.for(cases)(
			"ends a turn whose model stays silent under $cap after $sent requests",
			{ timeout: 180_000 },
			async (limits, { expect }) => {
				const { apiJson, createResource, listAllEvents, waitForSession } = helpers()
				const { prompt } = limits
				const agent = await createResource<{ readonly id: string }>("/v1/agents", {
					name: "Stream idle agent",
					model: TEST_MODEL,
					stream_idle_timeout_seconds: 5,
				})
				const session = await createResource<{ readonly id: string }>("/v1/sessions", {
					agent: agent.id,
					environment_id: environmentId,
					...limits.session,
				})
				const startedAt = Date.now()
				const sent = await apiJson(`/v1/sessions/${session.id}/runs`, {
					method: "POST",
					body: { prompt, ...limits.run },
				})
				expect(sent.status).toBe(201)
				const held = await fakeOpenAI.waitForRequest((req) => req.lastUserText === prompt, 30_000)
				await waitForSession(
					session.id,
					(current) => current.status === "idle" && current.turn === 1,
					60_000,
				)
				expect(Date.now() - startedAt).toBeGreaterThanOrEqual(limits.sent * 5000)
				expect(held.aborted()).toBe(true)
				const events = await listAllEvents(session.id)
				expect(events.find((event) => event.type === "session.error")).toMatchObject({
					error: { type: "model_stream_idle" },
				})
				expect(fakeOpenAI.requests.filter((req) => req.lastUserText === prompt)).toHaveLength(
					limits.sent,
				)
				expect(
					events.findLast((event) => event.type === "session.status_idle" && event.turn === 1),
				).toMatchObject({ stop_reason: { type: "retries_exhausted" } })
			},
		)
	})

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
			model: TEST_MODEL,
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
