import { setTimeout as sleep } from "node:timers/promises"
import { Checkfu } from "@checkfu/sdk"
import { afterAll, beforeAll, expect, it } from "vitest"
import { startFakeGitHubServer } from "./FakeGitHubServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import type { FakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { TEST_MODEL, OTHER_TEST_MODEL } from "./TestModel.ts"
import { TEST_API_KEY, startAlchemyDev } from "./WorkerdStack.ts"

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

const seenBy = (question: string) => {
	const request = model.requests.findLast(({ lastUserText }) => lastUserText === question)
	expect(request, question).toBeDefined()
	return JSON.stringify(request?.body)
}

beforeAll(async () => {
	model = await startFakeOpenAIResponsesServer(({ lastUserText, body }) => ({
		kind: "reply",
		text: JSON.stringify(body).includes("You summarize prior conversation history")
			? "The project is named Kingfisher."
			: lastUserText.startsWith("Report ")
				? "Noted."
				: `Heard: ${lastUserText}`,
		inputTokens: lastUserText === "End of report" ? 1_049_000 : 17,
		outputTokens: 9,
	}))
	gitHub = await startFakeGitHubServer([])
	await start()
	const made = await Promise.all([
		createResource("/v1/agents", { name: "Notes", model: TEST_MODEL }),
		createResource("/v1/environments", { name: "Notes" }),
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

it(
	"keeps a session's own commands and switches agent skills only when the session changes version",
	{ timeout: 120_000 },
	async () => {
		if (!worker) {
			throw new Error("The stack did not start.")
		}
		const client = new Checkfu({ baseURL: worker.baseUrl, apiKey: TEST_API_KEY })
		try {
			const skill = async (name: string) => {
				const content = `---\nname: ${name}\ndescription: Check ${name}.\n---\n# Review`
				const artifact = await client.artifacts.create({
					name,
					files: [{ path: "SKILL.md", content }],
				})
				return { type: "skill" as const, artifact_id: artifact.id }
			}
			const writer = await client.agents.create({
				name: "Writer",
				model: TEST_MODEL,
				skills: [await skill("spelling")],
			})
			const session = await client.sessions.create({
				agent: writer.id,
				environment_id: environment,
				resources: [await skill("links")],
			})
			const next = await client.agents.update(writer.id, { skills: [await skill("grammar")] })
			const menu = async () =>
				(await client.sessions.listCommands(session.id)).commands.map(({ name }) => name).toSorted()
			expect(await menu()).toEqual(["compact", "links", "reset_context", "spelling"])
			await client.sessions.update(session.id, { agent_version: next.version })
			expect(await menu()).toEqual(["compact", "grammar", "links", "reset_context"])
		} finally {
			await client.close()
		}
	},
)

it(
	"starts the next turn from the summary a reset gave, also after a restart, and from nothing after a reset without one",
	{ timeout: 240_000, tags: ["acceptance"] },
	async () => {
		const session = await createSession()
		const path = `/v1/sessions/${session.id}`
		const reset = (body: { readonly summary?: string }) =>
			apiJson(`${path}/reset-context`, { method: "POST", body })
		const changed = {
			status: 200,
			body: {
				type: "session_context_changed",
				session_id: session.id,
				change: "reset",
				changed: true,
			},
		}

		expect((await reset({})).status).toBe(409)
		await replyAfterTurn(session.id, "The code word is heron.", 1)
		expect(await reset({ summary: "The colour is teal." })).toMatchObject(changed)
		if (worker === undefined) {
			throw new Error("The stack is not running.")
		}
		const { stage } = worker
		await worker.crash()
		await start(stage)

		expect(await replyAfterTurn(session.id, "What is known?", 2)).toBe("Heard: What is known?")
		expect(seenBy("What is known?")).toContain("The colour is teal.")
		expect(seenBy("What is known?")).not.toContain("heron")
		// This agent has no prompt: the session's own text is the prompt, not a change to one.
		expect(seenBy("What is known?")).toContain("absolute paths in the durable /workspace")
		expect(model.requests.map(({ body }) => JSON.stringify(body)).join()).not.toContain(
			"Updated system prompt section",
		)

		expect(await reset({})).toMatchObject(changed)
		const child = await apiJson<{ id: string }>(`${path}/fork`, { method: "POST", body: {} })
		expect(child.status).toBe(201)
		expect(await replyAfterTurn(child.body.id, "And in the fork?", 3)).toBe(
			"Heard: And in the fork?",
		)
		expect(seenBy("And in the fork?")).not.toMatch(/teal|heron|What is known/u)
		expect(await replyAfterTurn(session.id, "And now?", 3)).toBe("Heard: And now?")
		expect(seenBy("And now?")).not.toMatch(/teal|heron|What is known/u)

		const said = (await listAllEvents(session.id)).flatMap(({ type, content }) =>
			type === "user.message" ? [content?.[0]?.text] : [],
		)
		expect(said).toEqual(["The code word is heron.", "What is known?", "And now?"])
		// A reset asks no model, so only the three turns are recorded.
		await expect
			.poll(async () => (await apiJson(`${path}/usage/requests`)).body, { timeout: 20_000 })
			.toMatchObject({
				data: [1, 2, 3].map(() => ({ usage: { input_tokens: 17, output_tokens: 9 } })),
			})
	},
)

it(
	"keeps a reset across model switches without changing the event history",
	{ timeout: 180_000, tags: ["acceptance"] },
	async () => {
		const { id } = await createSession()
		const path = `/v1/sessions/${id}`
		const switchModel = async (model: string) => {
			const selected = await apiJson(`${path}/runtime`, { method: "POST", body: { model } })
			expect(selected.status, JSON.stringify(selected.body)).toBe(200)
		}
		const reset = async (body: { summary?: string }) => {
			expect(await apiJson(`${path}/reset-context`, { method: "POST", body })).toMatchObject({
				status: 200,
				body: { changed: true },
			})
		}
		await replyAfterTurn(id, "old details", 1)
		await reset({ summary: "new summary" })
		await switchModel(OTHER_TEST_MODEL)
		await replyAfterTurn(id, "current question", 2)
		expect(seenBy("current question")).toContain("new summary")
		expect(seenBy("current question")).not.toContain("old details")
		await switchModel(TEST_MODEL)
		await replyAfterTurn(id, "following question", 3)
		expect(seenBy("following question")).toContain("current question")
		expect(seenBy("following question")).not.toContain("old details")
		await reset({})
		await switchModel(OTHER_TEST_MODEL)
		await replyAfterTurn(id, "starting over", 4)
		expect(seenBy("starting over")).not.toMatch(
			/old details|new summary|current question|following question/u,
		)
		expect(JSON.stringify(await listAllEvents(id))).toContain("old details")
	},
)

it(
	"applies a reset that meets a new message or refuses it, and answers the message either way",
	{ timeout: 180_000, tags: ["acceptance"] },
	async () => {
		const outcomes = await Promise.all(
			Array.from({ length: 10 }, async (_, index) => {
				const { id } = await createSession()
				const [first, second, third] = [`Alpha ${index}.`, `Beta ${index}.`, `Gamma ${index}.`]
				const summary = `Summary ${index}.`
				await replyAfterTurn(id, first, 1)
				// The later sessions reset after a growing delay, to meet the message at different points of its turn.
				const [reply, reset] = await Promise.all([
					replyAfterTurn(id, second, 2),
					sleep(index * 15).then(() =>
						apiJson(`/v1/sessions/${id}/reset-context`, { method: "POST", body: { summary } }),
					),
				])
				expect(reply).toBe(`Heard: ${second}`)
				expect([200, 409], JSON.stringify(reset.body)).toContain(reset.status)
				expect(await replyAfterTurn(id, third, 3)).toBe(`Heard: ${third}`)
				const request = model.requests.findLast(({ lastUserText }) => lastUserText === third)
				const sent = JSON.stringify(request?.body)
				return {
					status: reset.status,
					summary: sent.includes(summary),
					first: sent.includes(first),
				}
			}),
		)
		for (const { status, ...context } of outcomes) {
			expect(context, JSON.stringify(outcomes)).toEqual(
				status === 200 ? { summary: true, first: false } : { summary: false, first: true },
			)
		}
		expect(outcomes.map(({ status }) => status)).toContain(200)
	},
)

it(
	"reports automatic compaction once and keeps the summary in the conversation",
	{ timeout: 240_000, tags: ["acceptance"] },
	async () => {
		const { id } = await createSession()
		for (let turn = 1; turn <= 7; turn++) {
			await replyAfterTurn(id, `Report ${turn} ${"p".repeat(16_000)}`, turn)
		}
		await replyAfterTurn(id, "End of report", 8)
		await replyAfterTurn(id, "What project?", 9)
		await replyAfterTurn(id, "Continue work", 10)
		const idle = (await listAllEvents(id)).filter((event) => event.type === "session.status_idle")
		expect(idle.slice(-3)).toMatchObject([
			{ turn: 8, context: { used_tokens: 1_049_009, compacted: false } },
			{ turn: 9, context: { used_tokens: 26, compacted: true } },
			{ turn: 10, context: { used_tokens: 26, compacted: false } },
		])
		expect(seenBy("What project?")).toContain("Kingfisher")
		expect(seenBy("Continue work")).toContain("Kingfisher")
	},
)
