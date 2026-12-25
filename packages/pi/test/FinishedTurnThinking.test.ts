import type { AssistantMessage, Context, Tool } from "@earendil-works/pi-ai"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { createProviderModels } from "../src/Providers/ProviderRegistry.ts"
import type { ProviderSpec } from "../src/Providers/Types.ts"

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

	it("is sent whole for a turn that a message was steered into", async () => {
		const tools = [tool("read"), tool("lookup")]
		const steered = (reply: Reply): Turn => [
			user("Read it."),
			reply("first", "read"),
			result("read"),
			user("Look it up as well."),
			reply("second", "lookup"),
			result("lookup"),
		]
		expect(await run(...GATEWAY, tools, steered)).toEqual({
			thoughts: ["first", "second"],
			calls: ["read", "lookup"],
		})
		expect(
			await run(...GATEWAY, tools, (reply) => [...steered(reply), reply("third"), user("Thanks.")]),
		).toEqual({ thoughts: [], calls: ["read", "lookup"] })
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
})
