import { WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import { afterAll, beforeAll, expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { TEST_MODEL } from "./TestModel.ts"
import { apiAt, startAlchemyDev, userMessage } from "./WorkerdStack.ts"

const HELD = "The colour is teal."
const release = Promise.withResolvers<void>()
let model: FakeOpenAIResponsesServer
let gitHub: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
const { apiJson } = apiAt(() => worker?.baseUrl ?? "")

const created = async (path: string, body: unknown, headers = {}) => {
	const made = await apiJson<{ readonly id: string }>(path, { method: "POST", body, headers })
	expect(made.status, `${path}: ${JSON.stringify(made.body)}`).toBe(201)
	return made.body.id
}

beforeAll(async () => {
	model = await startFakeOpenAIResponsesServer(async ({ lastUserText }) => {
		if (lastUserText === HELD) {
			await release.promise
		}
		return { kind: "reply", text: `Heard: ${lastUserText}` }
	})
	gitHub = await startFakeGitHubServer([])
	worker = await startAlchemyDev(model.baseUrl, gitHub.baseUrl, undefined, {
		waitForApply: true,
		fixture: {
			config: "apps/api/test/workerd/TurnBudgetFixture.stack.ts",
			stack: "TurnBudgetFixture",
			worker: "ApiWorker",
		},
	})
}, 480_000)

afterAll(async () => {
	release.resolve()
	try {
		await worker?.stop()
	} finally {
		await Promise.all([model?.close(), gitHub?.close()])
	}
}, 60_000)

it(
	"finishes the turn that ran when its workspace was archived, and continues the conversation once it is restored",
	{ timeout: 180_000, tags: ["acceptance"] },
	async () => {
		const workspace = await created("/v1/workspaces", { name: "Seasonal" })
		const headers = { [WORKSPACE_HEADER]: workspace }
		const [agent, environment_id] = await Promise.all([
			created("/v1/agents", { name: "Notes", model: TEST_MODEL }, headers),
			created("/v1/environments", { name: "Notes" }, headers),
		])
		const session = `/v1/sessions/${await created("/v1/sessions", { agent, environment_id }, headers)}`
		const send = (text: string) =>
			apiJson(`${session}/events`, {
				method: "POST",
				body: { events: [userMessage(text)] },
				headers,
			})
		const settled = (turn: number) =>
			expect
				.poll(async () => (await apiJson(session, { headers })).body, { timeout: 30_000 })
				.toMatchObject({ status: "idle", turn })
		const move = async (to: "archive" | "restore") =>
			expect((await apiJson(`/v1/workspaces/${workspace}/${to}`, { method: "POST" })).status).toBe(
				200,
			)

		expect((await send("The code word is heron.")).status).toBe(200)
		await settled(1)
		expect((await send(HELD)).status).toBe(200)
		await model.waitForRequest(({ lastUserText }) => lastUserText === HELD)
		await move("archive")
		expect(await send("Too early.")).toMatchObject({
			status: 409,
			body: { error: { code: "resource_archived" } },
		})
		release.resolve()
		await settled(2)

		await move("restore")
		expect((await send("What is known?")).status).toBe(200)
		await settled(3)
		const asked = model.requests.findLast(({ lastUserText }) => lastUserText === "What is known?")
		expect(asked?.userTexts).toEqual(["The code word is heron.", HELD, "What is known?"])
		expect(asked?.assistantTexts).toEqual(["Heard: The code word is heron.", `Heard: ${HELD}`])
	},
)
