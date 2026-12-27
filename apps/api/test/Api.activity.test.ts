import type { ToolCall } from "@earendil-works/pi-ai"
import { expect, it } from "@effect/vitest"
import type { ActivityToolCall } from "@checkfu/sdk/Api"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import type { Json } from "effect/Schema"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import { makeApiHandler } from "../src/Http/Router.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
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
	readonly unreadable_calls: number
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
		let large = ""
		const { layer, closeAll, sessionClient } = makePiDurableTestLayer(
			async (model, context) => {
				const text = extractLastUserText(context)
				const reply = makeAssistantReply(model, null, "Done", 1, 1)
				const start = context.messages.findLastIndex(({ role }) => role === "user")
				if (context.messages.slice(start).some(({ role }) => role === "toolResult")) {
					return reply
				}
				if (text === "large") {
					await sessionClient.storeFor(large).appendEvent({
						eventId: "old_shape",
						turn: 1,
						type: "agent.custom_tool_use",
						payload: {
							type: "agent.custom_tool_use",
							tool_use_id: "tu_old",
							name: "lookup",
							input: "no longer a JSON object",
						},
					})
				}
				const calls = {
					deploy: [
						toolCall("c1", "mcp__docs__deploy", { target: "x".repeat(3000) }),
						toolCall("c2", "mcp__docs__deploy", { target: "b".repeat(1988) + "😀" }),
					],
					search: [toolCall("c1", "mcp__docs__search", { query: "q" })],
					large: [1, 2, 3, 4, 5].map((n) =>
						toolCall(`c${n}`, "mcp__docs__search", { query: `q${n}` }),
					),
				}[text]
				return calls === undefined
					? reply
					: { ...reply, content: calls, stopReason: "toolUse" as const }
			},
			{
				mcpTools: [
					{ server: "docs", name: "deploy", run: () => "deployed" },
					{ server: "docs", name: "search", run: () => "found" },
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
				tools: [
					{
						type: "mcp_toolset",
						mcp_server_name: "docs",
						configs: [{ name: "search", permission_policy: { type: "always_allow" } }],
					},
				],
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
			expect(inputs.body.data.map(({ input }) => input?.length)).toEqual([2000, 1999])
			expect(inputs.body.data[1]?.input).toBe('{"target":"' + "b".repeat(1988))
			expect((yield* list(`${window}&actor=alice`)).body.data).toHaveLength(2)
			expect((yield* list(`from=${at(-3)}&to=${at(-2)}`)).body.data).toEqual([])
			expect((yield* list(`from=${at(-20)}&to=${at(12)}`)).status).toBe(400)
			expect((yield* list(`from=${at(1)}&to=${at(-1)}`)).status).toBe(400)
			expect((yield* list(`${window}&page=nonsense`)).status).toBe(400)

			const audit = yield* call<{ readonly data: ReadonlyArray<{ readonly detail: unknown }> }>(
				"GET",
				"/v1/audit?action=activity.listed",
			)
			expect(audit.body.data).toHaveLength(1)
			expect(audit.body.data[0]?.detail).toMatchObject({ session_id: first, inputs: true })

			const download = (params: string) =>
				sendRequest(fetch, {
					method: "GET",
					path: `/v1/activity/export?${window}&${params}`,
					headers: AUTH_HEADERS,
				})
			const exported = yield* download("limit=1")
			expect(exported.status).toBe(200)
			expect(exported.headers.get("content-type")).toContain("application/x-ndjson")
			expect(exported.headers.get("checkfu-unreadable-calls")).toBe("0")
			expect(yield* Effect.promise(() => exported.text())).toBe(
				JSON.stringify(all.body.data[0]) + "\n",
			)
			const cursor = exported.headers.get("checkfu-next-page")
			expect(cursor).toBeTruthy()
			const rest = yield* download("page=" + encodeURIComponent(cursor ?? ""))
			expect(rest.headers.has("checkfu-next-page")).toBe(false)
			expect(yield* Effect.promise(() => rest.text())).toBe(
				all.body.data
					.slice(1)
					.map((item) => JSON.stringify(item) + "\n")
					.join(""),
			)
			const sensitive = yield* download(`session_id=${first}&include=inputs`)
			expect(yield* Effect.promise(() => sensitive.text())).toBe(
				inputs.body.data.map((item) => JSON.stringify(item) + "\n").join(""),
			)
			expect((yield* download("page=nonsense")).status).toBe(400)
			const exportsAudit = yield* call<{ data: Array<{ detail: unknown }> }>(
				"GET",
				"/v1/audit?action=activity.exported",
			)
			expect(exportsAudit.body.data).toHaveLength(3)
			expect(exportsAudit.body.data.map((item) => item.detail)).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ inputs: false, page: cursor }),
					expect.objectContaining({ inputs: true, session_id: first }),
				]),
			)
			large = yield* open
			yield* send(large, [message("large")])
			yield* idle(large, "end_turn")
			const incomplete = yield* download("limit=1")
			expect(incomplete.headers.get("checkfu-unreadable-calls")).toBe("1")
			expect(incomplete.headers.get("checkfu-next-page")).toBeTruthy()
			expect(yield* Effect.promise(() => incomplete.text())).toBe("")
			const pages: Array<Activity> = []
			let next: string | null = ""
			while (next !== null && pages.length < 10) {
				const page: Activity = (yield* list(
					`${window}&include=inputs&limit=2${next === "" ? "" : `&page=${encodeURIComponent(next)}`}`,
				)).body
				pages.push(page)
				next = page.next_page
			}
			expect(pages.map(({ data, unreadable_calls }) => [data.length, unreadable_calls])).toEqual([
				[1, 1],
				[2, 0],
				[2, 0],
				[2, 0],
				[1, 0],
			])
			const paged = pages.flatMap(({ data }) => data)
			expect(paged.slice(0, 5).map(({ session_id, input }) => [session_id, input])).toEqual(
				[1, 2, 3, 4, 5].map((n) => [large, JSON.stringify({ query: `q${n}` })]),
			)
			expect(paged.slice(0, 5).every(({ is_error }) => is_error === false)).toBe(true)
			expect(paged.slice(5).map(({ id }) => id)).toEqual(all.body.data.map(({ id }) => id))

			const stateless = yield* call<{ session_id: string; tool_call_count: number }>(
				"POST",
				"/v1/runs",
				{ agent: agent.body.id, prompt: "search", timeout_ms: 10_000 },
			)
			expect(stateless.body.tool_call_count).toBe(1)
			const missing = yield* list(`${window}&session_id=${stateless.body.session_id}`)
			expect.soft(missing.body).toEqual({ data: [], unreadable_calls: 1, next_page: null })

			const one = `session_id=${first}&limit=1`
			const before = yield* list(`${window}&${one}`)
			expect(before.body.data.map(({ id }) => id)).toEqual([asked[0]])
			expect(before.body.next_page).toBeTruthy()
			expect((yield* call("DELETE", `/v1/sessions/${first}`)).status).toBe(200)
			const remaining = yield* list(
				`${window}&${one}&page=${encodeURIComponent(before.body.next_page ?? "")}`,
			)
			expect.soft(remaining.body).toEqual({ data: [], unreadable_calls: 1, next_page: null })
			const gone = yield* download(one)
			expect.soft(gone.headers.get("checkfu-unreadable-calls")).toBe("1")
			expect(yield* Effect.promise(() => gone.text())).toBe("")
			const token = gone.headers.get("checkfu-next-page")
			expect(token).toBeTruthy()
			const last = yield* list(`${window}&${one}&page=${encodeURIComponent(token ?? "")}`)
			expect(last.body).toEqual({ data: [], unreadable_calls: 1, next_page: null })
		}).pipe(Effect.scoped, Effect.provide(layer), Effect.ensuring(Effect.promise(closeAll)))
	},
	60_000,
)

it.live("finds a result beyond the first two event pages even for a one-call activity page", () => {
	const { layer, closeAll, sessionClient } = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "Done", 1, 1),
	)
	return Effect.gen(function* () {
		const { fetch } = yield* makeApiHandler
		const { id } = yield* createIdleSession(fetch)
		const store = sessionClient.storeFor(id)
		yield* Effect.promise(async () => {
			await store.submitUserInput({
				runId: "run_1",
				inputId: "in_1",
				text: "ask",
				images: [],
				maxPending: 8,
				eventPayload: { type: "user.message", content: [{ type: "text", text: "ask" }] },
			})
			const append = (type: string, index: number, fields: Record<string, Json>) =>
				store.appendEvent({
					eventId: `${type}_${index}`,
					turn: 1,
					type,
					payload: { type, ...fields },
				})
			await append("session.status_running", 0, { turn: 1 })
			for (let i = 0; i <= 200; i++) {
				await append("agent.custom_tool_use", i, {
					tool_use_id: `tu_1_${i}`,
					name: "lookup",
					input: { i },
				})
			}
			for (let i = 200; i >= 0; i--) {
				await append("user.custom_tool_result", i, {
					custom_tool_use_id: `tu_1_${i}`,
					is_error: i === 0,
					content: [{ type: "text", text: "done" }],
				})
			}
			store.applyAction({ type: "complete_turn", stopReason: "end_turn" })
			await append("session.status_idle", 0, { turn: 1, stop_reason: { type: "end_turn" } })
		})
		yield* (yield* SessionClient).forSession(id).flushTenantOutbox()
		const to = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }))
		const read = (path: string) =>
			sendRequest(fetch, {
				method: "GET",
				path: `/v1/activity${path}?session_id=${id}&to=${to}&limit=1&include=inputs`,
				headers: AUTH_HEADERS,
			})
		const response = yield* read("")
		const page = (yield* Effect.promise(() => response.json())) as Activity
		expect(page.data).toMatchObject([{ input: '{"i":0}', is_error: true }])
		expect(page.next_page).toBeTruthy()
		const exported = yield* read("/export")
		expect(yield* Effect.promise(() => exported.text())).toBe(JSON.stringify(page.data[0]) + "\n")
		expect(exported.headers.get("checkfu-next-page")).toBe(page.next_page)
	}).pipe(Effect.scoped, Effect.provide(layer), Effect.ensuring(Effect.promise(closeAll)))
})
