import { afterAll, beforeAll, expect, it } from "vitest"
import { startFakeAnthropicMessagesServer } from "./FakeAnthropicMessagesServer.ts"
import { startFakeOpenAIResponsesServer } from "./FakeOpenAIResponsesServer.ts"
import { piSessionHelpers } from "./PiSessionStack.ts"
import { startAlchemyDev, TEST_OPENAI_KEY } from "./WorkerdStack.ts"

let openai: Awaited<ReturnType<typeof startFakeOpenAIResponsesServer>>
let provider: Awaited<ReturnType<typeof startFakeAnthropicMessagesServer>>
let worker: Awaited<ReturnType<typeof startAlchemyDev>>
let environment: { readonly id: string }

const helpers = () =>
	piSessionHelpers({
		baseUrl: () => worker.baseUrl,
		agentId: () => "",
		environmentId: () => "",
	})

beforeAll(async () => {
	openai = await startFakeOpenAIResponsesServer((request) => ({
		kind: "reply",
		text: request.lastUserText.includes("again")
			? "Codex continued."
			: "Codex ran in the workspace.",
		inputTokens: 12,
		outputTokens: 9,
	}))
	provider = await startFakeAnthropicMessagesServer(({ body, model }) => {
		if (model === "deepseek-flash") {
			if (body.includes("Save the animal.")) {
				return body.includes('"tool_use_id":"toolu_deepseek_write"')
					? { text: "I saved the animal." }
					: {
							tool: "write",
							id: "toolu_deepseek_write",
							input: { path: "/mnt/session/outputs/animal.txt", content: "otter\n" },
						}
			}
			return {
				text: body.includes("What was the animal?")
					? "The animal was an otter."
					: "I will remember the otter.",
			}
		}
		if (body.includes("Remember the color cyan.")) {
			return {
				text: body.includes("Tell me the color again.")
					? "Claude continued."
					: "Claude ran in the workspace.",
			}
		}
		if (body.includes("Save the phrase")) {
			if (
				body.includes("Retain the color supplied by the user.") &&
				!body.includes('"tool_use_id":"toolu_open_code_write"')
			) {
				return {
					tool: "write",
					id: "toolu_open_code_write",
					input: { path: "/mnt/session/outputs/opencode.txt", content: "saved by OpenCode\n" },
				}
			}
			return { text: "I saved the phrase." }
		}
		return {
			text: body.includes("What was the color?")
				? "The color was indigo."
				: "OpenCode remembered indigo.",
		}
	})
	worker = await startAlchemyDev(openai.baseUrl, provider.baseUrl, undefined, {
		anthropicBaseUrl: provider.baseUrl,
		deepSeekBaseUrl: provider.baseUrl,
	})
	environment = await helpers().createResource("/v1/environments", {
		name: "Harness workerd tests",
	})
}, 480_000)

afterAll(async () => {
	try {
		await worker?.stop()
	} finally {
		await Promise.all([provider?.close(), openai?.close()])
	}
}, 60_000)

it(
	"runs OpenCode on the pinned version and saves workspace bytes",
	{ tags: ["acceptance", "opencode-session"], timeout: 300_000 },
	async () => {
		const { createResource, apiJson, replyAfterTurn, listAllEvents, outputsAt, fileBytes } =
			helpers()
		const agent = await createResource<{ id: string; harness: string }>("/v1/agents", {
			name: "OpenCode test agent",
			harness: "opencode",
			model: "anthropic/claude-sonnet-5-5",
			system: "Retain the color supplied by the user.",
		})
		expect(agent.harness).toBe("opencode")
		const environment = await createResource<{ id: string }>("/v1/environments", {
			name: "Harness test",
		})
		const session = await createResource<{ id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		expect(await replyAfterTurn(session.id, "The color is indigo.", 1)).toBe(
			"OpenCode remembered indigo.",
		)
		const edited = await apiJson<{ harness: string; version: number }>(`/v1/agents/${agent.id}`, {
			method: "POST",
			body: { harness: "pi" },
		})
		expect(edited.status).toBe(200)
		expect(edited.body).toMatchObject({ harness: "pi", version: 2 })
		const previous = await apiJson<{ harness: string; version: number }>(
			`/v1/agents/${agent.id}?version=1`,
		)
		expect(previous.body).toMatchObject({ harness: "opencode", version: 1 })
		const opened = await apiJson<{ agent: { harness: string; version: number } }>(
			`/v1/sessions/${session.id}`,
		)
		expect(opened.body.agent).toMatchObject({ harness: "opencode", version: 1 })
		expect(await replyAfterTurn(session.id, "What was the color?", 2)).toBe("The color was indigo.")
		const answerCalls = provider.calls.filter(({ body }) =>
			body.includes("Retain the color supplied by the user."),
		)
		expect(answerCalls.map(({ path }) => path)).toEqual(["/v1/messages", "/v1/messages"])
		expect(answerCalls[1]?.body).toContain("The color is indigo.")
		expect(await replyAfterTurn(session.id, "Save the phrase in the output directory.", 3)).toBe(
			"I saved the phrase.",
		)
		const saved = await outputsAt(session.id, 3)
		expect(saved.files).toHaveLength(1)
		expect(saved.files[0]?.origin.path).toBe("opencode.txt")
		const savedFile = saved.files[0]
		if (savedFile === undefined) {
			throw new Error("Missing workspace output.")
		}
		expect(await fileBytes(savedFile.id)).toEqual(Buffer.from("saved by OpenCode\n"))
		expect(
			(await listAllEvents(session.id)).filter(({ type }) => type === "agent.message"),
		).toHaveLength(3)
	},
)

it(
	"runs DeepSeek Harness on workerd and resumes its transcript",
	{ tags: ["acceptance", "deepseek-session"], timeout: 300_000 },
	async () => {
		const { createResource, replyAfterTurn, listAllEvents, outputsAt, fileBytes } = helpers()
		const agent = await createResource<{ id: string; harness: string }>("/v1/agents", {
			name: "DeepSeek workerd test",
			harness: "deepseek",
			model: "deepseek-flash",
		})
		expect(agent.harness).toBe("deepseek")
		const environment = await createResource<{ id: string }>("/v1/environments", {
			name: "DeepSeek test",
		})
		const session = await createResource<{ id: string }>("/v1/sessions", {
			agent: agent.id,
			environment_id: environment.id,
		})
		expect(
			await replyAfterTurn(session.id, "The animal is an otter.", 1),
			JSON.stringify(await listAllEvents(session.id)),
		).toBe("I will remember the otter.")
		expect(await replyAfterTurn(session.id, "What was the animal?", 2)).toBe(
			"The animal was an otter.",
		)
		expect(
			provider.calls.filter(({ model }) => model === "deepseek-flash").map(({ model }) => model),
		).toEqual(["deepseek-flash", "deepseek-flash"])
		expect(provider.calls.filter(({ model }) => model === "deepseek-flash")[1]?.body).toContain(
			"The animal is an otter.",
		)
		expect(
			(await listAllEvents(session.id)).filter(({ type }) => type === "agent.message"),
		).toHaveLength(2)
		expect(await replyAfterTurn(session.id, "Save the animal.", 3)).toBe("I saved the animal.")
		const outputs = await outputsAt(session.id, 3)
		expect(outputs.files.map(({ origin }) => origin.path)).toEqual(["animal.txt"])
		const file = outputs.files[0]
		if (file === undefined) {
			throw new Error("Missing DeepSeek output.")
		}
		expect(await fileBytes(file.id)).toEqual(Buffer.from("otter\n"))
	},
)

it(
	"runs Codex and Claude Code in the workspace container and verifies their model calls",
	{ tags: ["acceptance", "native-harness-sessions"], timeout: 600_000 },
	async () => {
		const { createResource, replyAfterTurn, listAllEvents } = helpers()
		for (const [harness, model, expected, followup] of [
			["codex", "openai/gpt-5.4", "Codex ran in the workspace.", "Codex continued."],
			[
				"claude-code",
				"anthropic/claude-sonnet-5-5",
				"Claude ran in the workspace.",
				"Claude continued.",
			],
		] as const) {
			const agent = await createResource<{ id: string; harness: string }>("/v1/agents", {
				name: harness,
				harness,
				model,
			})
			expect(agent.harness).toBe(harness)
			const session = await createResource<{ id: string }>("/v1/sessions", {
				agent: agent.id,
				environment_id: environment.id,
			})
			const first = await replyAfterTurn(session.id, "Remember the color cyan.", 1)
			expect(
				first,
				JSON.stringify({
					events: await listAllEvents(session.id),
					providerCalls: provider.calls.map(({ model, path }) => ({ model, path })),
				}),
			).toBe(expected)
			expect(await replyAfterTurn(session.id, "Tell me the color again.", 2)).toBe(followup)
		}
		expect(
			provider.calls.some(
				({ body: request }) =>
					request.includes("Remember the color cyan.") &&
					request.includes("Tell me the color again."),
			),
		).toBe(true)
		expect(openai.requests.map(({ authorization }) => authorization)).toEqual([
			`Bearer ${TEST_OPENAI_KEY}`,
			`Bearer ${TEST_OPENAI_KEY}`,
		])
		expect(openai.requests[1]?.userTexts).toContain("Remember the color cyan.")
	},
)
