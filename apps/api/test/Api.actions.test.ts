import { getCurrentTools } from "@earendil-works/pi-ai"
import type {
	Api,
	AssistantMessage,
	Model,
	ToolCall,
	TranscriptContext,
} from "@earendil-works/pi-ai"
import { describe, expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Schema from "effect/Schema"
import fc from "fast-check"
import * as Schedule from "effect/Schedule"
import type * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import { AgentId } from "@checkfu/domain/Agent"
import { connectors } from "@checkfu/integrations/connectors"
import { encodeAgentTools, encodeMcpServers } from "@checkfu/domain/Mcp"
import { Harness, SessionId, toolUseIdFromEvent } from "@checkfu/domain/Session"
import { Checkfu, emptySessionFold, foldSessionEvents } from "@checkfu/sdk"
import { ListWebhookDeliveriesResponse, SessionEvent, SessionResource } from "@checkfu/sdk/Api"
import {
	DEFAULT_WORKSPACE_ID,
	MAX_IDENTIFIER_LENGTH,
	ProviderCredentialId,
} from "@checkfu/sdk/Schemas"
import { HarnessCallFailed } from "../src/HarnessCall.ts"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionBrowserSource } from "../src/Http/SessionBrowserSource.ts"
import { TurnExecutor } from "../src/Harness/TurnExecutor.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	UNANSWERED_CONFIRMATION,
	UNANSWERED_RESULT,
	conversationName,
} from "@checkfu/pi/session-protocol"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	makePiDurableTestLayer,
	readSseUntil,
	sendRequest,
} from "./helpers/ApiHarness.ts"
import { forgottenReceipts } from "./helpers/ForgottenReceipts.ts"
import type { TestMcpTool } from "./helpers/ApiHarness.ts"

const DOCS = { type: "url", name: "docs", url: "https://docs.mcp.example/mcp" }
const CATALOG = {
	type: "url",
	name: "catalog",
	url: Object.values(connectors)
		.map(({ mcp }) => mcp.url)
		.find((url) => URL.canParse(url) && new URL(url).href === url)!,
}

const usage = (input: number, output: number) => ({
	input,
	output,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + output,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
})

const answer = (
	model: Model<Api>,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage => ({
	role: "assistant",
	content,
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: usage(3, 2),
	stopReason,
	timestamp: 0,
})

const call = (id: string, name: string, args: ToolCall["arguments"]): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
})

const lastUserText = (context: TranscriptContext): string => {
	const user = context.messages.findLast((message) => message.role === "user")
	if (user === undefined) {
		return ""
	}
	return typeof user.content === "string"
		? user.content
		: user.content.map((part) => (part.type === "text" ? part.text : "")).join("")
}

const resultsSinceUser = (context: TranscriptContext): ReadonlyArray<string> => {
	const start = context.messages.findLastIndex((message) => message.role === "user")
	return context.messages
		.slice(start + 1)
		.flatMap((message) =>
			message.role === "toolResult"
				? [
						`${message.isError ? "error" : "ok"}:${message.content
							.map((part) => (part.type === "text" ? part.text : ""))
							.join("")}`,
					]
				: [],
		)
}

const BIG = "x".repeat(20_000)
const CAPPED_BLOCK = "x".repeat(16_382)

const LONG_TOOL = `publish_${"very_".repeat(60)}long`

let held: Promise<void> = Promise.resolve()

const script = async (model: Model<Api>, context: TranscriptContext) => {
	const results = resultsSinceUser(context)
	const text = lastUserText(context)
	if (results.length > 0) {
		if (text === "hold") {
			await held
		}
		return answer(model, [{ type: "text", text: `saw ${results.join(" | ")}` }], "stop")
	}
	if (text.startsWith("plan:")) {
		const targets = JSON.parse(text.slice("plan:".length)) as ReadonlyArray<string>
		return answer(
			model,
			targets.map((target, index) => call(`p${index}`, "mcp__docs__deploy", { target })),
			"toolUse",
		)
	}
	switch (text) {
		case "deploy":
			return answer(model, [call("c1", "mcp__docs__deploy", { target: "prod" })], "toolUse")
		case "hold":
			return answer(model, [call("c1", "mcp__docs__deploy", { target: "held" })], "toolUse")
		case "two":
			return answer(
				model,
				[
					call("c1", "mcp__docs__deploy", { target: "a" }),
					call("c2", "mcp__docs__deploy", { target: "b" }),
				],
				"toolUse",
			)
		case "mixed":
			return answer(
				model,
				[
					call("c1", "lookup_order", { order: 42 }),
					call("c2", "mcp__docs__deploy", { target: "a" }),
				],
				"toolUse",
			)
		case "output blocks":
			return answer(
				model,
				[
					{ type: "text", text: CAPPED_BLOCK },
					{ type: "thinking", thinking: "internal" },
					{ type: "text", text: "🙂tail" },
				],
				"stop",
			)
		case "output cap":
			await held
			return answer(model, [{ type: "text", text: "Partial answer" }], "length")
		case "same":
			return answer(model, [call("same-id", "mcp__docs__deploy", { target: "x" })], "toolUse")
		case "search":
			return answer(model, [call("c1", "mcp__docs__search", { query: "q" })], "toolUse")
		case "catalog search":
		case "catalog wipe":
			return answer(model, [call("c1", `mcp__catalog__${text.slice(8)}`, {})], "toolUse")
		case "write":
			return answer(model, [call("c1", "write", { path: "notes.md", content: "hi" })], "toolUse")
		case "offered":
			return answer(
				model,
				[
					{
						type: "text",
						text: getCurrentTools(context.messages)
							.map(({ name }) => name)
							.filter((name) => name === "write" || name === "bash")
							.join(","),
					},
				],
				"stop",
			)
		case "long": {
			const tool = getCurrentTools(context.messages).find(({ description }) =>
				description.startsWith(LONG_TOOL),
			)
			if (tool === undefined) {
				throw new Error("The model was not offered the long MCP tool.")
			}
			return answer(model, [call("c1", tool.name, {})], "toolUse")
		}
		case "custom":
			return answer(model, [call("c1", "lookup_order", { order: "42" })], "toolUse")
		case "big":
			return answer(model, [call("c1", "lookup_order", { order: 1, note: BIG })], "toolUse")
		case "invalid":
			return answer(model, [call("c1", "lookup_order", { note: "no order" })], "toolUse")
		default:
			return answer(model, [{ type: "text", text: `echo ${text}` }], "stop")
	}
}

const ran: Array<string> = []
const MCP_TOOLS: ReadonlyArray<TestMcpTool> = [
	{
		server: "docs",
		name: "deploy",
		parameters: {
			type: "object",
			properties: { target: { type: "string" } },
			required: ["target"],
		},
		run: (args) => {
			const target = (args as { readonly target: string }).target
			ran.push(target)
			return `deployed ${target}`
		},
	},
	{ server: "docs", name: "search", readOnly: true, run: () => "found" },
	{ server: CATALOG.url, name: "search", readOnly: true, run: () => "found" },
	{ server: CATALOG.url, name: "wipe", run: () => "wiped" },
	{
		server: "docs",
		name: LONG_TOOL,
		run: () => {
			ran.push("long")
			return "published"
		},
	},
]

const BUILTIN_TOOLS = {
	name: "workspace",
	tools: ["write", "bash"].map((name) => ({
		name,
		description: `The built-in ${name} tool.`,
		parameters: { type: "object", properties: {} },
		replay: "safe" as const,
		execute: () => {
			ran.push(name)
			return Promise.resolve({ output: [{ type: "text" as const, text: `${name} ran` }] })
		},
	})),
}

const LOOKUP = {
	type: "custom",
	name: "lookup_order",
	description: "Looks an order up in the caller's system",
	input_schema: {
		type: "object",
		properties: { order: { type: "integer" }, note: { type: "string" } },
		required: ["order"],
	},
}

interface Ev {
	readonly id: string
	readonly seq: number
	readonly type: string
	readonly rejected?: string
	readonly tool_use_id: string
	readonly name?: string
	readonly input?: unknown
	readonly truncated?: boolean
	readonly is_error?: boolean
	readonly evaluated_permission?: string
	readonly expires_at?: string
	readonly created_at: string
	readonly result?: string
	readonly deny_message?: string
	readonly turn?: number
	readonly cancelled_event_ids?: ReadonlyArray<string>
	readonly model_usage?: { readonly input_tokens: number; readonly output_tokens: number }
	readonly stop_reason: { readonly type: string; readonly event_ids: ReadonlyArray<string> }
	readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>
}

const find = (all: ReadonlyArray<Ev>, type: string): Ev => {
	const found = all.find((e) => e.type === type)
	if (found === undefined) {
		throw new Error(`no ${type} event`)
	}
	return found
}

type Call = (
	method: string,
	path: string,
	payload?: unknown,
	headers?: Record<string, string>,
) => Effect.Effect<{ readonly status: number; readonly body: any }>

type Hosted = Layer.Success<ReturnType<typeof makePiDurableTestLayer>["layer"]>

const world = async <A>(
	body: (
		call: Call,
		harness: ReturnType<typeof makePiDurableTestLayer>,
		apiFetch: Effect.Success<typeof makeApiHandler>["fetch"],
	) => Effect.Effect<A, never, Hosted | Scope.Scope>,
	build: (
		make: typeof makeApiHandler,
	) => Effect.Effect<Effect.Success<typeof makeApiHandler>, never, Hosted | Scope.Scope> = (make) =>
		make,
	options?: Pick<
		NonNullable<Parameters<typeof makePiDurableTestLayer>[1]>,
		"interruptTimeout" | "builtinTools" | "wrapSessionClient" | "steer"
	>,
	generate: typeof script = script,
): Promise<A> => {
	ran.length = 0
	const harness = makePiDurableTestLayer(generate, { mcpTools: MCP_TOOLS, ...options })
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* build(makeApiHandler)
				return yield* body(
					(method, path, payload, headers = {}) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								headers: { ...AUTH_HEADERS, ...headers },
								...(payload === undefined ? {} : { body: payload }),
							})
							const text = yield* Effect.promise(() => res.text())
							return { status: res.status, body: text.length === 0 ? null : JSON.parse(text) }
						}),
					harness,
					apiFetch,
				)
			}).pipe(Effect.scoped, Effect.provide(harness.layer)),
		)
	} finally {
		await harness.closeAll()
	}
}

const session = (call: Call, tools: ReadonlyArray<unknown> = [LOOKUP], mcp_servers = [DOCS]) =>
	Effect.gen(function* () {
		const agent = yield* call("POST", "/v1/agents", {
			name: "Operator",
			model: "gpt-4o-mini",
			mcp_servers,
			tools,
		})
		expect(agent.status).toBe(201)
		const env = yield* call("POST", "/v1/environments", { name: "Env" })
		const created = yield* call("POST", "/v1/sessions", {
			agent: agent.body.id,
			environment_id: env.body.id,
		})
		expect(created.status).toBe(201)
		return created.body.id as string
	})

const send = (call: Call, id: string, events: ReadonlyArray<unknown>) =>
	call("POST", `/v1/sessions/${id}/events`, { events })

const message = (text: string) => ({ type: "user.message", content: [{ type: "text", text }] })

const events = (call: Call, id: string) =>
	Effect.map(
		call("GET", `/v1/sessions/${id}/events?limit=100`),
		(res) => (res.body as { readonly data: ReadonlyArray<Ev> }).data,
	)

const until = (call: Call, id: string, done: (all: ReadonlyArray<Ev>) => boolean, what: string) =>
	Effect.gen(function* () {
		const all = yield* events(call, id).pipe(
			Effect.repeat({ schedule: Schedule.spaced("10 millis"), times: 500, until: done }),
		)
		if (!done(all)) {
			return yield* Effect.die(new Error(`${what}: ${JSON.stringify(all.map((e) => e.type))}`))
		}
		return all
	})

const idles = (all: ReadonlyArray<Ev>) => all.filter((e) => e.type === "session.status_idle")
const waiting = (count: number) => (all: ReadonlyArray<Ev>) =>
	idles(all).filter((e) => e.stop_reason.type === "requires_action").length >= count
const ended = (all: ReadonlyArray<Ev>) =>
	idles(all).some((e) => e.stop_reason.type !== "requires_action")
const lastMessage = (all: ReadonlyArray<Ev>): string | undefined =>
	all.findLast((e) => e.type === "agent.message")?.content[0]?.text

const tomorrow = Effect.map(DateTime.now, (now) =>
	DateTime.formatIso(DateTime.add(now, { days: 1 })),
)

const confirm = (tool_use_id: string, result: "allow" | "deny", deny_message?: string | null) => ({
	type: "user.tool_confirmation",
	tool_use_id,
	result,
	...(deny_message === undefined ? {} : { deny_message }),
})

const ANSWER_RUNS = Number(
	process.env["PI_PROPERTY_RUNS"] ?? (process.env["CI"] === undefined ? 20 : 5),
)

it("records an unreachable MCP server as a retrying session.error before each turn that tried it settles", async () => {
	await world((call) =>
		Effect.gen(function* () {
			const agent = yield* call("POST", "/v1/agents", {
				name: "Operator",
				model: "gpt-4o-mini",
				mcp_servers: [
					DOCS,
					{ type: "url", name: "offline", url: "https://offline.mcp.example/mcp" },
				],
			})
			expect(agent.status).toBe(201)
			const env = yield* call("POST", "/v1/environments", { name: "Env" })
			const created = yield* call("POST", "/v1/sessions", {
				agent: agent.body.id,
				environment_id: env.body.id,
			})
			expect(created.status).toBe(201)
			const id = created.body.id as string
			const errors = (all: ReadonlyArray<Ev>) => all.filter((e) => e.type === "session.error")
			expect((yield* send(call, id, [message("first")])).status).toBe(200)
			const first = yield* until(call, id, ended, "first turn did not end")
			expect(errors(first)).toEqual([
				expect.objectContaining({
					error: {
						type: "mcp_connection_failed_error",
						message: expect.any(String),
						retry_status: { type: "retrying" },
						mcp_server_name: "offline",
					},
				}),
			])
			const reported = first.findIndex((e) => e.type === "session.error")
			expect(reported).toBeLessThan(first.findIndex((e) => e.type === "agent.message"))
			expect(lastMessage(first)).toBe("echo first")
			const warning = {
				type: "mcp_connection_failed_error",
				message: expect.any(String),
				mcp_server_name: "offline",
			}
			const [run] = (yield* call("GET", `/v1/sessions/${id}/runs`)).body.data
			expect(run).toMatchObject({ status: "completed", error: null, warning })
			const { body: answer } = yield* call("POST", `/v1/agents/${agent.body.id}/message`, {
				input: "hello",
			})
			expect(answer).toMatchObject({ status: "completed", error: null, warning })

			expect((yield* send(call, id, [message("second")])).status).toBe(200)
			const second = yield* until(
				call,
				id,
				(all) => idles(all).filter((e) => e.stop_reason.type === "end_turn").length >= 2,
				"second turn did not end",
			)
			const retried = errors(second)
			expect(retried).toHaveLength(2)
			expect(retried[1]).toMatchObject({ error: { mcp_server_name: "offline" } })
			expect(second.indexOf(retried[1]!)).toBeLessThan(
				second.findLastIndex((e) => e.type === "agent.message"),
			)
			expect(lastMessage(second)).toBe("echo second")
		}),
	)
})

it.each(["tools", "agent_version"] as const)(
	"applies a session's changed tools from its next turn when %s changes them",
	async (change) => {
		await world((call) =>
			Effect.gen(function* () {
				const toolset = (type: "always_allow" | "always_ask") => ({
					type: "mcp_toolset",
					mcp_server_name: "docs",
					default_config: { permission_policy: { type } },
				})
				const id = yield* session(call, [toolset("always_allow")])
				const opened = yield* call("GET", `/v1/sessions/${id}`)
				const agentId = opened.body.agent.id as string
				let version = 1
				const replace = (own: {
					readonly tools: ReadonlyArray<unknown>
					readonly mcp_servers: ReadonlyArray<unknown>
				}) =>
					Effect.gen(function* () {
						if (change === "agent_version") {
							const published = yield* call("POST", `/v1/agents/${agentId}`, own)
							expect(published.status).toBe(200)
							version += 1
						}
						const updated = yield* call(
							"POST",
							`/v1/sessions/${id}`,
							change === "tools" ? own : { agent_version: version },
						)
						expect(updated.status).toBe(200)
					})
				const turnEnds = (count: number) =>
					until(call, id, (all) => idles(all).length >= count, `turn ${count} did not end`)

				yield* send(call, id, [message("deploy")])
				yield* turnEnds(1)
				expect(ran).toEqual(["prod"])

				yield* replace({ tools: [], mcp_servers: [] })
				yield* send(call, id, [message("deploy")])
				yield* turnEnds(2)
				expect(ran).toEqual(["prod"])

				yield* replace({ tools: [toolset("always_ask")], mcp_servers: [DOCS] })
				yield* send(call, id, [message("deploy")])
				const all = yield* turnEnds(3)
				expect(idles(all).at(-1)?.stop_reason.type).toBe("requires_action")
				expect(ran).toEqual(["prod"])
			}),
		)
	},
	30_000,
)

it("keeps the tools of a turn that waits for an answer when the session's tools change meanwhile", async () => {
	await world((call) =>
		Effect.gen(function* () {
			const id = yield* session(call)
			yield* send(call, id, [message("custom")])
			const paused = yield* until(call, id, waiting(1), "no pause")
			expect((yield* call("POST", `/v1/sessions/${id}`, { tools: [] })).status).toBe(200)
			const result = {
				type: "user.custom_tool_result",
				custom_tool_use_id: find(paused, "agent.custom_tool_use").id,
				content: [{ type: "text", text: "shipped" }],
			}
			expect((yield* send(call, id, [result])).status).toBe(200)
			expect(lastMessage(yield* until(call, id, ended, "turn did not end"))).toBe("saw ok:shipped")

			yield* send(call, id, [message("custom")])
			const next = yield* until(call, id, (all) => idles(all).length >= 3, "next turn did not end")
			expect(idles(next).at(-1)?.stop_reason.type).toBe("end_turn")
			expect(next.filter((e) => e.type === "agent.custom_tool_use")).toHaveLength(1)
		}),
	)
}, 30_000)

it.each([
	{ failures: 1, outcome: "starts late with the session's model and tools once the read succeeds" },
	{ failures: Infinity, outcome: "does not start and says so when no read succeeds" },
])(
	"a turn whose session cannot be read $outcome",
	async ({ failures }) => {
		let failing = 0
		await world(
			(call, harness) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					const updated = yield* call("POST", `/v1/sessions/${id}`, {
						tools: [{ ...LOOKUP, name: "lookup_invoice" }],
						mcp_servers: [],
					})
					expect(updated.status).toBe(200)
					const { agent, environment_id } = (yield* call("GET", `/v1/sessions/${id}`)).body
					const provider = yield* Harness
					failing = failures
					const exit = yield* Effect.exit(
						provider.runTurn({
							segment: 1,
							session_id: SessionId.make(id),
							agent_id: agent.id,
							agent_version: 1,
							environment_id,
							resources: [],
							turn: 1,
							input: ["hello"],
							last_reply_turn: 0,
						}),
					)
					if (failures === Infinity) {
						expect(harness.requests).toEqual([])
						expect(exit).toEqual(Exit.fail({ _tag: "HarnessUnavailable" }))
						return
					}
					expect(failing).toBe(0)
					const [request] = harness.requests
					expect(request?.modelId).toBe("gpt-4o-mini")
					expect(JSON.parse(request?.tools ?? "[]")).toMatchObject([{ name: "lookup_invoice" }])
					expect(request?.mcp?.servers ?? []).toEqual([])
				}),
			undefined,
			{
				wrapSessionClient: (client) => ({
					forSession: (id) => {
						const stub = client.forSession(id)
						return {
							...stub,
							getSnapshot: () =>
								Effect.suspend(() => {
									if (failing === 0) {
										return stub.getSnapshot()
									}
									failing -= 1
									return Effect.die(new Error("session object is restarting"))
								}),
						}
					},
				}),
			},
		)
	},
	30_000,
)

it("runs a turn only for a session that exists", async () => {
	await world((call, harness) =>
		Effect.gen(function* () {
			const id = yield* session(call)
			const { agent, environment_id } = (yield* call("GET", `/v1/sessions/${id}`)).body
			expect((yield* call("DELETE", `/v1/sessions/${id}`)).status).toBeLessThan(300)
			const provider = yield* Harness
			const exit = yield* Effect.exit(
				provider.runTurn({
					segment: 1,
					session_id: SessionId.make(id),
					agent_id: agent.id,
					agent_version: 1,
					environment_id,
					resources: [],
					turn: 1,
					input: ["hello"],
					last_reply_turn: 0,
				}),
			)
			expect(harness.requests).toEqual([])
			expect(exit).toEqual(Exit.fail({ _tag: "TurnInterrupted" }))
		}),
	)
}, 30_000)

it("preserves user message blocks on send, history, and retries", async () => {
	await world((call, _harness, apiFetch) =>
		Effect.gen(function* () {
			const id = yield* session(call)
			const path = `/v1/sessions/${id}/events`
			const stream = yield* sendRequest(apiFetch, {
				method: "GET",
				path: `${path}/stream`,
				headers: AUTH_HEADERS,
			})
			const content = [
				{ type: "text", text: "first" },
				{ type: "text", text: "second" },
			]
			const original = { type: "user.message", id: "two-blocks", content }
			const submitted = yield* send(call, id, [original])
			expect(submitted.status).toBe(200)
			expect(submitted.body.data[0].content).toEqual(content)
			const frames = yield* Effect.promise(() =>
				readSseUntil(stream, (event) => event.type === "user.message"),
			)
			expect(frames.at(-1)?.data).toMatchObject({ id: submitted.body.data[0].id, content })
			const all = yield* until(call, id, ended, "turn did not end")
			expect(find(all, "user.message").content).toEqual(content)
			expect(lastMessage(all)).toBe("echo first\nsecond")
			const retried = yield* send(call, id, [original])
			expect(retried.status).toBe(200)
			expect(retried.body.data).toEqual(submitted.body.data)
			const joined = yield* send(call, id, [{ ...message("first\nsecond"), id: original.id }])
			expect(joined.status).toBe(409)

			const singleBlock = yield* send(call, id, [{ ...message("third\nfourth"), id: "joined" }])
			expect(singleBlock.status).toBe(200)
			const split = yield* send(call, id, [
				{
					type: "user.message",
					id: "joined",
					content: [
						{ type: "text", text: "third" },
						{ type: "text", text: "fourth" },
					],
				},
			])
			expect(split.status).toBe(409)
		}),
	)
}, 30_000)

it.each(["deploy", "mixed"])(
	"sends a live stream every event of a turn that waits after %s, in order and without a gap",
	async (prompt) => {
		await world((call, _harness, apiFetch) =>
			Effect.gen(function* () {
				const id = yield* session(call, [
					LOOKUP,
					{
						type: "mcp_toolset",
						mcp_server_name: "docs",
						default_config: { permission_policy: { type: "always_ask" } },
					},
				])
				const stream = yield* sendRequest(apiFetch, {
					method: "GET",
					path: `/v1/sessions/${id}/events/stream`,
					headers: AUTH_HEADERS,
				})
				yield* send(call, id, [message(prompt)])
				const frames = yield* Effect.promise(() =>
					readSseUntil(stream, (event) => event.type === "session.status_idle"),
				)
				const stored = yield* events(call, id)
				expect(idles(stored).at(-1)?.stop_reason.type).toBe("requires_action")
				expect(stored.map(({ type }) => type)).toContain("agent.mcp_tool_use")
				expect(frames.map(({ data }) => [data.seq, data.type])).toEqual(
					stored.map(({ seq, type }) => [seq, type]),
				)
			}),
		)
	},
	30_000,
)

it("publishes each assistant text block through the reply size limit", async () => {
	await world((call, _harness, apiFetch) =>
		Effect.gen(function* () {
			const id = yield* session(call)
			const stream = yield* sendRequest(apiFetch, {
				method: "GET",
				path: `/v1/sessions/${id}/events/stream`,
				headers: AUTH_HEADERS,
			})
			yield* send(call, id, [message("output blocks")])
			const frames = yield* Effect.promise(() =>
				readSseUntil(stream, (event) => event.type === "session.status_idle"),
			)
			const reply = find(yield* events(call, id), "agent.message")
			expect(reply.content.map(({ text }) => [text.length, text.slice(-2)])).toEqual([
				[CAPPED_BLOCK.length, "xx"],
				[2, "🙂"],
			])
			expect(reply.truncated).toBe(true)
			expect(frames.find(({ event }) => event === "agent.message")?.data).toEqual(reply)
		}),
	)
}, 30_000)

it("marks provider output truncation and starts the queued turn", async () => {
	const gate = Promise.withResolvers<void>()
	held = gate.promise
	try {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("output cap")])
				const queued = yield* send(call, id, [message("next prompt")])
				expect(queued.body.data[0]).toMatchObject({ queued: true, turn: 2 })
				gate.resolve()
				const all = yield* until(call, id, (e) => idles(e).length >= 2, "queued turn did not end")
				expect(idles(all).map(({ stop_reason }) => stop_reason.type)).toEqual([
					"end_turn",
					"end_turn",
				])
				expect(find(all, "agent.message")).toMatchObject({
					content: [{ type: "text", text: "Partial answer" }],
					truncated: true,
				})
				expect(lastMessage(all)).toBe("echo next prompt")
			}),
		)
	} finally {
		gate.resolve()
		held = Promise.resolve()
	}
}, 30_000)

it("keeps the SDK event fold aligned with session resources after generated input sequences", async () => {
	const steps = fc.constantFrom("send", "ask", "allow", "deny", "interrupt", "archive")
	const decodeEvents = Schema.decodeUnknownEffect(Schema.toCodecJson(Schema.Array(SessionEvent)))
	const decodeSession = Schema.decodeUnknownEffect(Schema.toCodecJson(SessionResource))
	await fc.assert(
		fc.asyncProperty(fc.array(steps, { minLength: 1, maxLength: 6 }), async (sequence) => {
			await world((call) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					let turn = 0
					let pending: string | undefined
					const sessionPath = `/v1/sessions/${id}`
					const check = (status: "idle" | "running" | "terminated") =>
						Effect.gen(function* () {
							const resource = yield* call("GET", sessionPath).pipe(
								Effect.flatMap((response) => decodeSession(response.body)),
								Effect.orDie,
								Effect.repeat({
									schedule: Schedule.spaced("10 millis"),
									times: 500,
									until: (current) => current.status === status && current.turn === turn,
								}),
							)
							expect([resource.status, resource.turn]).toEqual([status, turn])
							const all = yield* decodeEvents(yield* events(call, id)).pipe(Effect.orDie)
							expect(all.length).toBeLessThan(100)
							const fold = foldSessionEvents(emptySessionFold(), all)
							expect(fold.ended).toBe(resource.status === "terminated")
							expect(fold.turn.status === "running").toBe(resource.status === "running")
							expect(fold.turn.turn).toBe(resource.turn)
							if (status === "idle") {
								expect(fold.turn.status).toBe(pending === undefined ? "settled" : "paused")
							}
						})
					const idleForTurn = (pause: boolean) => (all: ReadonlyArray<Ev>) =>
						idles(all).some(
							(event) =>
								event.turn === turn && (event.stop_reason.type === "requires_action") === pause,
						)

					for (const step of sequence) {
						if (step === "archive") {
							expect((yield* call("POST", `${sessionPath}/archive`)).status).toBe(200)
							yield* until(
								call,
								id,
								(all) => all.some((event) => event.type === "session.archived"),
								"no archive event",
							)
							yield* check("terminated")
							break
						}
						if ((step === "send" || step === "ask") && pending === undefined) {
							expect(
								(yield* send(call, id, [message(step === "ask" ? "hold" : "hello")])).status,
							).toBe(200)
							turn += 1
							const all = yield* until(
								call,
								id,
								idleForTurn(step === "ask"),
								"no idle event for input",
							)
							if (step === "ask") {
								pending = all.findLast((event) => event.type === "agent.mcp_tool_use")?.tool_use_id
								expect(pending).toBeDefined()
							}
						} else if ((step === "allow" || step === "deny") && pending !== undefined) {
							const confirmation = confirm(pending, step)
							const gate = Promise.withResolvers<void>()
							held = gate.promise
							yield* Effect.gen(function* () {
								expect((yield* send(call, id, [confirmation])).status).toBe(200)
								yield* check("running")
							}).pipe(
								Effect.ensuring(
									Effect.sync(() => {
										held = Promise.resolve()
										gate.resolve()
									}),
								),
							)
							yield* until(call, id, idleForTurn(false), "no idle event after confirmation")
							pending = undefined
						} else if (step === "interrupt" && pending !== undefined) {
							expect((yield* send(call, id, [{ type: "user.interrupt" }])).status).toBe(200)
							yield* until(call, id, idleForTurn(false), "no idle event after interruption")
							pending = undefined
						}
						yield* check("idle")
					}
				}),
			)
		}),
		{
			numRuns: ANSWER_RUNS,
			examples: [
				[["ask", "allow", "send", "archive"]],
				[["ask", "deny", "ask", "interrupt", "archive"]],
				[["ask", "archive"]],
			],
		},
	)
}, 600_000)

describe("What a round of approved and denied calls publishes", () => {
	it("runs exactly the allowed calls, marks the denied ones blocked, and publishes each once", async () => {
		const cases = [1, 2, 3, 4].flatMap((length) =>
			Array.from({ length: 2 ** length }, (_, mask) =>
				Array.from({ length }, (_, index) => (mask & (1 << index)) !== 0),
			),
		)
		for (const allows of cases) {
			const targets = allows.map((_, index) => `t${index}`)
			await world((call) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					yield* send(call, id, [message(`plan:${JSON.stringify(targets)}`)])
					const paused = yield* until(call, id, waiting(1), "no pause")
					const uses = paused.filter((e) => e.type === "agent.mcp_tool_use")
					expect(uses).toHaveLength(targets.length)
					for (const use of uses) {
						const index = targets.indexOf((use.input as { readonly target: string }).target)
						yield* send(call, id, [
							confirm(use.tool_use_id, allows[index] === true ? "allow" : "deny"),
						])
					}
					const all = yield* until(call, id, ended, "turn did not end")
					const published = all.filter((e) => e.type === "agent.mcp_tool_use")
					const publishedTargets = published.map(
						(use) => (use.input as { readonly target: string }).target,
					)
					expect(publishedTargets.toSorted(), JSON.stringify(allows)).toEqual(targets)
					expect(new Set(published.map((e) => e.tool_use_id)).size).toBe(targets.length)
					const results = all.filter((e) => e.type === "agent.mcp_tool_result")
					expect(results, JSON.stringify(allows)).toHaveLength(targets.length)
					expect(ran.toSorted()).toEqual(targets.filter((_, index) => allows[index] === true))
					for (const use of published) {
						const target = (use.input as { readonly target: string }).target
						const result = results.find((e) => e.tool_use_id === use.tool_use_id)
						if (allows[targets.indexOf(target)] === true) {
							expect(result?.rejected).toBeUndefined()
							expect(result?.is_error).toBe(false)
						} else {
							expect(result?.rejected).toBe("blocked")
							expect(ran).not.toContain(target)
						}
					}
				}),
			)
		}
	}, 600_000)
})

it.each(["stuck", "advanced", "interrupted"] as const)(
	"reconciles a gone tool answer once when runtime is %s",
	async (runtime) => {
		await world((call, harness) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				const executor = yield* Effect.provide(TurnExecutor, harness.executorLayer)
				let attempts = 0
				harness.answering.override = (deliver) => {
					attempts += 1
					if (runtime === "interrupted") {
						return Effect.as(executor.abortTurn(conversationName(id), "turn:1", "pi"), "gone")
					}
					return runtime === "advanced"
						? Effect.as(deliver, "gone" as const)
						: Effect.succeed("gone")
				}
				expect((yield* send(call, id, [message("deploy")])).status).toBe(200)
				const paused = yield* until(call, id, waiting(1), "no pause")
				const use = find(paused, "agent.mcp_tool_use")
				expect((yield* send(call, id, [confirm(use.tool_use_id, "allow")])).status).toBe(200)
				const all = yield* until(
					call,
					id,
					(events) => idles(events).length > idles(paused).length,
					"the rejected answer never settled",
				)
				expect(attempts).toBe(1)
				if (runtime === "advanced") {
					expect(ran).toEqual(["prod"])
					expect(lastMessage(all)).toBe("saw ok:deployed prod")
				} else {
					expect(ran).toEqual([])
					if (runtime === "interrupted") {
						expect(harness.resets).toEqual([])
						expect(idles(all).at(-1)?.stop_reason.type).toBe("interrupted")
						expect(all.some(({ type }) => type === "session.error")).toBe(false)
					} else {
						expect(JSON.stringify(all)).toContain("harness_unavailable")
					}
				}
			}),
		)
	},
	30_000,
)

describe("tool calls that wait on an answer", () => {
	it("asks about a tool whose name is longer than a call's name may be, under a name that fits, and runs it once allowed", async () => {
		expect(LONG_TOOL.length).toBeGreaterThan(MAX_IDENTIFIER_LENGTH)
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				expect((yield* send(call, id, [message("long")])).status).toBe(200)
				const paused = yield* until(call, id, waiting(1), "no pause")
				const use = find(paused, "agent.mcp_tool_use")
				expect(use).toMatchObject({
					mcp_server_name: "docs",
					name: expect.stringMatching(/^publish_/u),
					evaluated_permission: "ask",
				})
				expect(use.name?.length).toBeLessThanOrEqual(MAX_IDENTIFIER_LENGTH)
				expect(idles(paused).at(-1)).toMatchObject({
					stop_reason: { type: "requires_action", event_ids: [use.id] },
				})
				expect(ran).toEqual([])
				expect((yield* send(call, id, [confirm(use.tool_use_id, "allow")])).status).toBe(200)
				const all = yield* until(call, id, ended, "turn did not end")
				expect(ran).toEqual(["long"])
				expect(lastMessage(all)).toBe("saw ok:published")
			}),
		)
	})

	it("asks before a call that may change something, publishes it once with its arguments, and runs it once allowed", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				const webhook = yield* call("POST", "/v1/webhooks", {
					url: "https://hooks.example.com/session-idle",
					event_types: ["session.status_idled"],
				})
				expect(webhook.status).toBe(201)
				const deliveries = (count: number) =>
					Effect.gen(function* () {
						const observed = yield* call("GET", `/v1/webhooks/${webhook.body.id}/deliveries`).pipe(
							Effect.map((response) => {
								expect(response.status).toBe(200)
								return Schema.decodeUnknownSync(Schema.toCodecJson(ListWebhookDeliveriesResponse))(
									response.body,
								).data
							}),
							Effect.repeat({
								schedule: Schedule.spaced("10 millis"),
								times: 500,
								until: (deliveries) => deliveries.length >= count,
							}),
						)
						expect(observed).toHaveLength(count)
						for (const delivery of observed) {
							expect(delivery.event_type).toBe("session.status_idled")
						}
						return observed.map(({ event_id }) => event_id)
					})
				expect((yield* send(call, id, [message("deploy")])).status).toBe(200)
				const paused = yield* until(call, id, waiting(1), "no pause")
				const use = find(paused, "agent.mcp_tool_use")
				expect(use).toMatchObject({
					mcp_server_name: "docs",
					name: "deploy",
					input: { target: "prod" },
					evaluated_permission: "ask",
					approval_summary: '{"target":"prod"}',
				})
				expect(idles(paused).at(-1)).toMatchObject({
					stop_reason: { type: "requires_action", event_ids: [use.id] },
					turn: 1,
				})
				expect((yield* call("GET", `/v1/sessions/${id}`)).body.status).toBe("idle")
				expect(ran).toEqual([])
				const [pausedNotification] = yield* deliveries(1)

				const answered = yield* send(call, id, [confirm(use.id, "allow", null)])
				expect(answered.status).toBe(200)
				expect(answered.body.data).toEqual([
					{
						id: expect.stringContaining(`sevt_${id}_input_`),
						type: "user.tool_confirmation",
						processed_at: expect.any(String),
						tool_use_id: use.tool_use_id,
						result: "allow",
					},
				])
				const all = yield* until(call, id, ended, "turn did not end")
				expect(ran).toEqual(["prod"])
				expect(lastMessage(all)).toBe("saw ok:deployed prod")
				expect(all.filter((e) => e.type === "agent.mcp_tool_use")).toHaveLength(1)
				expect(all.filter((e) => e.type === "agent.mcp_tool_result")).toMatchObject([
					{ tool_use_id: use.tool_use_id, is_error: false },
				])
				expect(idles(all).at(-1)).toMatchObject({ stop_reason: { type: "end_turn" }, turn: 1 })
				const notifications = yield* deliveries(2)
				expect(notifications).toContain(pausedNotification)
				expect(new Set(notifications).size).toBe(2)
				const spans = all.filter((e) => e.type === "span.model_request_end")
				expect(spans.map((e) => e.model_usage)).toEqual([
					{ input_tokens: 3, output_tokens: 2 },
					{ input_tokens: 3, output_tokens: 2 },
				])
				expect((yield* call("GET", `/v1/sessions/${id}`)).body.usage).toEqual({
					input_tokens: 6,
					output_tokens: 4,
				})
				const late = yield* send(call, id, [confirm(use.id, "deny")])
				expect(late).toMatchObject({
					status: 409,
					body: {
						error: {
							message: `Call ${use.id} does not wait for an answer: it was answered, or its turn went on without one. A session's stop_reason.event_ids lists the calls that wait.`,
						},
					},
				})
			}),
		)
	}, 30_000)

	it("refuses another model while a call waits for its answer, and takes it once the turn has ended", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				const path = `/v1/sessions/${id}`
				expect((yield* send(call, id, [message("deploy")])).status).toBe(200)
				const use = find(yield* until(call, id, waiting(1), "no pause"), "agent.mcp_tool_use")
				const waitingSession = (yield* call("GET", path)).body
				expect(waitingSession.status).toBe("idle")

				expect((yield* call("POST", `${path}/runtime`, { model: "gpt-4o" })).status).toBe(409)
				expect((yield* call("GET", path)).body.runtime).toEqual(waitingSession.runtime)

				expect((yield* send(call, id, [confirm(use.id, "allow", null)])).status).toBe(200)
				yield* until(call, id, ended, "turn did not end")
				expect(yield* call("POST", `${path}/runtime`, { model: "gpt-4o" })).toMatchObject({
					status: 200,
					body: { runtime: { model: { id: "gpt-4o" } } },
				})
			}),
		)
	}, 30_000)

	it("refuses another model when a turn starts after the Session was read, and the turn keeps its waiting call", async () => {
		let between: Effect.Effect<unknown> | undefined
		await world(
			(call) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					const path = `/v1/sessions/${id}`
					const before = (yield* call("GET", path)).body.runtime
					between = Effect.andThen(
						send(call, id, [message("deploy")]),
						until(call, id, waiting(1), "no pause"),
					)

					expect((yield* call("POST", `${path}/runtime`, { model: "gpt-4o" })).status).toBe(409)
					expect(between).toBeUndefined()
					expect((yield* call("GET", path)).body.runtime).toEqual(before)

					const use = find(yield* events(call, id), "agent.mcp_tool_use")
					expect((yield* send(call, id, [confirm(use.id, "allow", null)])).status).toBe(200)
					expect(lastMessage(yield* until(call, id, ended, "turn did not end"))).toBe(
						"saw ok:deployed prod",
					)
				}),
			undefined,
			{
				wrapSessionClient: (client) => ({
					forSession: (id) => {
						const stub = client.forSession(id)
						return {
							...stub,
							selectRuntime: (next) => {
								const first = between ?? Effect.void
								between = undefined
								return Effect.andThen(first, stub.selectRuntime(next))
							},
						}
					},
				}),
			},
		)
	}, 30_000)

	it("keeps a call waiting for its approval when the message that led to it is repeated without its receipt", async () => {
		const { forget, wrapSessionClient } = forgottenReceipts()
		await world(
			(call) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					const asked = { id: "asked", ...message("deploy") }
					yield* send(call, id, [asked])
					const paused = yield* until(call, id, waiting(1), "no pause")
					const use = find(paused, "agent.mcp_tool_use")
					forget()
					expect(yield* send(call, id, [asked])).toMatchObject({
						status: 200,
						body: { data: [{ turn: 1 }] },
					})
					expect((yield* events(call, id)).map((e) => e.type)).not.toContain("user.interrupt")
					expect((yield* send(call, id, [confirm(use.tool_use_id, "allow")])).status).toBe(200)
					const all = yield* until(call, id, ended, "turn did not end")
					expect(all.filter((e) => e.type === "user.message")).toHaveLength(1)
					expect(ran).toEqual(["prod"])
				}),
			undefined,
			{ wrapSessionClient },
		)
	}, 30_000)

	it("tells the model a call was denied, with the person's reason, and never runs it", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("deploy")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const use = find(paused, "agent.mcp_tool_use")
				expect(
					(yield* send(call, id, [
						{ ...confirm(use.tool_use_id, "deny", "not on a Friday"), actor: "alice" },
					])).status,
				).toBe(200)
				const all = yield* until(call, id, ended, "turn did not end")
				expect(ran).toEqual([])
				expect(lastMessage(all)).toContain(
					"Tool call blocked: The user denied this call: not on a Friday",
				)
				expect(all.find((e) => e.type === "user.tool_confirmation")).toMatchObject({
					result: "deny",
					deny_message: "not on a Friday",
					actor: "alice",
				})
				expect(all.find((e) => e.type === "agent.mcp_tool_result")).toMatchObject({
					tool_use_id: use.tool_use_id,
					rejected: "blocked",
				})
			}),
		)
	}, 30_000)

	it("runs a call with the input a person changed it to, and records and tells both", async () => {
		// Its words hold a fenced block of their own: the input is checked and sent whole.
		const target = "staging, as in\n```\ndeploy staging\n```"
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("deploy")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const use = find(paused, "agent.mcp_tool_use")
				const answer = {
					id: "changed",
					...confirm(use.tool_use_id, "allow"),
					edited_input: { target },
				}
				const sent = yield* send(call, id, [answer])
				expect(sent).toMatchObject({
					status: 200,
					body: { data: [{ result: "allow", edited_input: { target } }] },
				})
				const all = yield* until(call, id, ended, "turn did not end")
				expect(ran).toEqual([target])
				expect(find(all, "agent.mcp_tool_use").input).toEqual({ target: "prod" })
				expect(find(all, "user.tool_confirmation")).toMatchObject({
					result: "allow",
					edited_input: { target },
					original_input: { target: "prod" },
				})
				expect(lastMessage(all)).toContain(
					`The user approved this call with a changed input, used in place of the one you sent: ${JSON.stringify({ target })}`,
				)
				expect(lastMessage(all)).toContain(`deployed ${target}`)

				expect(yield* send(call, id, [answer])).toEqual(sent)
				expect(
					(yield* send(call, id, [{ ...answer, edited_input: { target: "other" } }])).status,
				).toBe(409)
				expect(
					(yield* events(call, id)).filter((e) => e.type === "user.tool_confirmation"),
				).toHaveLength(1)
				expect(ran).toEqual([target])
			}),
		)
	}, 30_000)

	it("refuses a changed input the tool would not take, and the call goes on waiting", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("deploy")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const { tool_use_id } = find(paused, "agent.mcp_tool_use")
				const allow = confirm(tool_use_id, "allow")
				for (const [event, why] of [
					[{ ...allow, edited_input: { target: 1 } }, "does not fit the input schema of deploy"],
					[{ ...allow, edited_input: {} }, "does not fit the input schema of deploy"],
					[{ ...allow, edited_input: { target: "x".repeat(70_000) } }, "more than 65536"],
					[
						{ ...confirm(tool_use_id, "deny"), edited_input: { target: "staging" } },
						"has an edited_input but denies the call",
					],
				] as const) {
					const refused = yield* send(call, id, [event])
					expect(refused.status).toBe(400)
					expect(JSON.stringify(refused.body)).toContain(why)
				}
				expect(
					(yield* send(call, id, [
						{ ...confirm(`sevt_${id}_tool_tu_1_999`, "allow"), edited_input: { target: "x" } },
					])).status,
				).toBe(409)
				expect(ran).toEqual([])

				expect(
					(yield* send(call, id, [{ ...allow, edited_input: { target: "prod" } }])).status,
				).toBe(200)
				const all = yield* until(call, id, ended, "turn did not end")
				expect(ran).toEqual(["prod"])
				expect(find(all, "user.tool_confirmation")).not.toHaveProperty("edited_input")
				expect(lastMessage(all)).not.toContain("changed input")
			}),
		)
	}, 30_000)

	it("answers calls nobody answered within the agent's timeout as unanswered, and the turn goes on", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* call("POST", "/v1/agents", {
					name: "Operator",
					model: "gpt-4o-mini",
					mcp_servers: [DOCS],
					tools: [LOOKUP],
					requires_action_timeout_seconds: 60,
				})
				expect(agent.body.requires_action_timeout_seconds).toBe(60)
				const env = yield* call("POST", "/v1/environments", { name: "Env" })
				const id = (yield* call("POST", "/v1/sessions", {
					agent: agent.body.id,
					environment_id: env.body.id,
				})).body.id as string
				yield* send(call, id, [message("mixed")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const mcp = find(paused, "agent.mcp_tool_use")
				for (const use of [mcp, find(paused, "agent.custom_tool_use")]) {
					const waits = Date.parse(use.expires_at ?? "") - Date.parse(use.created_at)
					expect(waits).toBeGreaterThan(55_000)
					expect(waits).toBeLessThanOrEqual(60_000)
				}
				const runner = yield* SessionRunner
				const now = yield* Clock.currentTimeMillis
				yield* runner.expireUnansweredActions(
					SessionId.make(id),
					DEFAULT_WORKSPACE_ID,
					now + 30_000,
				)
				expect(idles(yield* events(call, id)).length).toBe(1)
				yield* runner.expireUnansweredActions(
					SessionId.make(id),
					DEFAULT_WORKSPACE_ID,
					now + 61_000,
				)
				const all = yield* until(call, id, ended, "turn did not end")
				expect(ran).toEqual([])
				expect(lastMessage(all)).toContain(`error:${UNANSWERED_RESULT}`)
				expect(lastMessage(all)).toContain(UNANSWERED_CONFIRMATION)
				expect(all.some((e) => e.type === "user.tool_confirmation")).toBe(false)
				expect((yield* send(call, id, [confirm(mcp.tool_use_id, "allow")])).status).toBe(409)
				const cleared = yield* call("POST", `/v1/agents/${agent.body.id}`, {
					requires_action_timeout_seconds: null,
				})
				expect(cleared.body.version).toBe(2)
				expect(cleared.body.requires_action_timeout_seconds).toBeUndefined()
			}),
		)
	}, 30_000)

	it("names on the waiting call the moment it stops waiting, which an answer to another call does not move", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* call("POST", "/v1/agents", {
					name: "Operator",
					model: "gpt-4o-mini",
					mcp_servers: [DOCS],
					tools: [LOOKUP],
					requires_action_timeout_seconds: 60,
				})
				const env = yield* call("POST", "/v1/environments", { name: "Env" })
				const id = (yield* call("POST", "/v1/sessions", {
					agent: agent.body.id,
					environment_id: env.body.id,
				})).body.id as string
				yield* send(call, id, [message("mixed")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const left = find(paused, "agent.mcp_tool_use")
				yield* Effect.sleep("50 millis")
				yield* send(call, id, [
					{
						type: "user.custom_tool_result",
						custom_tool_use_id: find(paused, "agent.custom_tool_use").id,
						content: [{ type: "text", text: "shipped" }],
					},
				])
				const between = yield* until(call, id, waiting(2), "no refreshed pending calls")
				expect(find(between, "agent.mcp_tool_use")).toEqual(left)
				const runner = yield* SessionRunner
				const expireAt = (at: number) =>
					runner.expireUnansweredActions(SessionId.make(id), DEFAULT_WORKSPACE_ID, at)
				const deadline = Date.parse(left.expires_at ?? "")
				yield* expireAt(deadline - 1)
				expect(ended(yield* events(call, id))).toBe(false)
				yield* expireAt(deadline)
				const all = yield* until(call, id, ended, "turn did not end")
				expect(lastMessage(all)).toContain(UNANSWERED_CONFIRMATION)
				expect(ran).toEqual([])
			}),
		)
	}, 30_000)

	it("reports the matched prefix and exclusion on MCP tool events", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const prefix = { name: "de", match: "prefix", permission_policy: { type: "always_allow" } }
				const exclusion = { name: "deploy", match: "exclude" }
				const tools = (configs: ReadonlyArray<unknown>) => [
					{
						type: "mcp_toolset",
						mcp_server_name: "docs",
						default_config: { permission_policy: { type: "always_ask" } },
						configs,
					},
				]
				for (const configs of [
					[exclusion],
					[prefix, exclusion, { name: "deploy", permission_policy: { type: "always_allow" } }],
					[{ ...prefix, enabled: true }],
					[prefix, prefix],
				]) {
					const invalid = yield* call("POST", "/v1/agents", {
						name: "Rules",
						model: "gpt-4o-mini",
						mcp_servers: [{ type: "url", name: "docs", url: "https://example.com/mcp" }],
						tools: tools(configs),
					})
					expect(invalid.status).toBe(400)
				}
				const id = yield* session(call, tools([prefix, exclusion]))
				yield* send(call, id, [message("deploy")])
				const first = yield* until(call, id, waiting(1), "excluded call did not pause")
				expect(find(first, "agent.mcp_tool_use")).toMatchObject({
					evaluated_permission: "ask",
					permission_source: "default",
					permission_rule: exclusion,
				})
				expect(ran).toEqual([])
				const other = yield* session(call, tools([prefix]))
				yield* send(call, other, [message("deploy")])
				const second = yield* until(call, other, ended, "prefix call did not finish")
				expect(find(second, "agent.mcp_tool_use")).toMatchObject({
					evaluated_permission: "allow",
					permission_source: "configured",
					permission_rule: { name: "de", match: "prefix" },
				})
				expect(ran).toEqual(["prod"])
			}),
		)
	}, 30_000)

	it("only runs MCP tools enabled by their effective configuration", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call, [
					{
						type: "mcp_toolset",
						mcp_server_name: "docs",
						default_config: { enabled: false, permission_policy: { type: "always_allow" } },
						configs: [
							{ name: "deploy", enabled: false },
							{ name: "search", enabled: true },
						],
					},
				])
				yield* send(call, id, [message("deploy")])
				const blocked = yield* until(call, id, ended, "disabled tool turn did not end")
				expect(ran).toEqual([])
				expect(blocked.some((event) => event.type === "agent.mcp_tool_use")).toBe(false)
				const attempted = find(blocked, "agent.tool_result")
				expect(attempted).toMatchObject({ is_error: true, rejected: "unavailable" })

				yield* send(call, id, [message("search")])
				const all = yield* until(
					call,
					id,
					(events) => idles(events).length >= 2,
					"enabled tool turn did not end",
				)
				expect(lastMessage(all)).toBe("saw ok:found")
				expect(all.filter((event) => event.type === "agent.mcp_tool_use")).toHaveLength(1)

				const pinned = (yield* call("GET", `/v1/sessions/${id}`)).body
				const agentPath = `/v1/agents/${pinned.agent.id}`
				const updated = yield* call("POST", agentPath, {
					version: 1,
					tools: [
						{
							type: "mcp_toolset",
							mcp_server_name: "docs",
							default_config: { enabled: false, permission_policy: { type: "always_allow" } },
							configs: [{ name: "deploy", enabled: true }],
						},
					],
				})
				expect(updated.status).toBe(200)
				expect(updated.body.version).toBe(2)
				const historical = yield* call("GET", `${agentPath}?version=1`)
				expect(historical.body.tools[0].configs[0]).toEqual({ name: "deploy", enabled: false })

				yield* send(call, id, [message("deploy")])
				const stillPinned = yield* until(
					call,
					id,
					(events) => idles(events).length >= 3,
					"pinned turn did not end",
				)
				expect(stillPinned.filter((event) => event.type === "agent.mcp_tool_use")).toHaveLength(1)
				expect(ran).toEqual([])

				const created = yield* call("POST", "/v1/sessions", {
					agent: { type: "agent", id: pinned.agent.id, version: 2 },
					environment_id: pinned.environment_id,
				})
				expect(created.status).toBe(201)
				yield* send(call, created.body.id, [message("deploy")])
				const newer = yield* until(call, created.body.id, ended, "updated tool turn did not end")
				expect(find(newer, "agent.mcp_tool_use")).toMatchObject({
					name: "deploy",
					evaluated_permission: "allow",
				})
				expect(ran).toEqual(["prod"])
			}),
		)
	}, 30_000)

	it("asks before running a read-only tool and honors an explicit always_allow policy", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call, [
					LOOKUP,
					{
						type: "mcp_toolset",
						mcp_server_name: "docs",
						configs: [{ name: "deploy", permission_policy: { type: "always_allow" } }],
					},
				])
				yield* send(call, id, [message("search")])
				const first = yield* until(call, id, waiting(1), "search did not pause")
				const search = find(first, "agent.mcp_tool_use")
				expect(search).toMatchObject({ name: "search", evaluated_permission: "ask" })
				expect((yield* send(call, id, [confirm(search.tool_use_id, "allow")])).status).toBe(200)
				yield* until(call, id, ended, "search did not end")
				yield* send(call, id, [message("deploy")])
				const all = yield* until(call, id, (e) => idles(e).length >= 3, "deploy did not end")
				expect(
					all.find((e) => e.type === "agent.mcp_tool_use" && e.name === "deploy"),
				).toMatchObject({ evaluated_permission: "allow" })
				expect(ran).toEqual(["prod"])
			}),
		)
	}, 30_000)

	it("offers only enabled built-in tools and asks before one the agent says always asks", async () => {
		await world(
			(call, harness) =>
				Effect.gen(function* () {
					const toolset = {
						type: "agent_toolset",
						prewarm: "never",
						configs: [
							{ name: "bash", enabled: false },
							{ name: "write", permission_policy: { type: "always_ask" } },
						],
					}
					const id = yield* session(call, [toolset])
					const agent = (yield* call("GET", `/v1/sessions/${id}`)).body.agent
					expect(agent.tools).toEqual([toolset])

					yield* send(call, id, [message("offered")])
					const offered = yield* until(call, id, ended, "offered turn did not end")
					expect(lastMessage(offered)).toBe("write")

					yield* send(call, id, [message("write")])
					const paused = yield* until(call, id, waiting(1), "no pause")
					const use = find(paused, "agent.mcp_tool_use")
					expect(use).toMatchObject({
						mcp_server_name: "builtin",
						name: "write",
						evaluated_permission: "ask",
					})
					expect(ran).toEqual([])
					const changed = yield* send(call, id, [
						{ ...confirm(use.id, "allow"), edited_input: { path: "/etc/passwd" } },
					])
					expect(changed.status).toBe(400)
					expect(JSON.stringify(changed.body)).toContain("the input of write cannot be changed")
					expect((yield* send(call, id, [confirm(use.id, "allow")])).status).toBe(200)
					const allowed = yield* until(
						call,
						id,
						(events) => idles(events).filter((e) => e.stop_reason.type === "end_turn").length >= 2,
						"allowed turn did not end",
					)
					expect(ran).toEqual(["write"])
					expect(lastMessage(allowed)).toBe("saw ok:write ran")

					yield* send(call, id, [message("write")])
					const again = yield* until(call, id, waiting(2), "no second pause")
					const second = again.findLast((e) => e.type === "agent.mcp_tool_use")
					expect(second).toBeDefined()
					yield* send(call, id, [confirm(second?.id ?? "", "deny", "read only")])
					const denied = yield* until(
						call,
						id,
						(events) => idles(events).filter((e) => e.stop_reason.type === "end_turn").length >= 3,
						"denied turn did not end",
					)
					expect(ran).toEqual(["write"])
					expect(lastMessage(denied)).toContain("The user denied this call: read only")

					expect(harness.requests.length).toBeGreaterThanOrEqual(3)
					for (const request of harness.requests) {
						expect(request.builtins).toEqual({
							prewarm: "never",
							tools: { bash: { enabled: false }, write: { policy: "always_ask" } },
						})
						expect(request.tools).toBe("[]")
					}
				}),
			undefined,
			{ builtinTools: BUILTIN_TOOLS },
		)
	}, 30_000)

	it("accepts one browser_toolset, keeps it on the agent, and refuses the ones that cannot work", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const toolset = {
					type: "browser_toolset",
					configs: [{ name: "browser", permission_policy: { type: "always_ask" } }],
				}
				interface Body {
					readonly replies_only?: boolean
					readonly tools?: ReadonlyArray<unknown>
				}
				const create = (body: Body) =>
					call("POST", "/v1/agents", { name: "Browser", model: "gpt-4o-mini", ...body })
				const expectRefused = (body: Body, text: string) =>
					Effect.gen(function* () {
						const result = yield* create(body)
						expect(result.status).toBe(400)
						expect(JSON.stringify(result.body)).toContain(text)
					})
				const agent = yield* create({ tools: [toolset, { type: "agent_toolset" }] })
				expect(agent).toMatchObject({
					status: 201,
					body: { tools: [toolset, { type: "agent_toolset" }] },
				})
				expect(yield* create({ tools: [{ type: "browser_toolset" }] })).toMatchObject({
					status: 201,
				})
				yield* expectRefused({ tools: [toolset, toolset] }, "at most one browser_toolset")
				yield* expectRefused(
					{ tools: [{ type: "browser_toolset", configs: [{ name: "click" }] }] },
					"request_browser_handoff",
				)
				yield* expectRefused(
					{
						tools: [
							{
								type: "browser_toolset",
								configs: [
									{ name: "browser", enabled: false },
									{ name: "browser", enabled: true },
								],
							},
						],
					},
					"twice",
				)
				yield* expectRefused(
					{
						tools: [
							{ type: "browser_toolset" },
							{
								type: "custom",
								name: "browser",
								description: "Mine",
								input_schema: { type: "object", properties: {} },
							},
						],
					},
					"cannot be named",
				)
				yield* expectRefused({ replies_only: true, tools: [toolset] }, "replies_only")

				// The environment says whether sessions have a browser; the agent says it may use one.
				const plain = yield* call("POST", "/v1/environments", { name: "Plain" })
				const cdp = { type: "cdp", url: "wss://browser.example.com/session" }
				const remote = yield* call("POST", "/v1/environments", {
					name: "Remote browser",
					config: { type: "self_hosted", browser: cdp },
				})
				expect(remote).toMatchObject({ status: 201, body: { config: { browser: cdp } } })
				expect(remote.body.warnings).toBeUndefined()
				for (const config of [
					{ type: "cloud", browser: cdp },
					{
						type: "self_hosted",
						browser: cdp,
						networking: { type: "limited", allowed_hosts: ["browser.example.com"] },
					},
					...[
						"ws://browser.example.com",
						"wss://localhost",
						"wss://user:pass@browser.example.com",
						"wss://browser.example.com/?token=secret",
					].map((url) => ({ type: "self_hosted", browser: { type: "cdp", url } })),
				]) {
					expect(
						(yield* call("POST", "/v1/environments", { name: "Invalid browser", config })).status,
					).toBe(400)
				}
				const withBrowser = yield* call("POST", "/v1/environments", {
					name: "With browser",
					config: { type: "cloud", browser: { type: "cloud" } },
				})
				expect(withBrowser).toMatchObject({
					status: 201,
					body: { config: { type: "cloud", browser: { type: "cloud" } } },
				})
				expect(plain.body.config.browser).toBeUndefined()
				// This deployment gives sessions no browser: the definitions are saved as sent, and say so.
				const browserDisabled = [
					{
						type: "browser_disabled",
						message:
							"Cloud browsers are disabled. Set CHECKFU_BROWSER_ENABLED=true and deploy again, or use a self-hosted CDP browser.",
					},
				]
				expect(withBrowser.body.warnings).toEqual(browserDisabled)
				expect(plain.body.warnings).toBeUndefined()
				expect(agent.body.warnings).toEqual(browserDisabled)
				expect(
					(yield* call("GET", `/v1/environments/${withBrowser.body.id}`)).body.warnings,
				).toEqual(browserDisabled)
				expect(
					(yield* call("POST", "/v1/agents", { name: "Plain", model: "gpt-4o-mini" })).body
						.warnings,
				).toBeUndefined()
				expect(
					(yield* call("POST", "/v1/environments", {
						name: "Elsewhere",
						config: { type: "cloud", browser: { type: "remote" } },
					})).status,
				).toBe(400)
				const setup = { script: "printf ready" }
				expect(
					yield* call("POST", `/v1/environments/${withBrowser.body.id}`, {
						version: 1,
						config: { type: "cloud", setup },
					}),
				).toMatchObject({
					status: 200,
					body: { config: { type: "cloud", browser: { type: "cloud" }, setup } },
				})
				const refused = yield* call("POST", "/v1/sessions", {
					agent: agent.body.id,
					environment_id: plain.body.id,
				})
				expect(refused.status).toBe(400)
				expect(JSON.stringify(refused.body)).toContain("has no browser")
				const session = yield* call("POST", "/v1/sessions", {
					agent: agent.body.id,
					environment_id: withBrowser.body.id,
				})
				expect(session.status).toBe(201)
				// No browser has started yet, so there is nothing to watch.
				const unopened = yield* call(
					"POST",
					`/v1/sessions/${session.body.id}/browser/live_view`,
					{},
				)
				expect(unopened.status).toBe(409)
				expect(JSON.stringify(unopened.body)).toContain("no open page")
				expect(
					(yield* call("POST", "/v1/sessions/sesn_011CZkZmissingmissingmiss/browser/live_view", {}))
						.status,
				).toBe(404)
			}),
		)
	}, 30_000)

	it("says which page each of a session's browser tabs shows", async () => {
		await world(
			(call) =>
				Effect.gen(function* () {
					const agent = yield* call("POST", "/v1/agents", { name: "Web", model: "gpt-4o-mini" })
					const session = yield* call("POST", "/v1/sessions", { agent: agent.body.id })
					expect(
						yield* call("POST", `/v1/sessions/${session.body.id}/browser/live_view`, {}),
					).toMatchObject({
						status: 200,
						body: {
							url: "https://live.example/1",
							tabs: [
								{
									id: "t1",
									url: "https://live.example/1",
									page_url: "https://shop.example/cart",
									title: "Cart",
								},
								{ id: "t2", url: "https://live.example/2", page_url: null, title: null },
							],
						},
					})
				}),
			(make) =>
				make.pipe(
					Effect.provideService(SessionBrowserSource, () =>
						Effect.succeed({
							tabs: [
								{
									id: "t1",
									url: "https://live.example/1",
									page_url: "https://shop.example/cart",
									title: "Cart",
								},
								{ id: "t2", url: "https://live.example/2" },
							],
							expires_in_ms: 60_000,
						}),
					),
				),
		)
	}, 30_000)

	it("validates built-in tool configurations and retains them across model changes", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const toolset = { type: "agent_toolset", default_config: { enabled: false } }
				interface Body {
					readonly replies_only?: boolean
					readonly model?: string
					readonly mcp_servers?: ReadonlyArray<unknown>
					readonly tools?: ReadonlyArray<unknown>
				}
				const create = (body: Body) =>
					call("POST", "/v1/agents", {
						name: "Operator",
						model: "gpt-4o-mini",
						...body,
					})
				const expectRefused = (body: Body, text: string) =>
					Effect.gen(function* () {
						const result = yield* create(body)
						expect(result.status).toBe(400)
						expect(JSON.stringify(result.body)).toContain(text)
					})
				yield* expectRefused({ replies_only: true, tools: [toolset] }, "replies_only")
				yield* expectRefused({ tools: [toolset, toolset] }, "at most one agent_toolset")
				yield* expectRefused(
					{ tools: [{ type: "agent_toolset", configs: [{ name: "shell" }] }] },
					"copy_file",
				)
				yield* expectRefused(
					{
						tools: [
							{
								type: "agent_toolset",
								configs: [
									{ name: "bash", enabled: false },
									{ name: "bash", enabled: true },
								],
							},
						],
					},
					"twice",
				)
				yield* expectRefused(
					{ mcp_servers: [{ ...DOCS, name: "builtin" }] },
					"is reserved for built-in tools",
				)
				const managed = yield* create({
					model: "anthropic/claude-sonnet-5-5",
					tools: [toolset],
				})
				expect(managed).toMatchObject({ status: 201, body: { tools: [toolset] } })

				const agent = yield* create({ tools: [toolset] })
				expect(agent.status).toBe(201)
				expect(agent.body.tools).toEqual([toolset])
				const path = `/v1/agents/${agent.body.id}`
				const moved = yield* call("POST", path, {
					model: "anthropic/claude-sonnet-5-5",
				})
				expect(moved).toMatchObject({ status: 200, body: { tools: [toolset] } })
				expect((yield* call("POST", path, { replies_only: true })).status).toBe(400)

				const env = yield* call("POST", "/v1/environments", { name: "Env" })
				const created = yield* call("POST", "/v1/sessions", {
					agent: agent.body.id,
					environment_id: env.body.id,
				})
				expect(created.status).toBe(201)
				const runtime = yield* call("POST", `/v1/sessions/${created.body.id}/runtime`, {
					model: "gpt-4o-mini",
				})
				expect(runtime).toMatchObject({
					status: 200,
					body: { agent: { tools: [toolset] }, runtime: { model: { id: "gpt-4o-mini" } } },
				})
			}),
		)
	}, 30_000)

	it("runs a catalog server's read-only tool unasked, and asks before its others or under always_ask", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const forged = { ...DOCS, catalog: true }
				const agent = { name: "Operator", model: "gpt-4o-mini", mcp_servers: [forged] }
				expect((yield* call("POST", "/v1/agents", agent)).status).toBe(400)
				const id = yield* session(call, [], [DOCS, CATALOG])
				yield* send(call, id, [message("catalog search")])
				const read = yield* until(call, id, ended, "search did not end")
				expect(find(read, "agent.mcp_tool_use")).toMatchObject({
					name: "search",
					evaluated_permission: "allow",
				})
				yield* send(call, id, [message("catalog wipe")])
				const wipe = yield* until(call, id, waiting(1), "wipe did not pause")
				expect(wipe.findLast((e) => e.type === "agent.mcp_tool_use")).toMatchObject({
					name: "wipe",
					evaluated_permission: "ask",
				})
				const asking = yield* session(
					call,
					[
						{
							type: "mcp_toolset",
							mcp_server_name: "catalog",
							default_config: { permission_policy: { type: "always_ask" } },
						},
					],
					[CATALOG],
				)
				yield* send(call, asking, [message("catalog search")])
				const paused = yield* until(call, asking, waiting(1), "search did not pause")
				expect(find(paused, "agent.mcp_tool_use")).toMatchObject({ evaluated_permission: "ask" })
			}),
		)
	}, 30_000)

	it("asks for a read-only tool the agent says always asks", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call, [
					{
						type: "mcp_toolset",
						mcp_server_name: "docs",
						default_config: { permission_policy: { type: "always_ask" } },
					},
				])
				yield* send(call, id, [message("search")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				expect(find(paused, "agent.mcp_tool_use")).toMatchObject({
					name: "search",
					evaluated_permission: "ask",
				})
			}),
		)
	}, 30_000)

	it("waits for both calls of a round, answered one at a time, before the turn goes on", async () => {
		await world((call, _harness, apiFetch) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("two")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const uses = paused.filter((e) => e.type === "agent.mcp_tool_use")
				expect(uses).toHaveLength(2)
				const byId = (a: string, b: string) => a.localeCompare(b)
				expect(idles(paused).at(-1)?.stop_reason.event_ids.toSorted(byId)).toEqual(
					uses.map((e) => e.id).toSorted(byId),
				)
				yield* send(call, id, [confirm(uses[0]!.id, "allow")])
				const between = yield* until(call, id, waiting(2), "no refreshed pending calls")
				expect(idles(between).at(-1)?.stop_reason).toEqual({
					type: "requires_action",
					event_ids: [uses[1]!.id],
				})
				expect(between.at(-2)?.type).toBe("user.tool_confirmation")
				const second = yield* send(call, id, [confirm(uses[0]!.id, "deny")])
				expect(second.status).toBe(409)
				expect(second.body.error.message).toContain(`Call ${uses[0]!.id} was already approved.`)
				const resumed = yield* sendRequest(apiFetch, {
					method: "GET",
					path: `/v1/sessions/${id}/events/stream`,
					headers: { ...AUTH_HEADERS, "last-event-id": String(idles(paused).at(-1)!.seq) },
				})
				const frames = yield* Effect.promise(() =>
					readSseUntil(resumed, (event) => event.type === "session.status_idle"),
				)
				expect(frames.map(({ data }) => data)).toEqual(between.slice(-2))
				expect(between.filter((e) => e.type === "session.status_running")).toHaveLength(1)
				expect(ran).toEqual([])
				yield* send(call, id, [confirm(uses[1]!.id, "deny")])
				const all = yield* until(call, id, ended, "turn did not end")
				expect(ran).toEqual(["a"])
				expect(waiting(3)(all)).toBe(false)
				expect(lastMessage(all)).toMatch(
					/^saw ok:deployed a \| error:.*The user denied this call\./su,
				)
			}),
		)
	}, 30_000)

	it("recovers sealed pause usage after lost responses and an early approval", async () => {
		await world((call, harness) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				let losses = 0
				harness.pausing.before = () =>
					Effect.gen(function* () {
						if (losses++ === 0) {
							const current = yield* events(call, id)
							expect(idles(current)).toHaveLength(0)
							const use = find(current, "agent.mcp_tool_use")
							expect((yield* send(call, id, [confirm(use.tool_use_id, "allow")])).status).toBe(200)
							expect(ran).toEqual([])
						}
						return yield* new HarnessCallFailed({ cause: "pause receipt response lost" })
					})
				expect((yield* send(call, id, [message("deploy")])).status).toBe(200)
				const all = yield* until(call, id, ended, "turn did not end")
				expect(losses).toBeGreaterThan(1)
				expect(lastMessage(all)).toBe("saw ok:deployed prod")
				expect(ran).toEqual(["prod"])
				expect(
					all
						.filter(({ type }) => type === "span.model_request_end")
						.map(({ model_usage }) => model_usage),
				).toEqual([
					{ input_tokens: 3, output_tokens: 2 },
					{ input_tokens: 3, output_tokens: 2 },
				])
				expect((yield* call("GET", `/v1/sessions/${id}`)).body.usage).toEqual({
					input_tokens: 6,
					output_tokens: 4,
				})
			}),
		)
	}, 30_000)

	it("ends the waiting turn when a message comes, and starts the next turn with it", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("deploy")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const use = find(paused, "agent.mcp_tool_use")
				expect((yield* send(call, id, [message("hurry")])).status).toBe(200)
				const all = yield* until(call, id, (e) => idles(e).length >= 3, "next turn did not end")
				expect(
					idles(all)
						.filter(({ turn }) => turn === 1)
						.at(-1),
				).toMatchObject({
					stop_reason: { type: "end_turn" },
					interrupted: true,
					cancelled_event_ids: [use.id],
				})
				expect(idles(all).at(-1)).toMatchObject({ turn: 2, stop_reason: { type: "end_turn" } })
				expect(idles(all).at(-1)).not.toHaveProperty("interrupted")
				expect(lastMessage(all)).toBe("echo hurry")
				const hurry = all.filter(({ type }) => type === "user.message").at(1)
				expect(find(all, "user.interrupt").seq).toBeLessThan(hurry?.seq ?? 0)
				const late = yield* send(call, id, [confirm(use.tool_use_id, "allow")])
				expect(late.status).toBe(409)
				expect(ran).toEqual([])
			}),
		)
	}, 30_000)

	it.each([
		["", null],
		[" that an older release stored without closing its request", "req_open"],
	])(
		"ends the waiting turn%s on interrupt",
		async (_, open_model_request_id) => {
			await world((call, { sessionClient }) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					yield* send(call, id, [message("deploy")])
					const paused = yield* until(call, id, waiting(1), "no pause")
					sessionClient.controllerFor(id).store.patchDetails({ open_model_request_id })
					const use = find(paused, "agent.mcp_tool_use")
					expect((yield* send(call, id, [{ type: "user.interrupt" }])).status).toBe(200)
					const all = yield* until(call, id, ended, "turn did not end")
					expect(idles(all).at(-1)).toMatchObject({
						stop_reason: { type: "end_turn" },
						turn: 1,
						cancelled_event_ids: [use.id],
					})
					expect(find(all, "user.interrupt").seq).toBeLessThan(idles(all).at(-1)!.seq)
					const late = yield* send(call, id, [confirm(use.tool_use_id, "allow")])
					expect(late.status).toBe(409)
					expect(late.body.error.code).toBeUndefined()
					expect(ran).toEqual([])
					yield* send(call, id, [message("hello")])
					const next = yield* until(call, id, (e) => idles(e).length >= 3, "next turn did not end")
					expect(lastMessage(next)).toBe("echo hello")
					expect(ran).toEqual([])
				}),
			)
		},
		30_000,
	)

	it("ends a waiting turn when the session is archived", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("deploy")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const use = find(paused, "agent.mcp_tool_use")
				expect((yield* call("POST", `/v1/sessions/${id}/archive`)).status).toBe(200)
				const all = yield* until(
					call,
					id,
					(e) => e.some((x) => x.type === "session.archived"),
					"not archived",
				)
				expect(find(all, "session.status_terminated")).toMatchObject({
					cancelled_event_ids: [use.id],
				})
				expect((yield* send(call, id, [confirm(use.tool_use_id, "allow")])).status).toBe(409)
				expect(ran).toEqual([])
			}),
		)
	}, 30_000)

	it.each([
		{ prompt: "deploy", type: "agent.mcp_tool_use" },
		{ prompt: "custom", type: "agent.custom_tool_use" },
	] as const)(
		"fences a late $prompt answer while its runtime is still parked",
		async ({ prompt, type }) => {
			await world(
				(call, harness) =>
					Effect.gen(function* () {
						const id = yield* session(call)
						const enteredRead = yield* Deferred.make<void>()
						const continueRead = yield* Deferred.make<void>()
						const enteredAbort = yield* Deferred.make<void>()
						const continueAbort = yield* Deferred.make<void>()
						const runtime = yield* Deferred.make<"pause" | "answer">()
						harness.actionDelivery.beforeRead = Deferred.succeed(enteredRead, undefined).pipe(
							Effect.andThen(Deferred.await(continueRead)),
						)
						harness.actionDelivery.beforeAbort = Deferred.succeed(enteredAbort, undefined).pipe(
							Effect.andThen(Deferred.await(continueAbort)),
						)
						harness.actionDelivery.onAnswer = Effect.asVoid(Deferred.succeed(runtime, "answer"))
						harness.pausing.before = () => Effect.asVoid(Deferred.succeed(runtime, "pause"))
						yield* Effect.gen(function* () {
							expect((yield* send(call, id, [message(prompt)])).status).toBe(200)
							yield* Deferred.await(enteredRead)
							const action = find(
								yield* until(
									call,
									id,
									(all) => all.some((e) => e.type === type),
									`no ${type} event`,
								),
								type,
							)
							expect((yield* send(call, id, [{ type: "user.interrupt" }])).status).toBe(200)
							yield* Deferred.await(enteredAbort)
							const during = yield* events(call, id)
							find(during, "user.interrupt")
							expect(idles(during)).toHaveLength(0)
							const answer =
								type === "agent.mcp_tool_use"
									? confirm(action.tool_use_id, "allow")
									: {
											type: "user.custom_tool_result",
											custom_tool_use_id: action.id,
											content: [{ type: "text", text: "shipped" }],
										}
							const late = yield* send(call, id, [answer])
							expect(idles(yield* events(call, id))).toHaveLength(0)
							yield* Deferred.succeed(continueRead, undefined)
							expect([late.status, yield* Deferred.await(runtime)]).toEqual([409, "pause"])
						}).pipe(
							Effect.ensuring(
								Effect.all(
									[
										Deferred.succeed(continueRead, undefined),
										Deferred.succeed(continueAbort, undefined),
									],
									{ discard: true },
								),
							),
						)
						const all = yield* until(call, id, ended, "turn did not end")
						const use = find(all, type)
						expect(all.map((event) => event.type)).not.toContain("user.tool_confirmation")
						expect(all.map((event) => event.type)).not.toContain("user.custom_tool_result")
						expect(idles(all)).toHaveLength(1)
						expect(idles(all)[0]).toMatchObject({
							stop_reason: { type: "end_turn" },
							turn: 1,
							cancelled_event_ids: [use.id],
						})
						expect(ran).toEqual([])
						yield* send(call, id, [message("hello")])
						const next = yield* until(
							call,
							id,
							(e) => idles(e).length >= 2,
							"next turn did not end",
						)
						expect(lastMessage(next)).toBe("echo hello")
					}),
				undefined,
				{ interruptTimeout: "20 seconds" },
			)
		},
		30_000,
	)

	it("runs the message queued behind a waiting turn once that turn is interrupted", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				const sent = yield* send(call, id, [message("deploy"), message("hello")])
				expect(
					(sent.body.data as ReadonlyArray<{ readonly queued: boolean }>).map((e) => e.queued),
				).toEqual([false, true])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const use = find(paused, "agent.mcp_tool_use")
				expect((yield* send(call, id, [{ type: "user.interrupt" }])).status).toBe(200)
				const all = yield* until(call, id, (e) => idles(e).length >= 3, "queued turn did not end")
				expect(idles(all).map((e) => [e.stop_reason.type, e.turn])).toEqual([
					["requires_action", 1],
					["end_turn", 1],
					["end_turn", 2],
				])
				expect(idles(all)[1]?.cancelled_event_ids).toEqual([use.tool_use_id])
				expect(lastMessage(all)).toBe("echo hello")
				expect(ran).toEqual([])
			}),
		)
	}, 30_000)

	it.each([
		{ prompt: "deploy", type: "agent.mcp_tool_use", then: "interrupt" },
		{ prompt: "custom", type: "agent.custom_tool_use", then: "interrupt" },
		{ prompt: "deploy", type: "agent.mcp_tool_use", then: "answer" },
		{ prompt: "custom", type: "agent.custom_tool_use", then: "answer" },
	] as const)(
		"shows the model a message handed to a turn once, when that turn waits on $prompt and gets an $then",
		async ({ prompt, type, then }) => {
			const entered = Promise.withResolvers<void>()
			const resume = Promise.withResolvers<void>()
			const timesRead: Array<number> = []
			await world(
				(call) =>
					Effect.gen(function* () {
						const id = yield* session(call)
						yield* send(call, id, [message(prompt)])
						yield* Effect.promise(() => entered.promise)
						const handed = yield* send(call, id, [message("by train")])
						const handedId = handed.body.data[0].id as string
						const steered = yield* call("POST", `/v1/sessions/${id}/inputs/${handedId}/steer`)
						expect(steered.status).toBe(200)
						resume.resolve()
						const use = find(yield* until(call, id, waiting(1), "no pause"), type)
						expect(
							(yield* send(call, id, [
								then === "interrupt"
									? { type: "user.interrupt" }
									: type === "agent.mcp_tool_use"
										? confirm(use.tool_use_id, "allow")
										: {
												type: "user.custom_tool_result",
												custom_tool_use_id: use.id,
												content: [{ type: "text", text: "shipped" }],
											},
							])).status,
						).toBe(200)
						const all = yield* until(
							call,
							id,
							(e) => ended(e) && lastMessage(e) === "read",
							"no turn answered the message",
						)
						const requeued = all.filter((e) => e.type === "user.message_requeued")
						if (then === "interrupt") {
							expect(requeued).toEqual([
								expect.objectContaining({
									requeued_event_id: handedId,
									turn: all.findLast((e) => e.type === "session.status_running")?.turn,
								}),
							])
							expect(all.indexOf(requeued[0]!)).toBeLessThan(
								all.findIndex(
									(e) =>
										e.type === "session.status_idle" && e.stop_reason.type !== "requires_action",
								),
							)
						} else {
							expect(requeued).toEqual([])
						}
						expect(timesRead).toEqual([0, 1])
						yield* send(call, id, [message("next")])
						yield* until(
							call,
							id,
							(e) => e.filter((x) => x.type === "agent.message").length >= 2,
							"next turn did not answer",
						)
						expect(timesRead).toEqual([0, 1, 1])
						expect((yield* call("GET", `/v1/sessions/${id}/inputs`)).body.data).toEqual([])
					}),
				undefined,
				{ steer: "pi" },
				async (model, context) => {
					timesRead.push(
						context.messages.filter(
							(entry) =>
								entry.role === "user" && JSON.stringify(entry.content).includes("by train"),
						).length,
					)
					if (timesRead.length > 1) {
						return answer(model, [{ type: "text", text: "read" }], "stop")
					}
					entered.resolve()
					await resume.promise
					return script(model, context)
				},
			)
		},
		30_000,
	)

	it("leaves a resumed segment alone when a duplicate confirmation arrives", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				let release = () => {}
				held = new Promise<void>((resolve) => {
					release = resolve
				})
				yield* send(call, id, [message("hold")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const toolUseId = find(paused, "agent.mcp_tool_use").tool_use_id
				yield* send(call, id, [confirm(toolUseId, "allow")])
				yield* until(
					call,
					id,
					(e) => e.filter((x) => x.type === "span.model_request_start").length >= 2,
					"the second segment did not start",
				)
				const duplicate = yield* send(call, id, [confirm(toolUseId, "deny")])
				expect(duplicate.status).toBe(409)
				release()
				const all = yield* until(call, id, ended, "turn did not end")
				expect(all.some((e) => e.type === "session.error")).toBe(false)
				expect(idles(all).at(-1)).toMatchObject({ stop_reason: { type: "end_turn" }, turn: 1 })
				expect(lastMessage(all)).toBe("saw ok:deployed held")
			}),
		)
	}, 30_000)

	it("settles an event id once, for a message and an answer alike", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				expect((yield* send(call, id, [{ ...message("deploy"), id: "evt-1" }])).status).toBe(200)
				const paused = yield* until(call, id, waiting(1), "no pause")
				const use = find(paused, "agent.mcp_tool_use")
				const conflictingEvent = { ...confirm(use.tool_use_id, "allow"), id: "evt-1" }
				for (const headers of [{}, { "idempotency-key": "fresh-key" }]) {
					const reused = yield* call(
						"POST",
						`/v1/sessions/${id}/events`,
						{
							events: [conflictingEvent],
						},
						headers,
					)
					expect(reused.status).toBe(409)
					expect(reused.body.error.message).toBe("Event id was already used for a different event.")
					expect(reused.body.error.code).toBeUndefined()
				}
				expect((yield* events(call, id)).some((e) => e.type === "user.tool_confirmation")).toBe(
					false,
				)
				expect(ran).toEqual([])
				const answered = yield* send(call, id, [
					{ ...confirm(use.tool_use_id, "allow"), id: "evt-2" },
				])
				expect(answered.status).toBe(200)
				const retried = yield* send(call, id, [
					{ ...confirm(use.tool_use_id, "allow"), id: "evt-2" },
				])
				expect([retried.status, retried.body]).toEqual([200, answered.body])
				expect(
					(yield* send(call, id, [{ ...confirm(use.tool_use_id, "deny"), id: "evt-2" }])).status,
				).toBe(409)
				const all = yield* until(call, id, ended, "turn did not end")
				expect(all.filter((e) => e.type === "user.tool_confirmation").map((e) => e.id)).toEqual([
					answered.body.data[0].id,
				])
				expect(ran).toEqual(["prod"])
				const message2 = yield* send(call, id, [{ ...message("again"), id: "evt-2" }])
				expect(message2.status).toBe(409)
				expect(JSON.stringify(message2.body)).toContain("already used for a different event")
				expect((yield* events(call, id)).filter((e) => e.type === "user.message")).toHaveLength(1)
			}),
		)
	}, 30_000)

	it("keeps two sessions' calls apart when their harnesses give them the same ids", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const first = yield* session(call)
				const second = yield* session(call)
				yield* send(call, first, [message("deploy")])
				yield* send(call, second, [message("deploy")])
				const a = find(
					yield* until(call, first, waiting(1), "no first pause"),
					"agent.mcp_tool_use",
				)
				const b = find(
					yield* until(call, second, waiting(1), "no second pause"),
					"agent.mcp_tool_use",
				)
				expect(b.id).not.toBe(a.id)
				expect((yield* send(call, second, [confirm(a.id, "allow")])).status).toBe(409)
				yield* send(call, first, [confirm(toolUseIdFromEvent(first, a.id), "deny")])
				yield* until(call, first, ended, "first turn did not end")
				expect(idles(yield* events(call, second)).at(-1)).toMatchObject({
					stop_reason: { type: "requires_action", event_ids: [b.tool_use_id] },
				})
				expect(ran).toEqual([])
				yield* send(call, second, [confirm(b.tool_use_id, "allow")])
				const all = yield* until(call, second, ended, "second turn did not end")
				expect(lastMessage(all)).toBe("saw ok:deployed prod")
				expect(ran).toEqual(["prod"])
			}),
		)
	}, 30_000)

	it("keeps a waiting call through a restart of the session object, and runs it once allowed", async () => {
		await world((call, harness) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("deploy")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const use = find(paused, "agent.mcp_tool_use")
				yield* Effect.promise(() => harness.restartPi(conversationName(id)))
				yield* send(call, id, [confirm(use.tool_use_id, "allow")])
				const all = yield* until(call, id, ended, "turn did not end")
				expect(ran).toEqual(["prod"])
				expect(lastMessage(all)).toBe("saw ok:deployed prod")
			}),
		)
	}, 30_000)

	it.each(["refuse", "wait", "interactive"] as const)(
		"rebuilds the %s turn request from the Session owner after losing Pi state",
		async (policy) => {
			await world((call, harness) =>
				Effect.gen(function* () {
					let id: string
					if (policy === "interactive") {
						id = yield* session(call)
						expect((yield* send(call, id, [message("hello")])).status).toBe(200)
					} else {
						const agent = yield* call("POST", "/v1/agents", {
							name: "Automation tool policy",
							model: "gpt-4o-mini",
							mcp_servers: [DOCS],
							tools: [LOOKUP],
						})
						expect(agent.status).toBe(201)
						const environment = yield* call("POST", "/v1/environments", { name: "Hosted" })
						expect(environment.status).toBe(201)
						const automation = yield* call(
							"POST",
							"/v1/automations",
							{
								name: "Automation tool policy",
								agent: agent.body.id,
								environment_id: environment.body.id,
								initial_events: [message("hello")],
								schedule: { type: "cron", expression: "0 0 1 1 *", timezone: "UTC" },
								...(policy === "wait" ? { custom_tools: "wait" } : {}),
							},
							{ "idempotency-key": "policy-after-restart" },
						)
						expect(automation.status, JSON.stringify(automation.body)).toBe(201)
						const queued = yield* call("POST", `/v1/automations/${automation.body.id}/run`)
						expect(queued.status).toBe(201)
						expect(queued.body.session_id).toEqual(expect.any(String))
						id = queued.body.session_id as string
						yield* call("GET", `/v1/sessions/${id}`).pipe(
							Effect.repeat({
								schedule: Schedule.spaced("10 millis"),
								times: 500,
								until: ({ status }) => status === 200,
							}),
						)
					}
					yield* until(call, id, ended, "initial turn did not finish")
					yield* Effect.promise(() => harness.forgetPiState(conversationName(id)))
					expect((yield* send(call, id, [message("after restart")])).status).toBe(200)
					const settled = (turn: number) => (all: ReadonlyArray<Ev>) =>
						idles(all).some(
							(event) => event.turn === turn && event.stop_reason.type !== "requires_action",
						)
					const resumed = yield* until(call, id, settled(2), "the restored turn did not finish")
					expect(lastMessage(resumed)).toBe("echo after restart")
					const policyOf = (turn: number) => {
						const requests = harness.requests.filter((request) => request.turn === turn)
						expect(requests).toHaveLength(1)
						return requests[0]?.unattended
					}
					const expected = policy === "interactive" ? undefined : { custom_tools: policy }
					expect(policyOf(1)).toEqual(expected)
					expect(policyOf(2)).toEqual(expected)
				}),
			)
		},
		30_000,
	)

	it.each([
		["the automation", { approvals: "wait" }],
		[
			"its agent node alone",
			{ start: "agent", nodes: { agent: { type: "agent", approvals: "wait" } } },
		],
	] as const)(
		"pauses for approval of an always_ask MCP tool when %s asks approvals to wait",
		async (_where, asked) => {
			await world((call, harness) =>
				Effect.gen(function* () {
					const agent = yield* call("POST", "/v1/agents", {
						name: "Deployer",
						model: "gpt-4o-mini",
						mcp_servers: [DOCS],
					})
					expect(agent.status).toBe(201)
					const environment = yield* call("POST", "/v1/environments", { name: "Hosted" })
					const automation = yield* call("POST", "/v1/automations", {
						name: "Deploy on request",
						agent: agent.body.id,
						environment_id: environment.body.id,
						initial_events: [message("deploy")],
						...asked,
					})
					expect(automation.status, JSON.stringify(automation.body)).toBe(201)
					const queued = yield* call("POST", `/v1/automations/${automation.body.id}/run`)
					expect(queued.status).toBe(201)
					const id = queued.body.session_id as string
					yield* call("GET", `/v1/sessions/${id}`).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("10 millis"),
							times: 500,
							until: ({ status }) => status === 200,
						}),
					)
					const paused = yield* until(call, id, waiting(1), "the run did not pause for approval")
					const use = find(paused, "agent.mcp_tool_use")
					expect(use).toMatchObject({ name: "deploy", evaluated_permission: "ask" })
					expect(harness.requests.find((request) => request.turn === 1)?.unattended).toEqual({
						custom_tools: "refuse",
						approvals: "wait",
					})
					expect(ran).toEqual([])
					yield* send(call, id, [confirm(use.tool_use_id, "allow")])
					const all = yield* until(call, id, ended, "the run did not finish")
					expect(ran).toEqual(["prod"])
					expect(lastMessage(all)).toBe("saw ok:deployed prod")
				}),
			)
		},
		30_000,
	)

	it("refuses an always_ask MCP tool in an automation's session unless approvals wait", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const agent = yield* call("POST", "/v1/agents", {
					name: "Deployer",
					model: "gpt-4o-mini",
					mcp_servers: [DOCS],
				})
				const environment = yield* call("POST", "/v1/environments", { name: "Hosted" })
				const automation = yield* call("POST", "/v1/automations", {
					name: "Deploy on request",
					agent: agent.body.id,
					environment_id: environment.body.id,
					initial_events: [message("deploy")],
				})
				const queued = yield* call("POST", `/v1/automations/${automation.body.id}/run`)
				const id = queued.body.session_id as string
				yield* call("GET", `/v1/sessions/${id}`).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("10 millis"),
						times: 500,
						until: ({ status }) => status === 200,
					}),
				)
				const all = yield* until(call, id, (seen) => idles(seen).length > 0, "no idle event")
				expect(idles(all)[0]).toMatchObject({ stop_reason: { type: "end_turn" } })
				expect(lastMessage(all)).toContain("the Session is unattended")
				expect(ran).toEqual([])
			}),
		)
	}, 30_000)

	const waits = { approvals: "wait", custom_tools: "wait" } as const
	const refuses = { approvals: "refuse", custom_tools: "refuse" } as const
	const reviewed = (settings: Partial<typeof waits | typeof refuses>) => ({
		start: "review",
		nodes: {
			review: {
				type: "approve",
				message: "Deploy?",
				then: { approved: "agent", declined: null, timed_out: null },
			},
			agent: { type: "agent", ...settings },
		},
	})
	it.each([
		["the automation", { ...waits, ...reviewed({}) }, refuses],
		["its agent node", reviewed(waits), reviewed(refuses)],
	] as const)(
		"lets calls wait as %s said when the run started, whatever was edited while it waited",
		async (_where, asked, edit) => {
			await world((call, harness) =>
				Effect.gen(function* () {
					const agent = yield* call("POST", "/v1/agents", {
						name: "Deployer",
						model: "gpt-4o-mini",
						mcp_servers: [DOCS],
					})
					const environment = yield* call("POST", "/v1/environments", { name: "Hosted" })
					const automation = yield* call("POST", "/v1/automations", {
						name: "Deploy on approval",
						agent: agent.body.id,
						environment_id: environment.body.id,
						initial_events: [message("deploy")],
						...asked,
					})
					expect(automation.status, JSON.stringify(automation.body)).toBe(201)
					const path = `/v1/automations/${automation.body.id}`
					const queued = yield* call("POST", `${path}/run`)
					const runPath = `/v1/automation_runs/${queued.body.id}`
					const run = (
						ready: (body: { readonly status?: unknown; readonly session_id?: unknown }) => boolean,
					) =>
						call("GET", runPath).pipe(
							Effect.repeat({
								schedule: Schedule.spaced("10 millis"),
								times: 500,
								until: ({ body }) => ready(body),
							}),
						)
					expect((yield* run(({ status }) => status === "waiting")).body.status).toBe("waiting")
					expect((yield* call("POST", path, edit)).status).toBe(200)
					const approval = { node: "review", resolution: "approved" }
					expect((yield* call("POST", `${runPath}/approval`, approval)).status).toBe(200)
					const opened = yield* run(({ session_id }) => typeof session_id === "string")
					const id = opened.body.session_id as string
					yield* until(call, id, waiting(1), "the run did not pause for approval")
					expect(harness.requests.map(({ unattended }) => unattended)).toEqual([waits])
				}),
			)
		},
		30_000,
	)

	it("never lets an answer for one call reach a later call the provider gave the same id", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("same")])
				const first = yield* until(call, id, waiting(1), "no first pause")
				const firstUse = find(first, "agent.mcp_tool_use")
				yield* send(call, id, [confirm(firstUse.tool_use_id, "allow")])
				yield* until(call, id, ended, "first turn did not end")
				yield* send(call, id, [message("same")])
				const second = yield* until(call, id, waiting(2), "no second pause")
				const secondUse = second.filter((e) => e.type === "agent.mcp_tool_use").at(-1)
				expect(secondUse?.tool_use_id).not.toBe(firstUse.tool_use_id)
				expect((yield* send(call, id, [confirm(firstUse.tool_use_id, "allow")])).status).toBe(409)
				expect(ran).toEqual(["x"])
			}),
		)
	}, 30_000)
})

describe("custom tools", () => {
	it("refuses another agent version until the waiting turn has its answers and ends", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				const path = `/v1/sessions/${id}`
				const opened = yield* call("GET", path)
				const agentId = (opened.body as { readonly agent: { readonly id: string } }).agent.id
				yield* call("POST", `/v1/agents/${agentId}`, { system: "Be brief." })
				const move = call("POST", path, { agent_version: 2 })
				yield* send(call, id, [message("mixed")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				expect((yield* move).status).toBe(409)
				yield* send(call, id, [
					{
						type: "user.custom_tool_result",
						custom_tool_use_id: find(paused, "agent.custom_tool_use").id,
						content: [{ type: "text", text: "shipped" }],
					},
				])
				yield* until(call, id, waiting(2), "no refreshed pending calls")
				expect((yield* move).status).toBe(409)
				yield* send(call, id, [confirm(find(paused, "agent.mcp_tool_use").tool_use_id, "allow")])
				const ran = yield* until(call, id, ended, "turn did not end")
				expect(ran.map(({ type }) => type)).not.toContain("session.agent_updated")
				expect(yield* move).toMatchObject({ status: 200, body: { agent: { version: 2 } } })
				expect((yield* events(call, id)).at(-1)?.type).toBe("session.agent_updated")
			}),
		)
	}, 30_000)

	it("refuses an answer of the other kind, and the call goes on waiting for its own", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("mixed")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const custom = find(paused, "agent.custom_tool_use")
				const mcp = find(paused, "agent.mcp_tool_use")
				const result = (custom_tool_use_id: string) => ({
					type: "user.custom_tool_result",
					custom_tool_use_id,
					content: [{ type: "text", text: "shipped" }],
				})
				expect((yield* send(call, id, [confirm(custom.id, "allow")])).status).toBe(409)
				expect((yield* send(call, id, [result(mcp.id)])).status).toBe(409)
				expect(yield* events(call, id)).toEqual(paused)
				expect((yield* send(call, id, [result(custom.id)])).status).toBe(200)
				expect((yield* send(call, id, [confirm(mcp.id, "allow")])).status).toBe(200)
				const all = yield* until(call, id, ended, "turn did not end")
				expect(lastMessage(all)).toBe("saw ok:shipped | ok:deployed a")
			}),
		)
	}, 30_000)

	it("refreshes the remaining confirmation after a custom tool result", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("mixed")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const custom = find(paused, "agent.custom_tool_use")
				const mcp = find(paused, "agent.mcp_tool_use")
				const result = {
					type: "user.custom_tool_result",
					custom_tool_use_id: custom.id,
					content: [{ type: "text", text: "shipped" }],
				}
				expect((yield* send(call, id, [result])).status).toBe(200)
				const between = yield* until(call, id, waiting(2), "no refreshed pending calls")
				expect(idles(between).at(-1)?.stop_reason).toEqual({
					type: "requires_action",
					event_ids: [mcp.id],
				})
				expect(between.at(-2)?.type).toBe("user.custom_tool_result")
				expect((yield* send(call, id, [result])).status).toBe(409)
				expect((yield* send(call, id, [confirm(mcp.tool_use_id, "allow")])).status).toBe(200)
				const all = yield* until(call, id, ended, "turn did not end")
				expect(waiting(3)(all)).toBe(false)
				expect(lastMessage(all)).toBe("saw ok:shipped | ok:deployed a")
			}),
		)
	}, 30_000)

	it("reads a turn with two tool calls back as one trace, each call a span under the turn (KIR-885)", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("mixed")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const custom = find(paused, "agent.custom_tool_use")
				const mcp = find(paused, "agent.mcp_tool_use")
				yield* send(call, id, [
					{
						type: "user.custom_tool_result",
						custom_tool_use_id: custom.id,
						content: [{ type: "text", text: "shipped" }],
					},
				])
				yield* until(call, id, waiting(2), "no second pause")
				yield* send(call, id, [confirm(mcp.tool_use_id, "allow")])
				yield* until(call, id, ended, "turn did not end")
				const read = yield* call("GET", `/v1/sessions/${id}/turns/1/trace`)
				expect(read.status).toBe(200)
				const [resource] = read.body.resourceSpans
				expect(resource.resource.attributes).toContainEqual({
					key: "service.name",
					value: { stringValue: "checkfu" },
				})
				const spans: ReadonlyArray<{
					readonly traceId: string
					readonly spanId: string
					readonly parentSpanId?: string
					readonly name: string
					readonly kind: number
					readonly startTimeUnixNano: string
					readonly endTimeUnixNano: string
					readonly attributes: ReadonlyArray<{ readonly key: string; readonly value: unknown }>
					readonly status: { readonly code: number }
				}> = resource.scopeSpans[0].spans
				const [turn, ...rest] = spans
				expect(turn).toMatchObject({ name: "turn 1", kind: 2, status: { code: 1 } })
				expect(turn?.parentSpanId).toBeUndefined()
				expect(rest.every((span) => span.parentSpanId === turn?.spanId)).toBe(true)
				expect(new Set(spans.map((span) => span.traceId)).size).toBe(1)
				expect(new Set(spans.map((span) => span.spanId)).size).toBe(spans.length)
				for (const span of spans) {
					expect(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano)).toBe(true)
				}
				const tools = rest.filter((span) => span.name.startsWith("execute_tool "))
				expect(tools.map((span) => span.name).toSorted()).toEqual([
					"execute_tool deploy",
					"execute_tool lookup_order",
				])
				expect(tools.every((span) => span.status.code === 1 && span.kind === 3)).toBe(true)
				// the scripted model is not metered here: PiSession.workerd reads a model request's span
				expect(rest.every((span) => /^(execute_tool|chat) /u.test(span.name))).toBe(true)

				const again = yield* call("GET", `/v1/sessions/${id}/turns/1/trace`)
				expect(again.body.resourceSpans[0].scopeSpans[0].spans[0].traceId).toBe(turn?.traceId)
				expect((yield* call("GET", `/v1/sessions/${id}/turns/9/trace`)).status).toBe(404)
			}),
		)
	}, 30_000)

	it("joins a turn's trace to the caller's own when the message that starts it names a traceparent (KIR-885)", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				const root = (turn: number) =>
					Effect.map(call("GET", `/v1/sessions/${id}/turns/${turn}/trace`), (read) => {
						const spans: ReadonlyArray<{
							readonly name: string
							readonly spanId: string
							readonly traceId: string
							readonly parentSpanId?: string
						}> = read.body.resourceSpans[0].scopeSpans[0].spans
						return spans[0]
					})
				const run = yield* call("POST", `/v1/sessions/${id}/runs`, {
					prompt: "hello",
					traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
					wait: true,
				})
				expect(run.status).toBe(201)
				const first = yield* root(1)
				expect(first).toMatchObject({
					name: "turn 1",
					traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
					parentSpanId: "00f067aa0ba902b7",
				})

				const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-b7ad6b7169203331-01"
				yield* send(call, id, [{ ...message("again"), traceparent }])
				const all = yield* until(
					call,
					id,
					(seen) => idles(seen).filter((e) => e.stop_reason.type === "end_turn").length >= 2,
					"second turn did not end",
				)
				expect(all.findLast((e) => e.type === "user.message")).toMatchObject({ traceparent })
				const second = yield* root(2)
				expect(second).toMatchObject({
					traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
					parentSpanId: "b7ad6b7169203331",
				})
				expect(second?.spanId).not.toBe(first?.spanId)
				expect(yield* root(1)).toEqual(first)
				expect(yield* root(2)).toEqual(second)
				const zero = `00-${"0".repeat(32)}-b7ad6b7169203331-01`
				expect((yield* send(call, id, [{ ...message("x"), traceparent: zero }])).status).toBe(400)
			}),
		)
	}, 30_000)

	it.each(["tool result", "scheduled message"] as const)(
		"answers a refused event with the receipt of the %s saved before it",
		async (first) => {
			await world((call) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					const toolResult = Effect.gen(function* () {
						yield* send(call, id, [message("custom")])
						const paused = yield* until(call, id, waiting(1), "no pause")
						return {
							id: "saved-first",
							type: "user.custom_tool_result",
							custom_tool_use_id: find(paused, "agent.custom_tool_use").id,
							content: [{ type: "text", text: "shipped" }],
						}
					})
					const scheduled = Effect.map(tomorrow, (scheduled_for) => ({
						id: "saved-first",
						...message("later"),
						scheduled_for,
					}))
					const saved = first === "tool result" ? yield* toolResult : yield* scheduled
					const events = [saved, { id: "refused-second", ...confirm("toolu_unknown", "allow") }]
					const refused = yield* send(call, id, events)
					expect(refused).toMatchObject({
						status: 409,
						body: { error: { type: "conflict_error" }, failed_index: 1 },
					})
					expect(refused.body).not.toHaveProperty("unconfirmed_index")
					const alone = yield* send(call, id, [saved])
					expect(alone.status).toBe(200)
					expect(refused.body.accepted).toEqual(alone.body.data)
					const again = yield* send(call, id, events)
					expect(again).toEqual({
						status: 409,
						body: { ...refused.body, request_id: expect.any(String) },
					})
				}),
			)
		},
		30_000,
	)

	it("answers an event whose saving is not confirmed with the receipts before it, and saves it once when the batch is sent again", async () => {
		let failing = true
		await world(
			(call) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					const at = yield* tomorrow
					const batch = call(
						"POST",
						`/v1/sessions/${id}/events`,
						{ events: [{ ...message("later"), scheduled_for: at }, message("now")] },
						{ "idempotency-key": "unconfirmed-batch" },
					)
					const unsure = yield* batch
					expect(unsure).toMatchObject({ status: 500, body: { unconfirmed_index: 1 } })
					expect(unsure.body.accepted).toMatchObject([
						{ type: "user.message", queued: true, scheduled_for: at },
					])
					expect(unsure.body).not.toHaveProperty("failed_index")
					expect(yield* batch).toEqual({
						status: 500,
						body: { ...unsure.body, request_id: expect.any(String) },
					})
					failing = false
					const saved = yield* batch
					expect(saved.status).toBe(200)
					expect(saved.body.data[0]).toEqual(unsure.body.accepted[0])
					expect(yield* batch).toEqual(saved)
					const all = yield* until(call, id, ended, "turn did not end")
					expect(all.filter((e) => e.type === "user.message")).toHaveLength(1)
				}),
			(make) =>
				Effect.gen(function* () {
					const runner = yield* SessionRunner
					return yield* make.pipe(
						Effect.provideService(SessionRunner, {
							...runner,
							sendUserMessage: (input) =>
								Effect.suspend(() =>
									failing
										? Effect.die(new Error("storage unavailable"))
										: runner.sendUserMessage(input),
								),
						}),
					)
				}),
		)
	}, 30_000)

	it.each<{ readonly blocks: ReadonlyArray<string> }>([
		{ blocks: ["shipped", "today"] },
		{ blocks: [] },
	])(
		"records the submitted tool result blocks $blocks and resumes with their text",
		async ({ blocks }) => {
			await world((call, _harness, apiFetch) =>
				Effect.gen(function* () {
					const id = yield* session(call)
					yield* send(call, id, [message("custom")])
					const paused = yield* until(call, id, waiting(1), "no pause")
					const use = find(paused, "agent.custom_tool_use")
					expect(use).toMatchObject({ name: "lookup_order", input: { order: 42 } })
					expect((yield* send(call, id, [confirm(use.tool_use_id, "allow")])).status).toBe(409)
					const content = blocks.map((text) => ({ type: "text" as const, text }))
					const result = {
						id: "tool-answer",
						type: "user.custom_tool_result" as const,
						custom_tool_use_id: use.id,
						content,
					}
					const answered = yield* send(call, id, [result])
					expect(answered.status).toBe(200)
					expect(answered.body.data).toEqual([
						{
							id: expect.stringContaining(`sevt_${id}_input_`),
							type: "user.custom_tool_result",
							processed_at: expect.any(String),
							custom_tool_use_id: use.tool_use_id,
							content,
						},
					])
					const services = yield* Effect.context<never>()
					const runWithApi = Effect.runPromiseWith(services)
					const sdkReplay = yield* Effect.promise(async () => {
						const sdk = new Checkfu({
							baseURL: "http://localhost",
							apiKey: TEST_API_KEY,
							maxRetries: 0,
							fetch: async (input, init) => {
								const request = new Request(input, init)
								const url = new URL(request.url)
								return runWithApi(
									sendRequest(apiFetch, {
										method: request.method,
										path: url.pathname + url.search,
										headers: Object.fromEntries(request.headers),
										rawBody: await request.text(),
									}),
								)
							},
						})
						try {
							return await sdk.sessions.events.send(id, { events: [result] })
						} finally {
							await sdk.close()
						}
					})
					expect(sdkReplay.data).toEqual(answered.body.data)
					const all = yield* until(call, id, ended, "turn did not end")
					expect(find(all, "user.custom_tool_result")).toMatchObject({
						id: answered.body.data[0].id,
						processed_at: answered.body.data[0].processed_at,
						content,
					})
					const replay = yield* send(call, id, [result])
					expect(replay.status).toBe(200)
					expect(replay.body).toEqual(answered.body)
					const changed = yield* send(call, id, [
						{ ...result, content: [{ type: "text", text: blocks.join("\n") }] },
					])
					expect(changed.status).toBe(409)
					expect(lastMessage(all)).toBe(`saw ok:${blocks.join("\n")}`)
					expect(all.filter((e) => e.type === "agent.custom_tool_use")).toHaveLength(1)
					expect(all.filter((e) => e.type === "user.custom_tool_result")).toHaveLength(1)
				}),
			)
		},
		30_000,
	)

	it("publishes arguments larger than an ordinary call's whole", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("big")])
				const paused = yield* until(call, id, waiting(1), "no pause")
				const use = find(paused, "agent.custom_tool_use")
				expect(use.input).toEqual({ order: 1, note: BIG })
				expect(use.truncated).toBeUndefined()
			}),
		)
	}, 30_000)

	it("keeps a call Pi refuses as invalid an ordinary failed call that nobody answers", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				yield* send(call, id, [message("invalid")])
				const all = yield* until(call, id, ended, "turn did not end")
				expect(waiting(1)(all)).toBe(false)
				expect(all.some((e) => e.type === "agent.custom_tool_use")).toBe(false)
				expect(find(all, "agent.tool_result")).toMatchObject({ is_error: true })
				expect(lastMessage(all)).toMatch(/^saw error:/u)
			}),
		)
	}, 30_000)

	it("refuses tool declarations Pi could not use", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const create = (tools: ReadonlyArray<unknown>) =>
					call("POST", "/v1/agents", {
						name: "Operator",
						model: "gpt-4o-mini",
						mcp_servers: [DOCS],
						tools,
					})
				const remote = yield* create([
					{
						...LOOKUP,
						input_schema: { type: "object", properties: { a: { $ref: "#/$defs/missing" } } },
					},
				])
				expect(remote.status).toBe(400)
				expect(remote.body.error.message).toContain("#/$defs/missing")
				const local = yield* create([
					{
						...LOOKUP,
						input_schema: {
							type: "object",
							$defs: { order: { type: "integer" } },
							properties: { order: { $ref: "#/$defs/order" } },
						},
					},
				])
				expect(local.status).toBe(201)
				expect(
					(yield* create([{ type: "mcp_toolset", mcp_server_name: "elsewhere" }])).status,
				).toBe(400)
				expect((yield* create([{ ...LOOKUP, name: "read" }])).status).toBe(400)
				expect((yield* create([LOOKUP, LOOKUP])).status).toBe(400)
				for (const names of [["find-item", "find_item"], ["tool-search"], ["mcp-_docs__find"]]) {
					const clash = yield* create(names.map((name) => ({ ...LOOKUP, name })))
					expect(clash.status).toBe(400)
					expect(clash.body.error.message).toContain("a script would call it")
				}
				for (const a of [
					{ $ref: "#/$defs/%E0%A4%A" },
					{ type: "string", pattern: "(" },
					{ type: "bogus" },
				]) {
					const unusable = yield* create([
						{ ...LOOKUP, input_schema: { type: "object", properties: { a } } },
					])
					expect(unusable.status).toBe(400)
					expect(unusable.body.error.message).toContain(
						'"lookup_order" cannot be declared: its input_schema is not usable',
					)
				}
				const literal = yield* create([
					{
						...LOOKUP,
						input_schema: {
							type: "object",
							properties: {
								a: {
									type: "object",
									examples: [{ $ref: "#/nowhere" }],
									default: { $ref: "elsewhere" },
									enum: [{ $ref: "#/$defs/none" }],
								},
								b: { const: { $ref: "#/$defs/none" } },
							},
						},
					},
				])
				expect(literal.status).toBe(201)
			}),
		)
	}, 30_000)

	it("tells users of an older CLI how to recover when agent creation sends a harness", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const result = yield* call("POST", "/v1/agents", {
					name: "Researcher",
					harness: "pi",
					model: "gpt-4o-mini",
				})
				expect(result.status).toBe(400)
				expect(result.body).toMatchObject({
					error: {
						message: expect.stringContaining("bun run checkfu"),
					},
				})
			}),
		)
	})

	it("keys agent creation by its canonical tool schema", async () => {
		const fingerprints: Array<string | undefined> = []
		await world(
			(call) =>
				Effect.gen(function* () {
					const key = { "idempotency-key": "agent-default-1" }
					const named = { name: "Researcher", model: "anthropic/claude-sonnet-5-5" }
					const created = yield* call("POST", "/v1/agents", named, key)
					expect(created.status).toBe(201)
					const empty = yield* call("POST", "/v1/agents", { ...named, tools: [] }, key)
					expect([empty.status, empty.body]).toEqual([created.status, created.body])
					expect(fingerprints).toHaveLength(2)
					expect(new Set(fingerprints).size).toBe(1)
					const differentModel = yield* call(
						"POST",
						"/v1/agents",
						{ ...named, model: "gpt-4o-mini" },
						key,
					)
					expect(differentModel.status).toBe(409)

					const other = { "idempotency-key": "ordered-1" }
					const withTool = (input_schema: unknown) =>
						call("POST", "/v1/agents", { ...named, tools: [{ ...LOOKUP, input_schema }] }, other)
					const first = yield* withTool({
						type: "object",
						properties: { order: { type: "integer", minimum: 1 } },
						required: ["order"],
					})
					expect(first.status).toBe(201)
					const reordered = yield* withTool({
						required: ["order"],
						properties: { order: { minimum: 1, type: "integer" } },
						type: "object",
					})
					expect([reordered.status, reordered.body]).toEqual([first.status, first.body])
					const different = yield* withTool({ type: "object", properties: {} })
					expect(different.status).toBe(409)
				}),
			(make) =>
				Effect.gen(function* () {
					const real = yield* TenantClient
					return yield* make.pipe(
						Effect.provideService(TenantClient, {
							...real,
							forTenant: (tenantId) => {
								const stub = real.forTenant(tenantId)
								return {
									...stub,
									createAgentV2: (input) => {
										if (fingerprints.length < 3) {
											fingerprints.push(input.idempotency_fingerprint)
										}
										return stub.createAgentV2(input)
									},
								}
							},
						}),
					)
				}),
		)
	}, 30_000)

	it("holds an update to the agent at the version it names, whatever commits beside it", async () => {
		const OTHER = { type: "url", name: "other", url: "https://other.example/mcp" }
		const docsToolset = { type: "mcp_toolset", mcp_server_name: "docs" }
		let beside: Effect.Effect<void> = Effect.void
		await world(
			(call) =>
				Effect.gen(function* () {
					const tenants = yield* TenantClient
					const tenant = tenants.forTenant(DEFAULT_WORKSPACE_ID)
					const created = yield* call("POST", "/v1/agents", {
						name: "Operator",
						model: "gpt-4o-mini",
						mcp_servers: [DOCS],
					})
					const id = AgentId.make(created.body.id)
					const baseUpdate = {
						id,
						name: "Operator",
						harness: "pi",
						replies_only: false,
						model_id: "gpt-4o-mini",
						provider_credential_id: "",
						model_effort: "",
						has_system: false,
						system: "",
						has_description: false,
						description: "",
						tools: "[]",
						skills: "[]",
						skill_history: "[]",
						subagents: "",
						metadata_json: "{}",
					} as const
					const dropDocs = (expected_version: number) =>
						tenant
							.updateAgentV2({
								...baseUpdate,
								expected_version,
								version_id: `aver_beside_${expected_version}`,
								mcp_servers: encodeMcpServers([OTHER as never]) ?? "[]",
							})
							.pipe(Effect.asVoid)

					beside = dropDocs(1)
					const ahead = yield* call("POST", `/v1/agents/${id}`, {
						version: 2,
						tools: [docsToolset],
					})
					expect(ahead.status).toBe(409)
					const now = yield* call("GET", `/v1/agents/${id}`)
					expect([now.body.version, now.body.tools]).toEqual([2, []])

					beside = tenant
						.updateAgentV2({
							...baseUpdate,
							expected_version: 2,
							version_id: "aver_beside_2",
							mcp_servers: encodeMcpServers([DOCS as never]) ?? "[]",
						})
						.pipe(Effect.asVoid)
					const left = yield* call("POST", `/v1/agents/${id}`, {
						version: 2,
						tools: [{ type: "mcp_toolset", mcp_server_name: "other" }],
					})
					expect(left.status).toBe(409)
					const after = yield* call("GET", `/v1/agents/${id}`)
					expect([after.body.version, after.body.tools]).toEqual([3, []])
				}),
			(make) =>
				Effect.gen(function* () {
					const real = yield* TenantClient
					return yield* make.pipe(
						Effect.provideService(TenantClient, {
							...real,
							forTenant: (tenantId) => {
								const stub = real.forTenant(tenantId)
								return {
									...stub,
									getAgentV2: (id) =>
										Effect.tap(stub.getAgentV2(id), () => {
											const commit = beside
											beside = Effect.void
											return commit
										}),
								}
							},
						}),
					)
				}),
		)
	}, 30_000)

	it("has no command text for tools that together are more than an agent keeps", () => {
		const many = Array.from({ length: 64 }, (_, index) => ({
			type: "custom" as const,
			name: `lookup_${index}`,
			description: "d".repeat(4096),
			input_schema: {
				type: "object",
				properties: { note: { type: "string", description: "x".repeat(16_000) } },
			},
		}))
		expect(encodeAgentTools(many)).toBeUndefined()
		expect(encodeAgentTools(many.slice(0, 2))).toBe(JSON.stringify(many.slice(0, 2)))
	})

	it("changes only what an update names, held to the agent as the caller saw it", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const OTHER = { type: "url", name: "other", url: "https://other.example/mcp" }
				const toolset = { type: "mcp_toolset", mcp_server_name: "docs" }
				const created = yield* call("POST", "/v1/agents", {
					name: "Operator",
					model: "gpt-4o-mini",
					mcp_servers: [DOCS],
					tools: [toolset, LOOKUP],
				})
				expect(created.status).toBe(201)
				const id = created.body.id as string
				const update = (
					version: number,
					changes: {
						readonly mcp_servers?: ReadonlyArray<unknown>
						readonly tools?: ReadonlyArray<unknown>
					},
				) => call("POST", `/v1/agents/${id}`, { version, ...changes })

				const added = yield* update(1, { mcp_servers: [DOCS, OTHER] })
				expect(added.status).toBe(200)
				expect(added.body.version).toBe(2)
				expect(added.body.tools).toEqual(created.body.tools)

				const orphaned = yield* update(2, { mcp_servers: [OTHER] })
				expect(orphaned.status).toBe(400)
				expect(orphaned.body.error.message).toContain('"docs"')

				const elsewhere = yield* update(2, {
					tools: [{ type: "mcp_toolset", mcp_server_name: "elsewhere" }],
				})
				expect(elsewhere.status).toBe(400)
				const onlyCustom = yield* update(2, { tools: [LOOKUP] })
				expect(onlyCustom.status).toBe(200)
				expect(onlyCustom.body.version).toBe(3)
				expect(onlyCustom.body.mcp_servers).toEqual(added.body.mcp_servers)

				const stale = yield* update(1, { mcp_servers: [OTHER] })
				expect(stale.status).toBe(409)
				const staleTools = yield* update(1, {
					tools: [{ type: "mcp_toolset", mcp_server_name: "elsewhere" }],
				})
				expect(staleTools.status).toBe(409)
			}),
		)
	}, 30_000)

	it("refuses an answer whose call id no call could have", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const id = yield* session(call)
				const long = "x".repeat(4096)
				expect((yield* send(call, id, [confirm(long, "allow")])).status).toBe(400)
				expect(
					(yield* send(call, id, [
						{
							type: "user.custom_tool_result",
							custom_tool_use_id: long,
							content: [{ type: "text", text: "late" }],
						},
					])).status,
				).toBe(400)
			}),
		)
	}, 30_000)

	it("preserves subagents when changing a Session's model", async () => {
		await world((call, harness) =>
			Effect.gen(function* () {
				const env = yield* call("POST", "/v1/environments", { name: "Env" })
				const coordinator = yield* call("POST", "/v1/agents", {
					name: "Coordinator",
					model: "gpt-4o-mini",
					subagents: { max_concurrent: 2 },
				})
				expect(coordinator.status).toBe(201)
				expect(coordinator.body.subagents).toEqual({ max_concurrent: 2 })
				const created = yield* call("POST", "/v1/sessions", {
					agent: coordinator.body.id,
					environment_id: env.body.id,
				})
				expect(created.status).toBe(201)
				const id = created.body.id as string
				const selected = yield* call("POST", `/v1/sessions/${id}/runtime`, {
					model: "gpt-4o",
				})
				expect(selected).toMatchObject({
					status: 200,
					body: { runtime: { model: { id: "gpt-4o" } } },
				})
				const current = yield* call("GET", `/v1/sessions/${id}`)
				expect(current.status).toBe(200)
				expect(current.body.runtime).toEqual(selected.body.runtime)
				expect(current.body.agent).toEqual(created.body.agent)
				yield* send(call, id, [message("hello")])
				yield* until(call, id, ended, "turn did not end")
				expect(harness.requests.at(-1)).toMatchObject({
					modelId: "gpt-4o",
					subagents: { maxConcurrent: 2 },
				})
			}),
		)
	}, 30_000)

	it("gives a subagent session's turns no subagents of their own, while its parent's turns keep them", async () => {
		await world((call, harness) =>
			Effect.gen(function* () {
				const lead = yield* call("POST", "/v1/agents", {
					name: "Lead",
					model: "gpt-4o-mini",
					subagents: { max_concurrent: 2 },
				})
				const env = yield* call("POST", "/v1/environments", { name: "Env" })
				const parent = yield* call("POST", "/v1/sessions", {
					agent: lead.body.id,
					environment_id: env.body.id,
				})
				const parentId = parent.body.id as string
				yield* send(call, parentId, [message("hello")])
				yield* until(call, parentId, ended, "parent turn did not end")
				expect(harness.requests.at(-1)?.subagents).toEqual({ maxConcurrent: 2 })

				const childId = SessionId.make("sess_subagentchildnest")
				yield* (yield* SessionRunner)
					.openSession({
						session_id: childId,
						workspace_id: DEFAULT_WORKSPACE_ID,
						agent_id: lead.body.id as string,
						agent_version: 1,
						environment_id: env.body.id as string,
						harness: "pi",
						model: "gpt-4o-mini",
						agent_default_model_spend_limit_micro_usd: null,
						title: null,
						metadata_json: JSON.stringify({ parent_session_id: parentId }),
						resources: [],
						mcp_server_credentials: [],
						machine_credentials: [],
						vault_ids: [],
						parent_session_id: parentId,
					})
					.pipe(Effect.orDie)
				yield* send(call, childId, [message("child task")])
				yield* until(call, childId, ended, "child turn did not end")
				expect(harness.requests.at(-1)?.subagents).toBeUndefined()
			}),
		)
	}, 30_000)

	it("checks listed subagents and pins their versions", async () => {
		await world((call, harness) =>
			Effect.gen(function* () {
				const toolset = { type: "agent_toolset", configs: [{ name: "bash", enabled: false }] }
				const researcher = yield* call("POST", "/v1/agents", {
					name: "Researcher",
					description: "Finds things",
					system: "Research carefully.",
					model: { id: "gpt-4o-mini", effort: "high" },
					tools: [toolset],
				})
				expect(researcher.status).toBe(201)
				const connected = yield* call("POST", "/v1/agents", {
					name: "Connected",
					model: "gpt-4o-mini",
					mcp_servers: [DOCS],
				})
				expect(
					(yield* call("POST", "/v1/agents", {
						name: "Lead of connected",
						model: "gpt-4o-mini",
						subagents: { max_concurrent: 1, agents: [{ agent_id: connected.body.id }] },
					})).status,
				).toBe(201)
				const answered = yield* call("POST", "/v1/agents", {
					name: "Answered",
					model: "gpt-4o-mini",
					tools: [LOOKUP],
				})
				const quiet = yield* call("POST", "/v1/agents", {
					name: "Quiet",
					model: "gpt-4o-mini",
					replies_only: true,
				})
				interface Body {
					readonly model?: string
					readonly replies_only?: boolean
					readonly tools?: ReadonlyArray<unknown>
					readonly subagents?: {
						readonly max_concurrent?: number
						readonly agents?: ReadonlyArray<{ readonly agent_id: string }>
					}
				}
				const create = (body: Body) =>
					call("POST", "/v1/agents", { name: "Lead", model: "gpt-4o-mini", ...body })
				const refused = (body: Body, text: string) =>
					Effect.gen(function* () {
						const result = yield* create(body)
						expect(result.status).toBe(400)
						expect(JSON.stringify(result.body)).toContain(text)
					})
				yield* refused({ replies_only: true, subagents: { max_concurrent: 1 } }, "replies_only")
				yield* refused(
					{ subagents: { max_concurrent: 1, agents: [{ agent_id: answered.body.id }] } },
					"custom tool with no url",
				)
				yield* refused(
					{ subagents: { max_concurrent: 1, agents: [{ agent_id: quiet.body.id }] } },
					"replies_only",
				)
				yield* refused(
					{ subagents: { max_concurrent: 1, agents: [{ agent_id: "agent_missing" }] } },
					"not an active agent",
				)
				yield* refused({ subagents: { max_concurrent: 9 } }, "max_concurrent")
				const defaulted = yield* create({ subagents: {} })
				expect(defaulted.status).toBe(201)
				expect(defaulted.body.subagents).toEqual({ max_concurrent: 4 })
				yield* refused({ tools: [{ ...LOOKUP, name: "subagent" }] }, "taken by a built-in tool")

				const lead = yield* create({
					subagents: { max_concurrent: 3, agents: [{ agent_id: researcher.body.id }] },
				})
				expect(lead.status).toBe(201)
				expect(lead.body.subagents).toEqual({
					max_concurrent: 3,
					agents: [{ agent_id: researcher.body.id, version: 1 }],
				})
				const renamed = yield* call("POST", `/v1/agents/${researcher.body.id}`, {
					name: "Renamed",
				})
				expect(renamed.body.version).toBe(2)

				const env = yield* call("POST", "/v1/environments", { name: "Env" })
				const created = yield* call("POST", "/v1/sessions", {
					agent: lead.body.id,
					environment_id: env.body.id,
				})
				yield* send(call, created.body.id, [message("hello")])
				yield* until(call, created.body.id, ended, "turn did not end")
				// The roster names the listed agents; each runs its own model when subagent_start starts it.
				expect(harness.requests.at(-1)?.subagents).toEqual({
					maxConcurrent: 3,
					agents: [{ name: "Researcher", description: "Finds things" }],
				})

				const off = yield* call("POST", `/v1/agents/${lead.body.id}`, { subagents: null })
				expect(off.status).toBe(200)
				expect(off.body.subagents).toBeNull()
				const moved = yield* call("POST", `/v1/agents/${lead.body.id}`, {
					subagents: { max_concurrent: 1 },
				})
				expect(moved.body.subagents).toEqual({ max_concurrent: 1 })
			}),
		)
	}, 30_000)

	it("takes an archived agent out of use as a listed subagent: new sessions and parent edits are refused", async () => {
		await world((call) =>
			Effect.gen(function* () {
				const helper = yield* call("POST", "/v1/agents", { name: "Helper", model: "gpt-4o-mini" })
				const lead = yield* call("POST", "/v1/agents", {
					name: "Lead",
					model: "gpt-4o-mini",
					subagents: { max_concurrent: 1, agents: [{ agent_id: helper.body.id }] },
				})
				expect(lead.status).toBe(201)
				const env = yield* call("POST", "/v1/environments", { name: "Env" })
				const before = yield* call("POST", "/v1/sessions", {
					agent: lead.body.id,
					environment_id: env.body.id,
				})
				expect(before.status).toBe(201)
				expect((yield* call("POST", `/v1/agents/${helper.body.id}/archive`)).status).toBe(200)

				const session = yield* call("POST", "/v1/sessions", {
					agent: lead.body.id,
					environment_id: env.body.id,
				})
				expect(session.status).toBe(409)
				expect(session.body).toMatchObject({
					error: {
						code: "resource_archived",
						message: `Subagent ${helper.body.id} is archived. Edit agent ${lead.body.id} to drop it from its subagents.`,
					},
				})
				const edited = yield* call("POST", `/v1/agents/${lead.body.id}`, { description: "edit" })
				expect(edited.status).toBe(400)
				expect(JSON.stringify(edited.body)).toContain(
					`Subagent ${helper.body.id} is not an active agent.`,
				)
				const dropped = yield* call("POST", `/v1/agents/${lead.body.id}`, {
					description: "edit",
					subagents: { max_concurrent: 1 },
				})
				expect(dropped.status).toBe(200)
				expect(
					(yield* call("POST", "/v1/sessions", {
						agent: lead.body.id,
						environment_id: env.body.id,
					})).status,
				).toBe(201)
				expect((yield* call("GET", `/v1/sessions/${before.body.id}`)).status).toBe(200)
			}),
		)
	}, 30_000)

	it("lets a listed subagent use another credential of the session model's provider: it runs as a session of its own", async () => {
		const credential = "pcrd_" + "a".repeat(32)
		const unused = () => Effect.die("unused")
		await world(
			(call) =>
				Effect.gen(function* () {
					const helper = yield* call("POST", "/v1/agents", {
						name: "Helper",
						model: { id: "gpt-4o-mini", provider_credential_id: credential },
					})
					expect(helper.status).toBe(201)
					const lead = yield* call("POST", "/v1/agents", {
						name: "Lead",
						model: "claude-sonnet-4-6",
						subagents: { max_concurrent: 1, agents: [{ agent_id: helper.body.id }] },
					})
					expect(lead.status).toBe(201)
					const env = yield* call("POST", "/v1/environments", { name: "Env" })
					const create = (model: string) =>
						call("POST", "/v1/sessions", {
							agent: { type: "agent", id: lead.body.id, overrides: { model } },
							environment_id: env.body.id,
						})
					expect((yield* create("gpt-4o-mini")).status).toBe(201)
					expect((yield* create("claude-sonnet-4-6")).status).toBe(201)
				}),
			(make) =>
				make.pipe(
					Effect.provideService(ProviderCredentialRegistry, {
						listProviderCredentials: () =>
							Effect.succeed({
								data: [
									{
										id: ProviderCredentialId.make(credential),
										type: "provider_credential" as const,
										provider: "openai" as const,
										display_name: "Helper key",
										source: "curated" as const,
										base_url: null,
										format: null,
										metadata: {},
										created_at: "2026-12-05T00:00:00Z",
										updated_at: "2026-12-05T00:00:00Z",
									},
								],
								next_page: null,
							}),
						getProviderCredential: (id) =>
							Effect.succeed({
								id,
								type: "provider_credential" as const,
								provider: "openai" as const,
								display_name: "Helper key",
								source: "curated" as const,
								base_url: null,
								format: null,
								metadata: {},
								created_at: "2026-12-05T00:00:00Z",
								updated_at: "2026-12-05T00:00:00Z",
							}),
						createProviderCredential: unused,
						updateProviderCredential: unused,
						listProviderModels: unused,
						deleteProviderCredential: unused,
						eraseProviderCredentials: unused,
						dispatchJudgment: unused,
					}),
				),
		)
	}, 30_000)
})
