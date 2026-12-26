import { afterAll, beforeAll, expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { OTHER_TEST_MODEL, TEST_MODEL } from "./TestModel.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

interface ToolResult {
	readonly type: "user.custom_tool_result"
	readonly custom_tool_use_id: string | undefined
	readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
}

const ASK = "Look up order 4411."
let model: FakeOpenAIResponsesServer
let gitHub: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
let agent = ""
let environment = ""
const { apiJson, createResource, createSession, listAllEvents, replyAfterTurn } = piSessionHelpers({
	baseUrl: () => worker?.baseUrl ?? "",
	agentId: () => agent,
	environmentId: () => environment,
})
const start = async (stage?: string) => {
	worker = await startAlchemyDev(model.baseUrl, gitHub.baseUrl, stage, {
		waitForApply: true,
		fixture: {
			config: "apps/api/test/workerd/TurnBudgetFixture.stack.ts",
			stack: "TurnBudgetFixture",
			worker: "ApiWorker",
		},
	})
}

beforeAll(async () => {
	model = await startFakeOpenAIResponsesServer(({ lastUserText, toolOutputs }) =>
		lastUserText === ASK && toolOutputs.length === 0
			? { kind: "tool_call", name: "find_order", arguments: { id: "4411" } }
			: // Not the question: only the stored user message may bring it to the next model.
				{ kind: "reply", text: "Done." },
	)
	gitHub = await startFakeGitHubServer([])
	await start()
	const made = await Promise.all([
		createResource("/v1/agents", {
			name: "Orders",
			model: TEST_MODEL,
			tools: [
				{
					type: "custom",
					name: "find_order",
					description: "Finds an order.",
					input_schema: { type: "object", properties: { id: { type: "string" } } },
				},
			],
		}),
		createResource("/v1/environments", { name: "Orders" }),
	])
	agent = made[0].id
	environment = made[1].id
}, 480_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		await Promise.all([model?.close(), gitHub?.close()])
	}
}, 60_000)

it.each([
	{ when: "without a restart", restart: false },
	{ when: "after a restart", restart: true },
])(
	"keeps the user's message for the next model when a tool result arrives $when",
	{ timeout: 240_000, tags: ["acceptance"] },
	async ({ restart }) => {
		const session = await createSession()
		const path = `/v1/sessions/${session.id}`
		const send = (event: ReturnType<typeof userMessage> | ToolResult) =>
			apiJson(`${path}/events`, { method: "POST", body: { events: [event] } })
		const stopsWith = (reason: string) =>
			expect
				.poll(
					async () =>
						(await listAllEvents(session.id)).findLast(({ type }) => type === "session.status_idle")
							?.stop_reason?.type,
					{ timeout: 45_000 },
				)
				.toBe(reason)

		expect((await send(userMessage(ASK))).status).toBe(200)
		await stopsWith("requires_action")
		const call = (await listAllEvents(session.id)).find(
			({ type }) => type === "agent.custom_tool_use",
		)
		expect(call).toBeDefined()
		if (restart) {
			if (worker === undefined) {
				throw new Error("The stack is not running.")
			}
			const { stage } = worker
			await worker.crash()
			await start(stage)
		}
		const answered = await send({
			type: "user.custom_tool_result",
			custom_tool_use_id: call?.id,
			content: [{ type: "text", text: "Shipped on Monday." }],
		})
		expect(answered.status, JSON.stringify(answered.body)).toBe(200)
		await stopsWith("end_turn")

		const selected = await apiJson(`${path}/runtime`, {
			method: "POST",
			body: { model: OTHER_TEST_MODEL },
		})
		expect(selected.status, JSON.stringify(selected.body)).toBe(200)
		const next = `What did I ask, restart ${restart}?`
		await replyAfterTurn(session.id, next, 2)
		const request = model.requests.findLast(({ lastUserText }) => lastUserText === next)
		expect(request?.body).toMatchObject({ model: OTHER_TEST_MODEL })
		expect(JSON.stringify(request?.body)).toContain(ASK)
	},
)
