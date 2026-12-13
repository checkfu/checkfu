import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS } from "./PiSessionStack.ts"
import { apiAt, startAlchemyDev, userMessage } from "./WorkerdStack.ts"

interface SessionEvent {
	readonly type: string
	readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>
}

it(
	"answers a message sent while a turn runs within that turn, before the turn ends",
	{ timeout: 900_000, tags: ["acceptance"] },
	async () => {
		const release = Promise.withResolvers<void>()
		const model = await startFakeOpenAIResponsesServer(async (request) => {
			if (request.lastUserText === "Find the report") {
				await release.promise
				return { kind: "reply", text: "Here is the report." }
			}
			return {
				kind: "reply",
				text: `Here is the March report, after: ${request.userTexts.join(" | ")}`,
			}
		})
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
		try {
			const made = await apiJson<{ readonly id: string }>("/v1/workspaces", {
				method: "POST",
				body: { name: "Steering" },
			})
			expect(made.status).toBe(201)
			const headers = { [WORKSPACE_HEADER]: made.body.id }
			const created = async (path: string, body: unknown): Promise<string> => {
				const res = await apiJson<{ readonly id: string }>(path, { method: "POST", body, headers })
				expect(res.status, path).toBe(201)
				return res.body.id
			}
			const agent = await created("/v1/agents", {
				name: "Reports",
				harness: "pi",
				model: "gpt-4o-mini",
			})
			const environment_id = await created("/v1/environments", { name: "Reports" })
			const session = await created("/v1/sessions", { agent, environment_id })
			const send = (text: string) =>
				apiJson(`/v1/sessions/${session}/events`, {
					method: "POST",
					body: { events: [userMessage(text)] },
					headers,
				})
			const read = async () =>
				(
					await apiJson<{ readonly status: string; readonly turn: number }>(
						`/v1/sessions/${session}`,
						{ headers },
					)
				).body

			expect((await send("Find the report")).status).toBe(200)
			await model.waitForRequest((request) => request.lastUserText === "Find the report", 120_000)
			expect((await send("Only the March one")).status).toBe(200)
			release.resolve()

			await expect
				.poll(read, { timeout: 120_000, interval: 500 })
				.toMatchObject({ status: "idle", turn: 1 })
			const answered = model.requests.filter(
				(request) => request.lastUserText === "Only the March one",
			)
			expect(answered).toHaveLength(1)
			expect(answered[0]?.userTexts).toEqual(["Find the report", "Only the March one"])
			expect(answered[0]?.assistantTexts).toEqual(["Here is the report."])

			// A turn publishes one answer; the reply before the steer stays in the model's context only.
			const events = await apiJson<{ readonly data: ReadonlyArray<SessionEvent> }>(
				`/v1/sessions/${session}/events?limit=100`,
				{ headers },
			)
			expect(events.status).toBe(200)
			const texts = events.body.data.flatMap((event) =>
				event.type === "user.message" || event.type === "agent.message"
					? [`${event.type}: ${(event.content ?? []).map((block) => block.text ?? "").join("")}`]
					: [],
			)
			expect(texts).toEqual([
				"user.message: Find the report",
				"user.message: Only the March one",
				"agent.message: Here is the March report, after: Find the report | Only the March one",
			])
		} finally {
			try {
				await worker.stop()
			} finally {
				await Promise.all([model.close(), gitHub.close()])
			}
		}
	},
)
