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

interface SessionEvent {
	readonly type: string
	readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>
}

const PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

const held = new Map<string, PromiseWithResolvers<void>>()
const holdOn = (text: string) => {
	const hold = Promise.withResolvers<void>()
	held.set(text, hold)
	return hold
}

const answer = async (request: RecordedOpenAIRequest): Promise<FakeOpenAIAction> => {
	const hold = held.get(request.lastUserText)
	if (hold !== undefined) {
		await hold.promise
		return { kind: "reply", text: `First answer to ${request.lastUserText}` }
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
	agent = await created("/v1/agents", { name: "Reports", harness: "pi", model: "gpt-4o-mini" })
	environment_id = await created("/v1/environments", { name: "Reports" })
}, PI_WORKER_STARTUP_TIMEOUT_MS + 60_000)

afterAll(async () => {
	for (const hold of held.values()) {
		hold.resolve()
	}
	try {
		await worker?.stop()
	} finally {
		await Promise.all([model?.close(), gitHub?.close()])
	}
})

describe(
	"messages sent to a session on the whole stack",
	{ timeout: 300_000, tags: ["acceptance"] },
	() => {
		it("answers a text message sent while a turn runs within that turn", async () => {
			const session = await created("/v1/sessions", { agent, environment_id })
			const hold = holdOn("Find the report")
			expect((await send(session, userMessage("Find the report"))).status).toBe(200)
			await model.waitForRequest((request) => request.lastUserText === "Find the report", 120_000)
			expect((await send(session, userMessage("Only the March one"))).status).toBe(200)
			hold.resolve()

			await settled(session, 1)
			const answered = model.requests.filter(
				(request) => request.lastUserText === "Only the March one",
			)
			expect(answered).toHaveLength(1)
			expect(answered[0]?.userTexts).toEqual(["Find the report", "Only the March one"])
			expect(answered[0]?.assistantTexts).toEqual(["First answer to Find the report"])
			// A turn publishes one answer; the reply before the steer stays in the model's context only.
			expect(await messages(session)).toEqual([
				"user.message: Find the report",
				"user.message: Only the March one",
				"agent.message: Answer after: Find the report | Only the March one",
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

			await expect
				.poll(
					async () => {
						const status = await read(session)
						const recorded = await messages(session)
						return status.status === "idle" && recorded.at(-1)?.includes("agent.message")
							? recorded
							: null
					},
					{ timeout: 120_000, interval: 500 },
				)
				.not.toBeNull()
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
