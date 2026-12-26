import { MAX_AGENT_SYSTEM_LENGTH, MAX_CUSTOM_TOOL_DESCRIPTION_LENGTH } from "@checkfu/sdk/Schemas"
import { afterAll, beforeAll, expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { PI_WORKER_STARTUP_TIMEOUT_MS } from "./PiSessionStack.ts"
import { TEST_MODEL } from "./TestModel.ts"
import { apiAt, startAlchemyDev } from "./WorkerdStack.ts"

let model: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
let gitHub: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
const { apiJson } = apiAt(() => worker.baseUrl)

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

interface Page {
	readonly data: ReadonlyArray<{ readonly id: string; readonly version: number }>
	readonly next_page: string | null
}

const readAll = async (path: string) => {
	const read: Array<{ readonly id: string; readonly version: number }> = []
	let page: string | null = null
	do {
		const answer: { readonly status: number; readonly body: Page } = await apiJson<Page>(
			`${path}?limit=100${page === null ? "" : `&page=${encodeURIComponent(page)}`}`,
		)
		expect(
			answer.status,
			`${path} after ${read.length}: ${JSON.stringify(answer.body).slice(0, 300)}`,
		).toBe(200)
		read.push(...answer.body.data)
		page = answer.body.next_page
	} while (page !== null)
	return read
}

const largest = (index: number) => ({
	name: `Large ${index}`,
	model: TEST_MODEL,
	system: `${index} `.padEnd(MAX_AGENT_SYSTEM_LENGTH, "漢"),
	tools: Array.from({ length: 46 }, (_, tool) => ({
		type: "custom",
		name: `tool_${tool}`,
		description: "漢".repeat(MAX_CUSTOM_TOOL_DESCRIPTION_LENGTH),
		input_schema: { type: "object" },
	})),
})

const save = async (path: string, index: number) => {
	const saved = await apiJson<{ readonly id: string }>(path, {
		method: "POST",
		body: largest(index),
	})
	expect(saved.status, JSON.stringify(saved.body).slice(0, 300)).toBeLessThan(300)
	return saved.body.id
}

it(
	"lists agents and versions of the largest size an agent may have",
	{ timeout: 300_000 },
	async () => {
		const ids: Array<string> = []
		for (let index = 0; index < 60; index++) {
			ids.push(await save("/v1/agents", index))
		}
		const [first = ""] = ids
		for (let index = 1; index < 60; index++) {
			await save(`/v1/agents/${first}`, 1000 + index)
		}
		const agents = await readAll("/v1/agents").then((rows) => rows.map(({ id }) => id), String)
		const versions = await readAll(`/v1/agents/${first}/versions`).then(
			(rows) => rows.map(({ version }) => version),
			String,
		)
		expect({ agents, versions }).toEqual({
			agents: ids.toReversed(),
			versions: Array.from({ length: 60 }, (_, index) => 60 - index),
		})
	},
)
