import type { Api, AssistantMessage, Model, TranscriptContext } from "@earendil-works/pi-ai"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { NOT_RECORDED } from "@checkfu/pi/session-protocol"
import { DEFAULT_WORKSPACE_ID } from "@checkfu/sdk/Schemas"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Ev {
	readonly type: string
	readonly name?: string
	readonly is_error?: boolean
	readonly stop_reason?: { readonly type: string }
	readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>
}

const lastUserText = (context: TranscriptContext): string => {
	const user = context.messages.findLast((message) => message.role === "user")
	if (user === undefined) {
		return ""
	}
	return typeof user.content === "string"
		? user.content
		: user.content.map((part) => (part.type === "text" ? part.text : "")).join("")
}

const resultsSinceUser = (context: TranscriptContext): ReadonlyArray<string> =>
	context.messages
		.slice(context.messages.findLastIndex((message) => message.role === "user") + 1)
		.flatMap((message) =>
			message.role === "toolResult"
				? [
						`${message.isError ? "error" : "ok"}:${message.content
							.map((part) => (part.type === "text" ? part.text : ""))
							.join("")}`,
					]
				: [],
		)

it("replays a recorded turn on a fork: each call the turn made gets its recorded result, a new call gets an error, and no tool runs", async () => {
	const ran: Array<string> = []
	const targets = { value: ["prod"] }
	const { layer, closeAll } = makePiDurableTestLayer(
		(model: Model<Api>, context: TranscriptContext) => {
			const results = resultsSinceUser(context)
			if (results.length > 0 || lastUserText(context) !== "deploy") {
				return Promise.resolve(
					makeAssistantReply(model, null, `saw ${results.join(" | ") || "nothing"}`, 3, 2),
				)
			}
			const deploying: AssistantMessage = {
				...makeAssistantReply(model, null, "", 3, 2),
				content: targets.value.map((target, index) => ({
					type: "toolCall" as const,
					id: `call-${index}`,
					name: "mcp__docs__deploy",
					arguments: { target },
				})),
				stopReason: "toolUse",
			}
			return Promise.resolve(deploying)
		},
		{
			mcpTools: [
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
			],
		},
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				const call = (method: "GET" | "POST", path: string, body?: unknown) =>
					Effect.gen(function* () {
						const res = yield* sendRequest(apiFetch, {
							method,
							path,
							headers: AUTH_HEADERS,
							...(body === undefined ? {} : { body }),
						})
						return { status: res.status, body: yield* Effect.promise(() => res.json()) }
					})
				const events = (id: string) =>
					Effect.map(
						call("GET", `/v1/sessions/${id}/events?limit=100`),
						({ body }) => body.data as ReadonlyArray<Ev>,
					)
				const ended = (count: number) => (all: ReadonlyArray<Ev>) =>
					all.filter((e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn")
						.length >= count
				const until = (id: string, done: (all: ReadonlyArray<Ev>) => boolean) =>
					events(id).pipe(
						Effect.repeat({ schedule: Schedule.spaced("10 millis"), times: 500, until: done }),
					)
				const lastMessage = (all: ReadonlyArray<Ev>) =>
					all.findLast((e) => e.type === "agent.message")?.content?.[0]?.text

				const agent = yield* call("POST", "/v1/agents", {
					name: "Operator",
					model: "gpt-4o-mini",
					mcp_servers: [{ type: "url", name: "docs", url: "https://docs.mcp.example/mcp" }],
					tools: [
						{
							type: "mcp_toolset",
							mcp_server_name: "docs",
							configs: [{ name: "deploy", permission_policy: { type: "always_allow" } }],
						},
					],
				})
				const env = yield* call("POST", "/v1/environments", { name: "Env" })
				const session = yield* call("POST", "/v1/sessions", {
					agent: agent.body.id,
					environment_id: env.body.id,
				})
				const id = session.body.id as string
				const message = (text: string) => ({
					events: [{ type: "user.message", content: [{ type: "text", text }] }],
				})
				yield* call("POST", `/v1/sessions/${id}/events`, message("hello"))
				yield* until(id, ended(1))
				yield* call("POST", `/v1/sessions/${id}/events`, message("deploy"))
				const recorded = yield* until(id, ended(2))
				expect(lastMessage(recorded)).toBe("saw ok:deployed prod")
				expect(ran).toEqual(["prod"])

				expect((yield* call("POST", `/v1/sessions/${id}/replay`, { turn: 9 })).status).toBe(404)
				targets.value = ["prod", "stage"]
				const replay = yield* call("POST", `/v1/sessions/${id}/replay`, { turn: 2 })
				expect(replay.status).toBe(201)
				expect(replay.body.metadata).toMatchObject({
					replay_of_session_id: id,
					replay_of_turn: "2",
				})
				const fork = replay.body.id as string
				const replayed = yield* until(fork, ended(2))
				expect(ended(3)(replayed)).toBe(false)
				expect(lastMessage(replayed)).toBe(`saw ok:deployed prod | error:${NOT_RECORDED}`)
				expect(
					replayed
						.filter((e) => e.type === "agent.mcp_tool_result")
						.map((e) => e.is_error === true),
				).toEqual([false, true])
				expect(ran).toEqual(["prod"])
				expect(lastMessage(yield* events(id))).toBe("saw ok:deployed prod")

				const sessions = Effect.map(
					call("GET", "/v1/sessions"),
					({ body }) => (body.data as ReadonlyArray<unknown>).length,
				)
				const before = yield* sessions
				const paused = yield* call("POST", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`, {
					admission: { new_work: "paused" },
				})
				expect(paused.status).toBe(200)
				expect(yield* call("POST", `/v1/sessions/${id}/replay`, { turn: 2 })).toMatchObject({
					status: 409,
					body: { error: { code: "workspace_paused" } },
				})
				expect(yield* sessions).toBe(before)
			}).pipe(Effect.scoped, Effect.provide(layer)),
		)
	} finally {
		await closeAll()
	}
}, 30_000)
