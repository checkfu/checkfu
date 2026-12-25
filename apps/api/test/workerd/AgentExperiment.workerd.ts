import { afterAll, beforeAll, expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { TEST_MODEL } from "./TestModel.ts"
import { startAlchemyDev, userMessage } from "./WorkerdStack.ts"

interface Arm {
	readonly version: number
	readonly runs: number
	readonly completed: number
}
interface Experiment {
	readonly state: string
	readonly confirmation: string
	readonly baseline: Arm
	readonly candidate: Arm
}
type ExperimentChange =
	| { readonly type: "plan"; readonly share: number }
	| { readonly type: "apply" | "promote"; readonly confirmation: string }

const BASELINE = "Answer as the baseline."
const CANDIDATE = "Answer as the candidate."
const promptOf = (version: number) => (version === 1 ? BASELINE : CANDIDATE)

let model: FakeOpenAIResponsesServer
let gitHub: Awaited<ReturnType<typeof startFakeGitHubServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>> | undefined
const { apiJson, createResource, waitForSession } = piSessionHelpers({
	baseUrl: () => worker?.baseUrl ?? "",
	agentId: () => "",
	environmentId: () => "",
})

beforeAll(async () => {
	model = await startFakeOpenAIResponsesServer(() => ({ kind: "reply", text: "Done." }))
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
	try {
		await worker?.stop()
	} finally {
		await Promise.all([model?.close(), gitHub?.close()])
	}
}, 60_000)

it(
	"runs each session of an experiment on its assigned version, counts its run for that version, and serves the promoted one",
	{ timeout: 180_000, tags: ["acceptance"] },
	async () => {
		const [agent, environment] = await Promise.all([
			createResource("/v1/agents", { name: "Writer", model: TEST_MODEL, system: BASELINE }),
			createResource("/v1/environments", { name: "Writer" }),
		])
		const path = `/v1/agents/${agent.id}`
		const change = async (body: ExperimentChange) => {
			const changed = await apiJson<{ readonly experiment: Experiment }>(`${path}/experiment`, {
				method: "POST",
				body,
			})
			expect(changed.status, JSON.stringify(changed.body)).toBe(200)
			return changed.body.experiment
		}
		/** Opens an unpinned session, runs its first turn, and says which version answered. */
		const visit = async (actor: string) => {
			const question = `Hello from ${actor}`
			const session = await createResource<{
				readonly id: string
				readonly agent: { readonly version: number }
			}>("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
				initial_events: [{ ...userMessage(question), actor }],
			})
			await waitForSession(session.id, ({ status, turn }) => status === "idle" && turn === 1)
			const asked = model.requests.filter(({ lastUserText }) => lastUserText === question)
			expect(asked).toHaveLength(1)
			expect(JSON.stringify(asked[0]?.body)).toContain(promptOf(session.agent.version))
			return session.agent.version
		}

		const draft = await apiJson(path, {
			method: "POST",
			body: { target: "draft", system: CANDIDATE },
		})
		expect(draft.status, JSON.stringify(draft.body)).toBe(200)
		const planned = await change({ type: "plan", share: 50 })
		expect(await visit("before")).toBe(1)
		const running = await change({ type: "apply", confirmation: planned.confirmation })
		expect(running).toMatchObject({
			state: "running",
			baseline: { runs: 0 },
			candidate: { runs: 0 },
		})

		const seen = new Map([
			[1, 0],
			[2, 0],
		])
		// Each actor's arm is a hash of a new experiment ID, so visit until both arms have served one.
		for (let actor = 1; actor <= 40 && [...seen.values()].includes(0); actor++) {
			const version = await visit(`customer-${actor}`)
			seen.set(version, (seen.get(version) ?? 0) + 1)
		}
		expect([...seen.values()]).not.toContain(0)
		await expect
			.poll(async () => (await apiJson<Experiment>(`${path}/experiment`)).body, {
				timeout: 30_000,
				interval: 500,
			})
			.toMatchObject({
				state: "running",
				baseline: { version: 1, runs: seen.get(1), completed: seen.get(1) },
				candidate: { version: 2, runs: seen.get(2), completed: seen.get(2) },
			})

		const promoted = await change({ type: "promote", confirmation: running.confirmation })
		expect(promoted.state).toBe("promoted")
		expect(await visit("after")).toBe(2)
	},
)
