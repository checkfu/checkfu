import type { AssistantMessage, Context, Tool } from "@earendil-works/pi-ai"
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import {
	abortPiDurableTurn,
	runPiDurableTurn,
	steerPiDurableTurn,
} from "../src/Pi/PiDurableEngine.ts"
import { createCheckfuRegistry } from "../src/Pi/PiRefusals.ts"
import { endAtLimitExtension } from "../src/Pi/PiRepeatedCalls.ts"
import { getOpenRouterCatalogIndex } from "../src/Providers/CatalogIndex.ts"
import { createProviderModels } from "../src/Providers/ProviderRegistry.ts"
import type { ProviderSpec } from "../src/Providers/Types.ts"
import { createInMemoryPiDurableBackend } from "../src/Testing/PiMemory.ts"
import { makeScriptedPiModels } from "../src/Testing/PiModels.ts"

const usage = {
	input: 12,
	output: 7,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 19,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const proxy: ProviderSpec = {
	id: "acme",
	name: "Acme",
	source: "custom",
	defaultFormat: "anthropic-messages",
	formats: ["anthropic-messages"],
	baseUrl: "https://llm.acme.example/v1",
	auth: { kind: "none" },
	allowUnlistedModels: true,
	modelDefaults: { reasoning: true },
}

const tool = (name: string): Tool => ({
	name,
	description: `Runs ${name}`,
	parameters: { type: "object", properties: {} },
})

type Turn = Context["messages"]
type Reply = (thought: string, call?: string) => AssistantMessage

const send = async (
	provider: string,
	modelId: string,
	tools: ReadonlyArray<Tool>,
	turns: (reply: Reply) => Turn,
) => {
	const models = createProviderModels({
		env: {
			ANTHROPIC_API_KEY: "sk-ant-fixture",
			OPENROUTER_API_KEY: "sk-or-fixture",
			CLOUDFLARE_AI_API_KEY: "fixture",
			CLOUDFLARE_ACCOUNT_ID: "account",
			CLOUDFLARE_GATEWAY_ID: "gateway",
		},
		customProviders: [proxy],
	})
	const model = models.getModel(provider, modelId)
	if (model === undefined) {
		throw new Error(`${provider} has no ${modelId}.`)
	}
	const messages = turns((thought, call) => ({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: thought, thinkingSignature: `signed ${thought}` },
			call === undefined
				? { type: "text", text: "Done." }
				: { type: "toolCall", id: `call_${call}`, name: call, arguments: {} },
		],
		api: model.api,
		provider,
		model: model.id,
		usage,
		stopReason: call === undefined ? "stop" : "toolUse",
		timestamp: 2,
	}))
	const sent: Array<string> = []
	await models.completeSimple(
		model,
		{ systemPrompt: "You are a careful assistant.", messages, tools: [...tools] },
		{
			fetch: async (input, init) => {
				sent.push(await new Request(input, init).text())
				return Response.json({ error: { message: "Fixture rate limit" } }, { status: 429 })
			},
			maxTokens: 2048,
			reasoning: "medium",
			maxRetries: 0,
		},
	)
	expect(sent).toHaveLength(1)
	return sent[0] ?? ""
}

const run = async (...request: Parameters<typeof send>) => {
	const body = await send(...request)
	return {
		thoughts: ["first", "second", "third"].filter((thought) => body.includes(`signed ${thought}`)),
		calls: ["read", "search", "lookup"].filter((name) => body.includes(`call_${name}`)),
	}
}

const messagesOf = (body: string) =>
	Schema.decodeSync(
		Schema.fromJsonString(
			Schema.Struct({
				messages: Schema.Array(Schema.Struct({ role: Schema.String, content: Schema.Unknown })),
			}),
		),
	)(body).messages

// The API reads a string as one text block, and the library writes that block out where it sets a breakpoint.
const prefixOf = (messages: ReturnType<typeof messagesOf>) =>
	JSON.stringify(
		messages.map(({ role, content }) => ({
			role,
			content: typeof content === "string" ? [{ type: "text", text: content }] : content,
		})),
		(key, value: unknown) => (key === "cache_control" ? undefined : value),
	)

const user = (text: string): Turn[number] => ({ role: "user", content: text, timestamp: 1 })
const result = (name: string): Turn[number] => ({
	role: "toolResult",
	toolCallId: `call_${name}`,
	toolName: name,
	content: [{ type: "text", text: "ok" }],
	isError: false,
	timestamp: 3,
})

const finished = (reply: Reply): Turn => [
	user("Read it."),
	reply("first", "read"),
	result("read"),
	reply("second"),
	user("Go on."),
]

const GATEWAY = ["cloudflare-ai-gateway", "claude-fable-5-2"] as const

describe("the thinking of finished turns", () => {
	it.each([
		["the tools are unchanged", [tool("read"), tool("lookup")]],
		["a used tool was removed", [tool("lookup")]],
	])("stays out of a request through the gateway when %s", async (_when, tools) => {
		expect(await run(...GATEWAY, tools, finished)).toEqual({ thoughts: [], calls: ["read"] })
	})

	it("stays out after a turn that loaded a tool, and the running turn keeps its own", async () => {
		const tools = [tool("search"), tool("lookup")]
		const loading = (reply: Reply): Turn => [
			user("Look it up."),
			reply("first", "search"),
			result("search"),
			reply("second", "lookup"),
			result("lookup"),
		]
		expect(await run(...GATEWAY, tools, loading)).toEqual({
			thoughts: ["first", "second"],
			calls: ["search", "lookup"],
		})
		expect(
			await run(...GATEWAY, tools, (reply) => [
				...loading(reply),
				reply("third"),
				user("And now?"),
			]),
		).toEqual({ thoughts: [], calls: ["search", "lookup"] })
	})

	it("stays out after a reply that failed in a tool loop", async () => {
		expect(
			await run(...GATEWAY, [tool("search"), tool("read")], (reply) => [
				user("Look it up."),
				reply("first", "search"),
				result("search"),
				{ ...reply("second"), stopReason: "error", errorMessage: "400" },
				user("Try again."),
			]),
		).toEqual({ thoughts: [], calls: ["search"] })
	})

	it("goes with its redacted blocks and with a message that held nothing else", async () => {
		const body = await send(...GATEWAY, [tool("read")], (reply) => [
			user("Read it."),
			{
				...reply("first", "read"),
				content: [
					{ type: "thinking", thinking: "", thinkingSignature: "sealed first", redacted: true },
					{ type: "toolCall", id: "call_read", name: "read", arguments: {} },
				],
			},
			result("read"),
			{
				...reply("second"),
				content: [{ type: "thinking", thinking: "second", thinkingSignature: "signed second" }],
			},
			user("Go on."),
		])
		expect(body).not.toContain("sealed first")
		expect(body).not.toContain("signed second")
		expect(messagesOf(body).map(({ role }) => role)).toEqual(["user", "assistant", "user", "user"])
	})

	it("leaves a cache breakpoint where the last finished turn opened, also after 12 tool rounds", async () => {
		const tools = [tool("read")]
		const rounds = (reply: Reply, asked: string): Turn => [
			user(asked),
			...Array.from({ length: 12 }, () => [reply("first", "read"), result("read")]).flat(),
			reply("second"),
		]
		const opening = messagesOf(
			await send(...GATEWAY, tools, (reply) => [...rounds(reply, "One."), user("Two.")]),
		)
		const body = await send(...GATEWAY, tools, (reply) => [
			...rounds(reply, "One."),
			...rounds(reply, "Two."),
			user("Three."),
		])
		const next = messagesOf(body)
		const breakpoints = next.flatMap((message, index) =>
			JSON.stringify(message).includes('"cache_control"') ? [index] : [],
		)
		expect(breakpoints).toEqual([opening.length - 1, next.length - 1])
		expect(next.length - opening.length).toBeGreaterThan(20)
		expect(prefixOf(next.slice(0, opening.length))).toBe(prefixOf(opening))
		expect(body.split('"cache_control"')).toHaveLength(5)
	})

	it.each([
		["openrouter", "~anthropic/claude-sonnet-latest"],
		["acme", "claude-fable-5-2"],
	])("stays out of a request to %s %s", async (provider, modelId) => {
		expect(await run(provider, modelId, [tool("read")], finished)).toEqual({
			thoughts: [],
			calls: ["read"],
		})
	})

	it.each([
		["anthropic", "claude-fable-5-2"],
		["openrouter", "anthropic/claude-fable-5.2"],
		["openrouter", "anthropic/claude-opus-4.8"],
		["acme", "another-model"],
	])("is sent to %s %s", async (provider, modelId) => {
		expect(await run(provider, modelId, [tool("lookup")], finished)).toEqual({
			thoughts: ["first", "second"],
			calls: ["read"],
		})
	})

	it.each(["opus", "sonnet"])("of Claude %s 5.6 follows the route's rule", async (family) => {
		const dropped = '"prefix_mismatch_behavior":"drop_block"'
		const direct = await send("anthropic", `claude-${family}-5-6`, [tool("lookup")], finished)
		const named = await send(
			"openrouter",
			`anthropic/claude-${family}-5.6`,
			[tool("lookup")],
			finished,
		)
		for (const body of [direct, named]) {
			expect(body).toContain(dropped)
			expect(body).toContain("signed first")
		}
		const gateway = await send(
			"cloudflare-ai-gateway",
			`claude-${family}-5-6`,
			[tool("lookup")],
			finished,
		)
		expect(gateway).not.toContain(dropped)
		expect(gateway).not.toContain("signed first")
	})

	it("is sent without the drop setting only to these named models of OpenRouter", async () => {
		const models = createProviderModels({ env: { OPENROUTER_API_KEY: "sk-or-fixture" } })
		const without = [...getOpenRouterCatalogIndex().values()].flatMap(({ id, api }) => {
			if (api !== "anthropic-messages" || !id.startsWith("anthropic/claude-")) {
				return []
			}
			const compat = models.getModel("openrouter", id)?.compat
			return compat !== undefined &&
				"supportsMidConvoEffort" in compat &&
				compat.supportsMidConvoEffort === true
				? []
				: [id]
		})
		expect(without).toEqual([
			"anthropic/claude-fable-5",
			"anthropic/claude-haiku-4.5",
			"anthropic/claude-mythos-5",
			"anthropic/claude-opus-4.1",
			"anthropic/claude-opus-4.5",
			"anthropic/claude-opus-4.6",
			"anthropic/claude-opus-4.7",
			"anthropic/claude-opus-4.8",
			"anthropic/claude-opus-5",
			"anthropic/claude-sonnet-4.5",
			"anthropic/claude-sonnet-4.6",
			"anthropic/claude-sonnet-5",
		])
	})
})

const turn = (number: number, text: string) => ({
	operationId: `turn:${number}`,
	unpublishedOperationIds: [],
	turn: number,
	provider: "openai",
	modelId: "gpt-4o-mini",
	system: null,
	text,
})

const deferred = () => {
	let resolve = () => {}
	const promise = new Promise<void>((done) => {
		resolve = done
	})
	return { promise, resolve: () => resolve() }
}

type Ending = {
	readonly steered?: true
	readonly then?: "stops at a limit" | "fails" | "is interrupted"
}

/** Runs a turn on the engine that calls a tool and ends as said, and sends the next request on the gateway. */
const afterToolCall = async ({ steered, then }: Ending) => {
	const calling = deferred()
	const release = deferred()
	let limitReached = false
	const registry = createCheckfuRegistry()
	registry.install(endAtLimitExtension(() => limitReached))
	registry.install(
		defineExtension({
			name: "test.read",
			tools: [
				defineTool({
					...tool("read"),
					replay: "safe",
					execute: async (_input, _api, { abortSignal }) => {
						abortSignal?.addEventListener("abort", release.resolve)
						calling.resolve()
						await release.promise
						abortSignal?.throwIfAborted()
						return { output: [{ type: "text", text: "ok" }] }
					},
				}),
			],
		}),
	)
	const contexts: Array<Turn> = []
	const models = makeScriptedPiModels(async (model, { messages }) => {
		contexts.push([...messages])
		const reply = (
			thought: string,
			content: AssistantMessage["content"][number],
		): AssistantMessage => ({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: thought, thinkingSignature: `signed ${thought}` },
				content,
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage,
			stopReason: content.type === "toolCall" ? "toolUse" : "stop",
			timestamp: 2,
		})
		if (contexts.length === 1) {
			return reply("first", { type: "toolCall", id: "call_read", name: "read", arguments: {} })
		}
		if (contexts.length === 2 && then === "fails") {
			throw new Error("400 invalid request")
		}
		return reply("second", { type: "text", text: "Done." })
	})
	const backend = await createInMemoryPiDurableBackend(models, 1, registry)
	try {
		const running = Effect.runPromise(
			runPiDurableTurn({ ...backend, toolLimitReached: () => limitReached }, turn(1, "Read it.")),
		)
		await calling.promise
		// The engine tells a turn's messages apart by their time in milliseconds.
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 5)
		})
		if (steered === true) {
			await Effect.runPromise(steerPiDurableTurn(backend, "turn:1", "turn:1:steer:a", "And more."))
		}
		limitReached = then === "stops at a limit"
		if (then === "is interrupted") {
			await Effect.runPromise(abortPiDurableTurn(backend, "turn:1"))
		} else {
			release.resolve()
		}
		expect(await running).toMatchObject({ ok: then === undefined || then === "stops at a limit" })
		limitReached = false
		if (then !== undefined) {
			await Effect.runPromise(runPiDurableTurn(backend, turn(2, "Go on.")))
		}
	} finally {
		await backend.close()
	}
	const tools = [tool(then === "stops at a limit" ? "lookup" : "read")]
	return send(...GATEWAY, tools, (reply) =>
		(contexts.at(-1) ?? []).flatMap((message) => {
			const { api, provider, model } = reply("")
			if (message.role === "system") {
				return []
			}
			return [message.role === "assistant" ? { ...message, api, provider, model } : message]
		}),
	)
}

describe("the thinking of a turn that called a tool", () => {
	it("is sent whole when a message was steered into the turn", async () => {
		const body = await afterToolCall({ steered: true })
		expect(body).toContain("And more.")
		expect(body).toContain("signed first")
	})

	it.each([{}, { steered: true }] as const)(
		"stays out of the next turn when the turn stopped at a limit and the tools changed (%o)",
		async (ending) => {
			const body = await afterToolCall({ ...ending, then: "stops at a limit" })
			expect(body).toContain("Go on.")
			expect(body).toContain("call_read")
			expect(body).not.toContain("signed first")
		},
	)

	it.each(["fails", "is interrupted"] as const)(
		"stays out of the next turn with the whole turn when it %s",
		async (then) => {
			const body = await afterToolCall({ then })
			expect(body).toContain("Go on.")
			expect(body).not.toContain("call_read")
			expect(body).not.toContain("signed first")
		},
	)
})

/** Runs a turn whose tool call outlives the session object, and sends the request that follows the call's result. */
const afterReopening = async (before: string, after: string) => {
	const calling = deferred()
	const contexts: Array<Turn> = []
	const models = makeScriptedPiModels((model, { messages }) => {
		contexts.push([...messages])
		return Promise.resolve({
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "first", thinkingSignature: "signed first" },
				contexts.length === 1
					? { type: "toolCall", id: "call_read", name: "read", arguments: {} }
					: { type: "text", text: "Done." },
			],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage,
			stopReason: contexts.length === 1 ? "toolUse" : "stop",
			timestamp: 2,
		})
	})
	const registryWith = (notes: string, answers: boolean) => {
		const registry = createCheckfuRegistry()
		registry.install(
			defineExtension({
				name: "test.read",
				sections: [section("notes", () => notes)],
				tools: [
					defineTool({
						...tool("read"),
						replay: "safe",
						execute: () => {
							calling.resolve()
							return answers
								? Promise.resolve({ output: [{ type: "text", text: "ok" }] })
								: new Promise(() => {})
						},
					}),
				],
			}),
		)
		return registry
	}
	const first = await createInMemoryPiDurableBackend(models, 1, registryWith(before, false))
	void Effect.runPromise(runPiDurableTurn(first, turn(1, "Read it."))).catch(() => {})
	await calling.promise
	first.retire()
	const second = await createInMemoryPiDurableBackend(
		models,
		1,
		registryWith(after, true),
		undefined,
		{
			storage: first.storage,
		},
	)
	try {
		expect(await Effect.runPromise(runPiDurableTurn(second, turn(1, "Read it.")))).toMatchObject({
			ok: true,
		})
	} finally {
		await second.close()
	}
	expect(contexts).toHaveLength(2)
	return send(...GATEWAY, [tool("read")], (reply) =>
		(contexts[1] ?? []).map((message) => {
			const { api, provider, model } = reply("")
			return message.role === "assistant" ? { ...message, api, provider, model } : message
		}),
	)
}

describe("the thinking of a turn that goes on in a reopened session", () => {
	it("is sent whole when the prompt is the same", async () => {
		const body = await afterReopening("Look things up.", "Look things up.")
		expect(body).toContain("call_read")
		expect(body).toContain("signed first")
	})

	it("stays out when the prompt changed in between", async () => {
		const body = await afterReopening("Look things up.", "Look things up with api().")
		expect(body).toContain("Look things up with api().")
		expect(body).toContain("call_read")
		expect(body).not.toContain("signed first")
	})
})

describe("the thinking of a running turn whose tools changed", () => {
	const loading = (reply: Reply): Turn => [
		user("Look it up."),
		reply("first", "search"),
		result("search"),
		{ role: "system", content: "", toolsAdded: [tool("lookup")], timestamp: 3 },
		reply("second", "lookup"),
		result("lookup"),
	]

	it("is sent from the change on", async () => {
		expect(await run(...GATEWAY, [tool("search")], loading)).toEqual({
			thoughts: ["second"],
			calls: ["search", "lookup"],
		})
	})

	it("is sent whole on a route that drops what no longer applies", async () => {
		expect(await run("anthropic", "claude-fable-5-2", [tool("search")], loading)).toEqual({
			thoughts: ["first", "second"],
			calls: ["search", "lookup"],
		})
	})
})
