import type { SessionRunResource } from "@checkfu/sdk/Api"
import { expect, it } from "vitest"
import { removeCrashedRuntimes } from "./CrashedRuntimes.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { TEST_MODEL } from "./TestModel.ts"
import { startJudgmentWorker } from "./WorkflowJudgmentFixture.ts"

type Run = typeof SessionRunResource.Encoded

const FINISHED = "Say it once."
const CUT_OFF = "Say it across a restart."
const ABANDONED = "Say it to nobody."

it(
	"answers a repeated keyed POST /v1/runs with the run a killed Worker stopped, and ends the session of a run nobody asks for again",
	{ tags: ["acceptance"], timeout: 540_000 },
	async ({ signal }) => {
		let restarted = false
		const model = await startFakeOpenAIResponsesServer(({ lastUserText }) =>
			restarted || lastUserText.includes(FINISHED)
				? { kind: "reply", text: "Said." }
				: { kind: "hold" },
		)
		const asked = (prompt: string) =>
			model.requests.filter(({ lastUserText }) => lastUserText.includes(prompt)).length
		let worker: Awaited<ReturnType<typeof startJudgmentWorker>> | undefined
		const stages = new Set<string>()
		try {
			worker = await startJudgmentWorker(model.baseUrl, model.baseUrl, signal)
			stages.add(worker.stage)
			const { apiFetch, apiJson, createResource } = piSessionHelpers({
				baseUrl: () => worker?.baseUrl ?? "",
				agentId: () => "",
				environmentId: () => "",
			})
			const agent = await createResource("/v1/agents", {
				name: "Answers once",
				model: TEST_MODEL,
				replies_only: true,
			})
			const run = (prompt: string, timeout_ms: number, key?: string) =>
				apiJson<Run & { readonly error?: { readonly code?: string } | null }>("/v1/runs", {
					method: "POST",
					...(key === undefined ? {} : { headers: { "idempotency-key": key } }),
					body: { agent: agent.id, prompt, timeout_ms },
					signal,
				})
			const sessionStatus = async (id: string) => (await apiFetch(`/v1/sessions/${id}`)).status
			const runningSessions = async () => {
				const { body } = await apiJson<{
					readonly data: ReadonlyArray<{ readonly id: string; readonly status: string }>
				}>("/v1/sessions")
				return body.data.filter(({ status }) => status === "running").map(({ id }) => id)
			}

			const [first, during] = await Promise.all([
				run(FINISHED, 60_000, "finished"),
				run(FINISHED, 60_000, "finished"),
			])
			expect(first, JSON.stringify(first.body)).toMatchObject({
				status: 200,
				body: { status: "completed", text: "Said.", turn: 1 },
			})
			expect(during).toEqual(first)
			expect(asked(FINISHED)).toBe(1)
			expect(await run(FINISHED + " Louder.", 60_000, "finished")).toMatchObject({
				status: 409,
				body: { error: { code: "idempotency_key_reused" } },
			})

			const lost = Promise.allSettled([run(CUT_OFF, 120_000, "cut-off"), run(ABANDONED, 30_000)])
			await expect
				.poll(() => [asked(CUT_OFF), asked(ABANDONED)], { timeout: 30_000 })
				.toEqual([1, 1])
			await expect.poll(runningSessions, { timeout: 30_000 }).toHaveLength(2)
			const started = await runningSessions()
			await worker.crash()
			expect((await lost).map(({ status }) => status)).toEqual(["rejected", "rejected"])
			restarted = true
			worker = await startJudgmentWorker(model.baseUrl, model.baseUrl, signal, worker.stage)

			// The model may have answered the request that was cut off, so it is not sent again.
			const repeated = await run(CUT_OFF, 120_000, "cut-off")
			expect(repeated, JSON.stringify(repeated.body)).toMatchObject({
				status: 200,
				body: { status: "stopped", stop_reason: { type: "interrupted" }, text: null, turn: 1 },
			})
			expect(started).toContain(repeated.body.session_id)
			expect(await run(CUT_OFF, 120_000, "cut-off")).toEqual(repeated)
			expect(await run(FINISHED, 60_000, "finished")).toEqual(first)
			expect([asked(CUT_OFF), asked(FINISHED)]).toEqual([1, 1])
			expect(await sessionStatus(repeated.body.session_id)).toBe(404)

			const anew = await run(CUT_OFF, 60_000, "cut-off again")
			expect(anew, JSON.stringify(anew.body)).toMatchObject({
				status: 200,
				body: { status: "completed", text: "Said.", turn: 1 },
			})
			expect(asked(CUT_OFF)).toBe(2)

			// Nobody sends this run again: its session is deleted by the end it was made with.
			const abandoned = started.find((id) => id !== repeated.body.session_id) ?? ""
			await expect
				.poll(() => sessionStatus(abandoned), { timeout: 240_000, interval: 2000 })
				.toBe(404)
		} finally {
			try {
				await worker?.stop()
			} finally {
				await Promise.all([model.close(), removeCrashedRuntimes(stages)])
			}
		}
	},
)
