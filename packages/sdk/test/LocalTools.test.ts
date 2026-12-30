import { describe, expect, it, vi } from "vitest"
import { Checkfu } from "../src/Checkfu.ts"
import { ConflictError } from "../src/Errors.ts"
import { defineTool, isLocalToolJsonObject, runWithLocalTools } from "../src/LocalTools.ts"
import type {
	LocalToolEvent,
	LocalToolOutgoingEvent,
	LocalToolSessionClient,
} from "../src/LocalTools.ts"
import type { SessionToolChannel } from "../src/SessionSocket.ts"
import localToolsCases from "./local-tools-cases.json"

// The Python SDK's tests read the same cases.
const sharedCases: ReadonlyArray<{
	readonly name: string
	readonly events: ReadonlyArray<LocalToolEvent>
	readonly error?: string
	readonly result?: {
		readonly text: string
		readonly stop_reason: string
		readonly pending_ids: ReadonlyArray<string>
		readonly tool_runs: ReadonlyArray<{
			readonly call_id: string
			readonly is_error: boolean
			readonly output: string
		}>
	}
}> = localToolsCases

type Push = (...events: ReadonlyArray<LocalToolEvent>) => void

const fakeSession = (
	react: (event: LocalToolOutgoingEvent, push: Push) => void,
	history: ReadonlyArray<LocalToolEvent> = [],
	closeEvery?: number,
	receipt: { readonly data?: ReadonlyArray<unknown> } = {},
) => {
	const timeline: Array<LocalToolEvent> = [...history]
	const sent: Array<LocalToolOutgoingEvent> = []
	const listeners = new Set<() => void>()
	let seq = Math.max(0, ...history.map((event) => event.seq ?? 0))
	let streams = 0
	const push: Push = (...events) => {
		for (const event of events) {
			timeline.push({ ...event, seq: (seq += 1) })
		}
		for (const listener of listeners) {
			listener()
		}
	}
	const client: LocalToolSessionClient = {
		sessions: {
			events: {
				list: async (_session, { limit }) => ({ data: [...timeline].reverse().slice(0, limit) }),
				send: async (_session, { events }) => {
					for (const event of events) {
						sent.push(event)
						react(event, push)
					}
					return receipt
				},
				async *stream(_session, { after }, { signal }) {
					streams += 1
					let cursor = after ?? 0
					let yielded = 0
					for (;;) {
						const event = timeline.find((entry) => (entry.seq ?? 0) > cursor)
						if (event !== undefined) {
							cursor = event.seq ?? cursor
							yield event
							yielded += 1
							if (closeEvery !== undefined && yielded >= closeEvery) {
								return
							}
							continue
						}
						await new Promise<void>((resolve, reject) => {
							const wake = () => {
								listeners.delete(wake)
								resolve()
							}
							listeners.add(wake)
							signal?.addEventListener("abort", () => reject(signal.reason), { once: true })
						})
					}
				},
			},
		},
	}
	return { client, sent, push, streams: () => streams }
}

const idle = (type: string): LocalToolEvent => ({
	type: "session.status_idle",
	stop_reason: { type },
})

const reply = (text: string): LocalToolEvent => ({
	type: "agent.message",
	content: [{ type: "text", text }],
})

const addTool = defineTool<{ readonly a: number; readonly b: number }, number>({
	name: "add_numbers",
	description: "Adds two numbers locally",
	inputSchema: {
		type: "object",
		properties: { a: { type: "number" }, b: { type: "number" } },
		required: ["a", "b"],
	},
	parse: (raw) => {
		if (!isLocalToolJsonObject(raw)) {
			throw new Error("Expected object input")
		}
		const a = raw["a"]
		const b = raw["b"]
		if (typeof a !== "number" || typeof b !== "number") {
			throw new Error("Expected numeric a and b")
		}
		return { a, b }
	},
	execute: ({ a, b }: { readonly a: number; readonly b: number }) => a + b,
})

const adding = (event: LocalToolOutgoingEvent, push: Push) => {
	if (event.type === "user.message") {
		push(
			{
				id: "call_add",
				type: "agent.custom_tool_use",
				name: "add_numbers",
				input: { a: 19, b: 23 },
			},
			idle("requires_action"),
		)
	} else {
		push(reply(`The sum is ${event.content[0]?.text}`), idle("end_turn"))
	}
}

describe("runWithLocalTools", () => {
	it("leaves undefined schema fields out of the tool it returns", () => {
		const limit: number | undefined = undefined
		const tool = defineTool({
			name: "search",
			description: "Searches",
			inputSchema: {
				type: "object",
				required: undefined,
				properties: { query: { type: "string", maxLength: limit } },
			},
			execute: () => "found",
		})
		expect(tool.inputSchema).toStrictEqual({
			type: "object",
			properties: { query: { type: "string" } },
		})
	})

	const queued = { data: [{ type: "user.message", id: "msg_2", turn: 2, queued: true }] }
	const running = (turn: number): LocalToolEvent => ({ type: "session.status_running", turn })
	const paused = (turn: number, ...ids: Array<string>): LocalToolEvent => ({
		type: "session.status_idle",
		turn,
		stop_reason: { type: "requires_action", event_ids: ids },
	})
	const call = (id: string): LocalToolEvent => ({
		type: "agent.custom_tool_use",
		id,
		name: "add_numbers",
		input: { a: 1, b: 2 },
	})
	const options = { sessionId: "ses_1", prompt: "next", tools: [addTool] }
	it.each([true, false])(
		"keeps the output cap with the last answer (capped: %s)",
		async (capped) => {
			const session = fakeSession((_event, push) => {
				push({ ...reply("Partial"), truncated: true })
				if (!capped) {
					push(reply("Complete"))
				}
				push(idle("end_turn"))
			})
			const result = await runWithLocalTools(session.client, options)
			expect(result.text).toBe(capped ? "Partial" : "Complete")
			expect(result.truncated).toBe(capped ? true : undefined)
			expect(result.events[0]?.truncated).toBe(true)
		},
	)

	it.each(sharedCases)("$name", async ({ events, error, result: expected }) => {
		const session = fakeSession(
			(event, push) => {
				if (event.type === "user.message") {
					push(...events)
				}
			},
			[],
			undefined,
			queued,
		)
		const run = runWithLocalTools(session.client, {
			sessionId: "ses_1",
			prompt: "Add.",
			tools: [
				{ ...addTool, name: "add" },
				defineTool({
					name: "fail",
					description: "Fails",
					inputSchema: { type: "object" },
					execute: () => {
						throw new Error("No such order")
					},
				}),
			],
			signal: AbortSignal.timeout(2000),
		})
		if (expected === undefined) {
			await expect(run).rejects.toThrow(error)
			return
		}
		const result = await run
		expect({
			text: result.text,
			stop_reason: result.stopReason,
			...(result.interrupted === undefined ? {} : { interrupted: result.interrupted }),
			pending_ids: result.pendingIds,
			tool_runs: result.toolRuns.map(({ callId, isError, output }) => ({
				call_id: callId,
				is_error: isError,
				output,
			})),
		}).toEqual(expected)
		expect(session.sent.slice(1)).toEqual(
			expected.tool_runs.map((answered) => ({
				type: "user.custom_tool_result",
				custom_tool_use_id: answered.call_id,
				is_error: answered.is_error,
				content: [{ type: "text", text: answered.output }],
			})),
		)
	})

	it("waits for the queued turn across reconnects and answers only its outstanding calls", async () => {
		const session = fakeSession(
			(event, push) => {
				if (event.type === "user.message") {
					push(
						call("foreign"),
						paused(1, "foreign"),
						reply("previous"),
						{ ...idle("end_turn"), turn: 1 },
						running(2),
						call("closed"),
						call("owned"),
						paused(2, "owned"),
						paused(2, "owned"),
					)
				} else if (event.custom_tool_use_id === "owned") {
					push(running(2), reply("next"), { ...idle("end_turn"), turn: 2 })
				}
			},
			[{ ...running(1), seq: 5 }],
			2,
			queued,
		)
		const result = await runWithLocalTools(session.client, options)
		expect(result.text).toBe("next")
		expect(result.toolRuns.map((run) => run.callId)).toEqual(["owned"])
		expect(session.sent).toHaveLength(2)
		expect(result.events[0]).toMatchObject({ turn: 2, seq: 10 })
		expect(session.streams()).toBeGreaterThan(1)
	})

	it("joins messages coalesced into one turn without counting user events", async () => {
		const session = fakeSession(
			(_event, push) =>
				push(
					{ type: "user.message", id: "msg_2" },
					{ type: "user.message", id: "msg_3" },
					reply("previous"),
					{ ...idle("end_turn"), turn: 1 },
					running(2),
					reply("shared"),
					{ ...idle("end_turn"), turn: 2 },
				),
			[],
			undefined,
			queued,
		)
		expect((await runWithLocalTools(session.client, options)).text).toBe("shared")
	})

	it("stops on termination while queued without borrowing the active turn's reply", async () => {
		const session = fakeSession(
			(_event, push) => push(reply("previous"), { type: "session.status_terminated" }),
			[],
			undefined,
			queued,
		)
		expect(await runWithLocalTools(session.client, options)).toMatchObject({
			text: "",
			stopReason: "terminated",
			toolRuns: [],
		})
	})

	it("aborts while an earlier turn is paused without executing its tool", async () => {
		const controller = new AbortController()
		const session = fakeSession(
			(_event, push) => push(call("foreign"), paused(1, "foreign")),
			[],
			undefined,
			queued,
		)
		const waiting = runWithLocalTools(session.client, { ...options, signal: controller.signal })
		await vi.waitFor(() => expect(session.streams()).toBe(1))
		controller.abort()
		await expect(waiting).rejects.toMatchObject({ name: "AbortError" })
		expect(session.sent).toHaveLength(1)
	})

	const approving = () =>
		fakeSession(
			(event, push) => {
				if (event.type === "user.message") {
					push(running(2), call("owned"), paused(2, "owned", "approval"))
				} else if (event.type === "user.custom_tool_result") {
					push(paused(2, "approval"))
				}
			},
			[],
			undefined,
			queued,
		)

	it("returns the calls no local tool answers once its own are answered", async () => {
		const session = approving()
		const result = await runWithLocalTools(session.client, {
			...options,
			signal: AbortSignal.timeout(2000),
		})
		expect(result).toMatchObject({ stopReason: "requires_action", pendingIds: ["approval"] })
		expect(result.toolRuns.map((run) => run.callId)).toEqual(["owned"])
	})

	it("leaves an MCP server's request for input to a person, also when a local tool has its name", async () => {
		const session = fakeSession(
			(event, push) => {
				if (event.type === "user.message") {
					push(
						running(2),
						{ ...call("form"), mcp_server_name: "docs" },
						{ ...call("other_form"), name: "deploy", mcp_server_name: "docs" },
						paused(2, "form", "other_form"),
					)
				}
			},
			[],
			undefined,
			queued,
		)
		const result = await runWithLocalTools(session.client, {
			...options,
			signal: AbortSignal.timeout(2000),
		})
		expect(result).toMatchObject({
			stopReason: "requires_action",
			pendingIds: ["form", "other_form"],
			toolRuns: [],
		})
		expect(session.sent).toHaveLength(1)
	})

	it("reports a waiting call once and follows the turn to its end", async () => {
		const session = approving()
		const onRequiresAction = vi.fn(() => {
			setTimeout(
				() => session.push(running(2), reply("approved"), { ...idle("end_turn"), turn: 2 }),
				20,
			)
		})
		const result = await runWithLocalTools(session.client, { ...options, onRequiresAction })
		expect(result).toMatchObject({ text: "approved", stopReason: "end_turn", pendingIds: [] })
		expect(onRequiresAction.mock.calls).toEqual([[["approval"]]])
	})

	it.each([
		{ data: [] },
		{ data: [{ type: "user.message", turn: null }] },
		{ data: [{ type: "user.interrupt", turn: 2 }] },
	])("rejects invalid message receipts %o", async (receipt) => {
		const session = fakeSession((_event, push) => push(idle("end_turn")), [], undefined, receipt)
		await expect(runWithLocalTools(session.client, options)).rejects.toThrow(/receipt/)
	})
	it.each([1, 2, 4, 0])(
		"honors cancellation while waiting for credential %i (0 completes normally)",
		async (hold) => {
			const entered = Promise.withResolvers<void>()
			const pending = Promise.withResolvers<string>()
			const controller = new AbortController()
			const sent: Array<string> = []
			const posts: Array<unknown> = []
			let credentials = 0
			const client = new Checkfu({
				baseURL: "http://localhost:1337",
				maxRetries: 0,
				apiKey: () => {
					if (++credentials === hold) {
						entered.resolve()
						return pending.promise
					}
					return Promise.resolve("ck_test_key")
				},
				fetch: async (input, init) => {
					const request = new Request(input, init)
					sent.push(request.method)
					expect(request.signal.aborted).toBe(false)
					if (request.method === "POST") {
						posts.push(await request.json())
						return Response.json({
							data: [{ type: "user.message", id: "msg_1", turn: 1, queued: false }],
						})
					}
					if (!request.url.includes("/stream")) {
						return Response.json({ data: [], next_page: null })
					}
					const frames = [
						running(1),
						{ ...call("evt_2"), tool_use_id: "tool_2" },
						{ ...paused(1, "evt_2"), stop_details: null },
						{ ...idle("end_turn"), turn: 1, stop_details: null },
					].map((event, index) => {
						const seq = index + 1
						const data = {
							...event,
							id: "evt_" + seq,
							seq,
							created_at: "2026-01-02T03:04:05.000Z",
							processed_at: null,
						}
						return (
							"id: " + seq + "\nevent: " + event.type + "\ndata: " + JSON.stringify(data) + "\n\n"
						)
					})
					return new Response(frames.join(""), { headers: { "content-type": "text/event-stream" } })
				},
			})
			try {
				const run = runWithLocalTools(client, {
					sessionId: "sess_1",
					prompt: "Go",
					tools: [addTool],
					signal: controller.signal,
				})
				if (hold === 0) {
					await expect(run).resolves.toMatchObject({ stopReason: "end_turn" })
					expect(sent).toEqual(["GET", "POST", "GET", "POST"])
					expect(posts[1]).toMatchObject({
						events: [
							{ type: "user.custom_tool_result", custom_tool_use_id: "tool_2", is_error: false },
						],
					})
					return
				}
				await Promise.race([entered.promise, run])
				controller.abort()
				const rejected = run.catch((error: unknown) => error)
				let deadline: ReturnType<typeof setTimeout> | undefined
				const result = await Promise.race([
					rejected,
					new Promise<void>((resolve) => {
						deadline = setTimeout(resolve, 1000)
					}),
				]).finally(() => clearTimeout(deadline))
				pending.resolve("ck_test_key")
				await rejected
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 0)
				})
				expect(sent).toEqual(["GET", "POST", "GET"].slice(0, hold - 1))
				expect(result).toMatchObject({ _tag: "APIUserAbortError" })
			} finally {
				pending.resolve("ck_test_key")
				await client.close()
			}
		},
	)

	it("accepts the SDK client", () => {
		const client: LocalToolSessionClient = new Checkfu({
			apiKey: "key",
			baseURL: "https://checkfu.example",
		})
		expect(client.sessions.events.stream).toBeTypeOf("function")
	})

	it("answers a custom tool call from the event stream and returns when the turn ends", async () => {
		const session = fakeSession(adding)
		const result = await runWithLocalTools(session.client, {
			sessionId: "ses_1",
			prompt: "Compute 19 + 23",
			tools: [addTool],
		})
		expect(result.text).toBe("The sum is 42")
		expect(result.stopReason).toBe("end_turn")
		expect(result.toolRuns).toEqual([
			{ callId: "call_add", toolName: "add_numbers", isError: false, output: "42" },
		])
		expect(session.sent.map((event) => event.type)).toEqual([
			"user.message",
			"user.custom_tool_result",
		])
		expect(session.streams()).toBe(1)
	})

	/** The fake session reached over a socket whose tool channel answers with `submit`. */
	const overSocket = (
		session: ReturnType<typeof fakeSession>,
		submit: SessionToolChannel["submit"],
	): LocalToolSessionClient => ({
		sessions: {
			events: {
				...session.client.sessions.events,
				stream: (sessionId, params, streamOptions) => {
					streamOptions.onToolChannel?.({ sessionId, submit })
					return session.client.sessions.events.stream(sessionId, params, streamOptions)
				},
			},
		},
	})
	const socketOptions = {
		sessionId: "ses_1",
		prompt: "Compute 19 + 23",
		tools: [addTool],
		transport: "websocket",
	} as const

	it.each(["sse", "websocket"] as const)(
		"skips calls answered by a peer during a handler and follows later pauses over %s",
		async (transport) => {
			const executed: Array<string> = []
			const receive = (event: LocalToolOutgoingEvent, push: Push) => {
				if (event.type === "user.message") {
					push(
						running(2),
						call("a"),
						call("b"),
						call("c"),
						call("d"),
						paused(2, "a", "b", "c", "d"),
					)
				} else if (event.custom_tool_use_id === "a") {
					push(paused(2, "d"))
				} else if (event.custom_tool_use_id === "d") {
					push({ ...idle("end_turn"), turn: 2 })
				}
			}
			const session = fakeSession(receive, [], 1, queued)
			const client =
				transport === "sse"
					? session.client
					: overSocket(session, async (result) => {
							receive({ ...result, type: "user.custom_tool_result" }, session.push)
							return "result"
						})
			const result = await runWithLocalTools(client, {
				...options,
				transport,
				tools: [
					{
						...addTool,
						execute: (_input, { callId }) => {
							executed.push(callId)
							if (callId === "a") {
								session.push(
									{ type: "user.custom_tool_result", custom_tool_use_id: "b" },
									paused(2, "a", "c", "d"),
									{ type: "user.custom_tool_result", custom_tool_use_id: "c" },
									paused(2, "a", "d"),
								)
							}
							return 3
						},
					},
				],
			})
			expect(executed).toEqual(["a", "d"])
			expect(result.toolRuns.map((run) => run.callId)).toEqual(executed)
			expect(result.stopReason).toBe("end_turn")
		},
	)

	it("keeps a result the session socket carried off HTTP", async () => {
		const session = fakeSession(adding)
		const client = overSocket(session, async (result) => {
			adding({ ...result, type: "user.custom_tool_result" }, session.push)
			return "sevt_result"
		})
		const result = await runWithLocalTools(client, socketOptions)
		expect(result.text).toBe("The sum is 42")
		expect(session.sent.map((event) => event.type)).toEqual(["user.message"])
	})

	it.each(["No available tool channel.", "Session socket disconnected."])(
		"sends a tool's result over HTTP when the session socket fails with %s",
		async (failure) => {
			const session = fakeSession(adding)
			const tried: Array<string | undefined> = []
			const client = overSocket(session, async (result) => {
				tried.push(result.id)
				throw new Error(failure)
			})
			const result = await runWithLocalTools(client, socketOptions)
			expect(result.text).toBe("The sum is 42")
			expect(result.toolRuns).toHaveLength(1)
			expect(tried).toEqual([expect.stringMatching(/\S/u)])
			expect(session.sent).toHaveLength(2)
			expect(session.sent[1]).toMatchObject({
				id: tried[0],
				type: "user.custom_tool_result",
				custom_tool_use_id: "call_add",
				is_error: false,
			})
		},
	)

	it("does not send again a result the API refused over the session socket", async () => {
		const session = fakeSession(adding)
		const refused = new ConflictError({
			status: 409,
			message: "Custom tool call call_add is not pending.",
		})
		const client = overSocket(session, async () => {
			throw refused
		})
		await expect(runWithLocalTools(client, socketOptions)).rejects.toBe(refused)
		expect(session.sent.map((event) => event.type)).toEqual(["user.message"])
	})

	it("sends a result over the limit cut and marked, and returns it whole", async () => {
		const long = "x".repeat(20_000)
		const session = fakeSession(adding)
		const result = await runWithLocalTools(session.client, {
			sessionId: "ses_1",
			prompt: "Compute 19 + 23",
			tools: [{ ...addTool, execute: () => long }],
		})
		expect(result.stopReason).toBe("end_turn")
		expect(result.toolRuns[0]?.output).toBe(long)
		const [, sent] = session.sent
		const text = sent?.content[0]?.type === "text" ? sent.content[0].text : ""
		expect(text).toHaveLength(16_384)
		expect(text).toMatch(/x\n\[Cut: the tool returned 20000 characters\]$/)
	})

	it("starts after the session's existing events, so an earlier turn is never answered again", async () => {
		const history: ReadonlyArray<LocalToolEvent> = [
			{ id: "old_call", seq: 1, type: "agent.custom_tool_use", name: "add_numbers", input: {} },
			{ id: "old_idle", seq: 2, ...idle("requires_action") },
			{ id: "old_reply", seq: 3, ...reply("Old answer") },
			{ id: "old_end", seq: 4, ...idle("end_turn") },
		]
		const session = fakeSession((event, push) => {
			if (event.type === "user.message") {
				push(reply("New answer"), idle("end_turn"))
			}
		}, history)
		const result = await runWithLocalTools(session.client, {
			sessionId: "ses_1",
			prompt: "Again",
			tools: [addTool],
		})
		expect(result.text).toBe("New answer")
		expect(result.toolRuns).toEqual([])
		expect(result.events.every((event) => (event.seq ?? 0) > 4)).toBe(true)
	})

	it("does not run a call that is answered before the session pauses", async () => {
		const session = fakeSession((event, push) => {
			if (event.type === "user.message") {
				push(
					{ id: "call_add", type: "agent.custom_tool_use", name: "add_numbers", input: {} },
					{ type: "user.custom_tool_result", custom_tool_use_id: "call_add" },
					idle("requires_action"),
					reply("Done"),
					idle("end_turn"),
				)
			}
		})
		const result = await runWithLocalTools(session.client, {
			sessionId: "ses_1",
			prompt: "Go",
			tools: [addTool],
		})
		expect(result.toolRuns).toEqual([])
		expect(session.sent.map((event) => event.type)).toEqual(["user.message"])
	})

	it.each([
		[{ type: "session.status_terminated", stop_reason: { type: "error" } }, "error"],
		[{ type: "session.archived" }, "archived"],
	] as const)("returns when the session ends with %o", async (ending, stopReason) => {
		const session = fakeSession((event, push) => {
			if (event.type === "user.message") {
				push(ending)
			}
		})
		const result = await runWithLocalTools(session.client, {
			sessionId: "ses_1",
			prompt: "Go",
			tools: [],
		})
		expect(result.stopReason).toBe(stopReason)
	})

	it("reopens the stream after it closes, with no limit on how often", async () => {
		const session = fakeSession(
			(event, push) => {
				if (event.type === "user.message") {
					push(
						...Array.from({ length: 120 }, (): LocalToolEvent => ({ type: "agent.thinking" })),
						reply("Finally"),
						idle("end_turn"),
					)
				}
			},
			[],
			1,
		)
		const result = await runWithLocalTools(session.client, {
			sessionId: "ses_1",
			prompt: "Think long",
			tools: [],
		})
		expect(result.text).toBe("Finally")
		expect(session.streams()).toBe(122)
	})

	it("waits for a turn that takes long, without polling", async () => {
		const session = fakeSession(() => undefined)
		const running = runWithLocalTools(session.client, {
			sessionId: "ses_1",
			prompt: "Slow",
			tools: [],
		})
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 50)
		})
		session.push(reply("Late"), idle("end_turn"))
		expect((await running).text).toBe("Late")
		expect(session.streams()).toBe(1)
	})

	it("rejects before sending when the signal is already aborted, and stops waiting on abort", async () => {
		const before = fakeSession(adding)
		const aborted = new AbortController()
		aborted.abort()
		await expect(
			runWithLocalTools(before.client, {
				sessionId: "ses_1",
				prompt: "Go",
				tools: [],
				signal: aborted.signal,
			}),
		).rejects.toThrow()
		expect(before.sent).toEqual([])

		const waiting = fakeSession(() => undefined)
		const controller = new AbortController()
		const running = runWithLocalTools(waiting.client, {
			sessionId: "ses_1",
			prompt: "Go",
			tools: [],
			signal: controller.signal,
		})
		await new Promise<void>((resolve) => {
			setTimeout(resolve, 10)
		})
		controller.abort()
		await expect(running).rejects.toThrow()
	})
})
