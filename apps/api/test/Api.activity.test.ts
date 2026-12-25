import type { ToolCall } from "@earendil-works/pi-ai"
import { expect, it } from "@effect/vitest"
import type { ActivityToolCall } from "@checkfu/sdk/Api"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import {
	AUTH_HEADERS,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

interface Ev {
	readonly id: string
	readonly type: string
	readonly stop_reason?: { readonly type: string; readonly event_ids?: ReadonlyArray<string> }
}
interface Activity {
	readonly data: ReadonlyArray<typeof ActivityToolCall.Encoded>
	readonly next_page: string | null
}

const toolCall = (id: string, name: string, args: ToolCall["arguments"]): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
})

it.live(
	"lists each tool call of the settled runs with who it was for, its permission, answer and outcome, and records the request",
	() => {
		const { layer, closeAll } = makePiDurableTestLayer(
			async (model, context) => {
				const text = extractLastUserText(context)
				const reply = makeAssistantReply(model, null, "Done", 1, 1)
				const start = context.messages.findLastIndex(({ role }) => role === "user")
				if (context.messages.slice(start).some(({ role }) => role === "toolResult")) {
					return reply
				}
				const calls = {
					deploy: [
						toolCall("c1", "mcp__docs__deploy", { target: "x".repeat(3000) }),
						toolCall("c2", "mcp__docs__deploy", { target: "b" }),
					],
					search: [toolCall("c1", "mcp__docs__search", { query: "q" })],
				}[text]
				return calls === undefined
					? reply
					: { ...reply, content: calls, stopReason: "toolUse" as const }
			},
			{
				mcpTools: [
					{ server: "docs", name: "deploy", run: () => "deployed" },
					{ server: "docs", name: "search", readOnly: true, run: () => "found" },
				],
			},
		)
		return Effect.gen(function* () {
			const { fetch } = yield* makeApiHandler
			const call = <A>(method: string, path: string, body?: unknown) =>
				Effect.gen(function* () {
					const response = yield* sendRequest(fetch, {
						method,
						path,
						headers: AUTH_HEADERS,
						...(body === undefined ? {} : { body }),
					})
					return {
						status: response.status,
						body: (yield* Effect.promise(() => response.json())) as A,
					}
				})
			const agent = yield* call<{ readonly id: string }>("POST", "/v1/agents", {
				name: "Operator",
				model: "gpt-4o-mini",
				mcp_servers: [{ type: "url", name: "docs", url: "https://docs.mcp.example/mcp" }],
			})
			const environment = yield* call<{ readonly id: string }>("POST", "/v1/environments", {
				name: "Env",
			})
			const open = Effect.map(
				call<{ readonly id: string }>("POST", "/v1/sessions", {
					agent: agent.body.id,
					environment_id: environment.body.id,
				}),
				({ body }) => body.id,
			)
			const send = (id: string, events: ReadonlyArray<unknown>) =>
				Effect.map(call("POST", `/v1/sessions/${id}/events`, { events }), ({ status }) =>
					expect(status).toBe(200),
				)
			const idle = (id: string, reason: string) =>
				Effect.gen(function* () {
					const stopped = (events: ReadonlyArray<Ev>) =>
						events.findLast(({ stop_reason }) => stop_reason?.type === reason)
					const events = yield* call<{ readonly data: ReadonlyArray<Ev> }>(
						"GET",
						`/v1/sessions/${id}/events?limit=100`,
					).pipe(
						Effect.map(({ body }) => body.data),
						Effect.repeat({
							schedule: Schedule.spaced("20 millis"),
							times: 500,
							until: (all) => stopped(all) !== undefined,
						}),
					)
					const ids = stopped(events)?.stop_reason?.event_ids ?? []
					yield* (yield* SessionClient).forSession(id).flushTenantOutbox()
					return ids
				})
			const message = (text: string, actor?: string) => ({
				type: "user.message",
				content: [{ type: "text", text }],
				...(actor === undefined ? {} : { actor }),
			})

			const first = yield* open
			yield* send(first, [message("deploy", "alice")])
			const asked = yield* idle(first, "requires_action")
			expect(asked).toHaveLength(2)
			const answer = (tool_use_id: string | undefined, result: "allow" | "deny") => ({
				type: "user.tool_confirmation",
				tool_use_id,
				result,
				actor: "alice",
			})
			yield* send(first, [answer(asked[0], "allow"), answer(asked[1], "deny")])
			yield* idle(first, "end_turn")
			const second = yield* open
			yield* send(second, [message("search")])
			yield* idle(second, "end_turn")

			const now = yield* Clock.currentTimeMillis
			const at = (days: number) => new Date(now + days * 86_400_000).toISOString()
			const window = `from=${at(-1)}&to=${at(1)}`
			const list = (query: string) => call<Activity>("GET", `/v1/activity?${query}`)

			const all = yield* list(window)
			expect(all.status).toBe(200)
			expect(all.body.next_page).toBeNull()
			expect((yield* list("")).body.data).toEqual(all.body.data)
			expect(all.body.data).toMatchObject([
				{
					type: "tool_call",
					session_id: second,
					run_id: `srun_${second}_1`,
					agent_id: agent.body.id,
					agent_version: 1,
					actor: null,
					name: "search",
					mcp_server_name: "docs",
					permission: "allow",
					approved: null,
					approved_by: null,
					is_error: false,
				},
				{
					id: asked[0],
					session_id: first,
					actor: "alice",
					name: "deploy",
					permission: "ask",
					approved: true,
					approved_by: "alice",
					is_error: false,
				},
				{ id: asked[1], name: "deploy", permission: "ask", approved: false, is_error: true },
			])
			expect(all.body.data.some((item) => "input" in item)).toBe(false)

			const inputs = yield* list(`${window}&session_id=${first}&include=inputs`)
			expect(inputs.body.data.map(({ input }) => input?.length)).toEqual([2000, 14])
			expect((yield* list(`${window}&actor=alice`)).body.data).toHaveLength(2)
			expect((yield* list(`from=${at(-3)}&to=${at(-2)}`)).body.data).toEqual([])
			expect((yield* list(`from=${at(-20)}&to=${at(12)}`)).status).toBe(400)
			expect((yield* list(`from=${at(1)}&to=${at(-1)}`)).status).toBe(400)
			expect((yield* list(`${window}&page=nonsense`)).status).toBe(400)

			const audit = yield* call<{ readonly data: ReadonlyArray<{ readonly detail: unknown }> }>(
				"GET",
				"/v1/audit?action=activity.listed",
			)
			expect(audit.body.data).toHaveLength(4)
			expect(audit.body.data[2]?.detail).toMatchObject({ session_id: first, inputs: true })
		}).pipe(Effect.scoped, Effect.provide(layer), Effect.ensuring(Effect.promise(closeAll)))
	},
	60_000,
)
