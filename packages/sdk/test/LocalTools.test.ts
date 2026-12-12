import { describe, expect, it } from "vitest"
import { defineTool, isLocalToolJsonObject, runWithLocalTools } from "../src/LocalTools.ts"
import type {
	LocalToolEvent,
	LocalToolOutgoingEvent,
	LocalToolSessionClient,
} from "../src/LocalTools.ts"

describe("SDK local tools over requires_action (defineTool + runWithLocalTools)", () => {
	it("executes local tools on agent.custom_tool_use pauses and resumes until end_turn", async () => {
		const sentEvents: Array<LocalToolOutgoingEvent> = []
		const timeline: Array<LocalToolEvent> = []
		let seq = 0

		const client: LocalToolSessionClient = {
			sendEvent: async (_sessionId, event) => {
				sentEvents.push(event)
				if (event.type === "user.message") {
					timeline.push(
						{
							id: "call_add",
							seq: (seq += 1),
							type: "agent.custom_tool_use",
							name: "add_numbers",
							input: { a: 19, b: 23 },
						},
						{
							id: "idle_pause",
							seq: (seq += 1),
							type: "session.status_idle",
							stop_reason: { type: "requires_action" },
						},
					)
				} else if (event.type === "user.custom_tool_result") {
					timeline.push(
						{
							id: "msg_final",
							seq: (seq += 1),
							type: "agent.message",
							content: [{ type: "text", text: `The sum is ${event.content[0]?.text}` }],
						},
						{
							id: "idle_done",
							seq: (seq += 1),
							type: "session.status_idle",
							stop_reason: { type: "end_turn" },
						},
					)
				}
			},
			listEvents: async (_sessionId, afterSeq = 0) =>
				timeline.filter((e) => (e.seq ?? 0) > afterSeq),
		}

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

		const result = await runWithLocalTools(client, {
			sessionId: "sess_local_1",
			prompt: "Compute 19 + 23",
			tools: [addTool],
			pollIntervalMs: 0,
		})

		expect(result.stopReason).toBe("end_turn")
		expect(result.text).toBe("The sum is 42")
		expect(result.toolRuns).toEqual([
			{ callId: "call_add", toolName: "add_numbers", isError: false, output: "42" },
		])
		expect(sentEvents).toHaveLength(2)
		expect(sentEvents[1]).toMatchObject({
			type: "user.custom_tool_result",
			custom_tool_use_id: "call_add",
			is_error: false,
		})
	})

	it("returns structured is_error results when a local tool throws or is unregistered", async () => {
		const sent: Array<LocalToolOutgoingEvent> = []
		const timeline: Array<LocalToolEvent> = []
		let seq = 0

		const client: LocalToolSessionClient = {
			sendEvent: async (_sessionId, event) => {
				sent.push(event)
				if (event.type === "user.message") {
					timeline.push({
						id: "call_boom",
						seq: (seq += 1),
						type: "agent.custom_tool_use",
						name: "failing_tool",
						input: {},
					})
				} else {
					timeline.push({
						id: "idle_done",
						seq: (seq += 1),
						type: "session.status_idle",
						stop_reason: { type: "end_turn" },
					})
				}
			},
			listEvents: async (_sessionId, afterSeq = 0) =>
				timeline.filter((e) => (e.seq ?? 0) > afterSeq),
		}

		const boom = defineTool({
			name: "failing_tool",
			description: "Always throws",
			inputSchema: { type: "object" },
			execute: () => {
				throw new Error("disk full")
			},
		})

		const result = await runWithLocalTools(client, {
			sessionId: "sess_err",
			prompt: "Run failing tool",
			tools: [boom],
			pollIntervalMs: 0,
		})

		expect(result.toolRuns).toEqual([
			{ callId: "call_boom", toolName: "failing_tool", isError: true, output: "disk full" },
		])
		expect(sent[1]).toMatchObject({ is_error: true })
	})

	it("does not re-execute prior-turn local tools or return stale assistant text on turn 2", async () => {
		const sentEvents: Array<LocalToolOutgoingEvent> = []
		const invokedCalls: Array<{ readonly callId: string; readonly input: unknown }> = []
		const timeline: Array<LocalToolEvent> = [
			{
				id: "usr_turn_1",
				seq: 1,
				type: "user.message",
				content: [{ type: "text", text: "Turn 1" }],
			},
			{
				id: "call_turn_1",
				seq: 2,
				type: "agent.custom_tool_use",
				name: "record_step",
				input: { step: 1 },
			},
			{
				id: "idle_turn_1_pause",
				seq: 3,
				type: "session.status_idle",
				stop_reason: { type: "requires_action" },
			},
			{
				id: "res_turn_1",
				seq: 4,
				type: "user.custom_tool_result",
				custom_tool_use_id: "call_turn_1",
				content: [{ type: "text", text: "step-1-done" }],
			},
			{
				id: "msg_turn_1",
				seq: 5,
				type: "agent.message",
				content: [{ type: "text", text: "Turn 1 final answer" }],
			},
			{
				id: "idle_turn_1_done",
				seq: 6,
				type: "session.status_idle",
				stop_reason: { type: "end_turn" },
			},
		]
		let seq = 6

		const client: LocalToolSessionClient = {
			sendEvent: async (_sessionId, event) => {
				sentEvents.push(event)
				if (event.type === "user.message") {
					timeline.push(
						{
							id: "usr_turn_2",
							seq: (seq += 1),
							type: "user.message",
							content: event.content,
						},
						{
							id: "call_turn_2",
							seq: (seq += 1),
							type: "agent.custom_tool_use",
							name: "record_step",
							input: { step: 2 },
						},
						{
							id: "idle_turn_2_pause",
							seq: (seq += 1),
							type: "session.status_idle",
							stop_reason: { type: "requires_action" },
						},
					)
				} else if (event.type === "user.custom_tool_result") {
					timeline.push(
						{
							id: `res_${event.custom_tool_use_id}`,
							seq: (seq += 1),
							type: "user.custom_tool_result",
							custom_tool_use_id: event.custom_tool_use_id,
							content: event.content,
						},
						{
							id: "msg_turn_2",
							seq: (seq += 1),
							type: "agent.message",
							content: [{ type: "text", text: `Turn 2 answered: ${event.content[0]?.text}` }],
						},
						{
							id: "idle_turn_2_done",
							seq: (seq += 1),
							type: "session.status_idle",
							stop_reason: { type: "end_turn" },
						},
					)
				}
			},
			listEvents: async (_sessionId, afterSeq = 0) =>
				timeline.filter((e) => (e.seq ?? 0) > afterSeq),
		}

		const recordTool = defineTool({
			name: "record_step",
			description: "Records side-effecting step",
			inputSchema: { type: "object", properties: { step: { type: "number" } } },
			execute: (input, ctx) => {
				invokedCalls.push({ callId: ctx.callId, input })
				return `step-${isLocalToolJsonObject(input) ? String(input["step"]) : "?"}-done`
			},
		})

		const result = await runWithLocalTools(client, {
			sessionId: "sess_multiturn",
			prompt: "Turn 2",
			tools: [recordTool],
			pollIntervalMs: 0,
		})

		expect(invokedCalls).toEqual([{ callId: "call_turn_2", input: { step: 2 } }])
		expect(result.stopReason).toBe("end_turn")
		expect(result.text).toBe("Turn 2 answered: step-2-done")
		expect(result.toolRuns).toEqual([
			{
				callId: "call_turn_2",
				toolName: "record_step",
				isError: false,
				output: "step-2-done",
			},
		])
		expect(sentEvents).toHaveLength(2)
		expect(sentEvents[1]).toMatchObject({
			type: "user.custom_tool_result",
			custom_tool_use_id: "call_turn_2",
		})
		expect(result.events.some((e) => e.id === "call_turn_1" || e.id === "msg_turn_1")).toBe(false)
	})

	it("waits for turn 2 reply instead of returning stale turn 1 assistant text across paginated history", async () => {
		const timeline: Array<LocalToolEvent> = [
			{ id: "u1", seq: 1, type: "user.message", content: [{ type: "text", text: "Hi" }] },
			{
				id: "m1_a",
				seq: 2,
				type: "agent.message",
				content: [{ type: "text", text: "Turn 1 first" }],
			},
			{
				id: "m1_b",
				seq: 3,
				type: "agent.message",
				content: [{ type: "text", text: "Turn 1 stale text" }],
			},
			{
				id: "i1",
				seq: 4,
				type: "session.status_idle",
				stop_reason: { type: "end_turn" },
			},
		]
		let seq = 4
		let sentTurn2 = false
		let postSendPolls = 0

		const client: LocalToolSessionClient = {
			sendEvent: async (_sessionId, event) => {
				if (event.type === "user.message") {
					sentTurn2 = true
					timeline.push(
						{ id: "u2", seq: (seq += 1), type: "user.message", content: event.content },
						{ id: "r2", seq: (seq += 1), type: "session.status_running" },
					)
				}
			},
			listEvents: async (_sessionId, afterSeq = 0) => {
				if (sentTurn2) {
					postSendPolls += 1
					if (postSendPolls === 2) {
						timeline.push(
							{
								id: "m2",
								seq: (seq += 1),
								type: "agent.message",
								content: [{ type: "text", text: "Turn 2 fresh reply" }],
							},
							{
								id: "i2",
								seq: (seq += 1),
								type: "session.status_idle",
								stop_reason: { type: "end_turn" },
							},
						)
					}
				}
				// Paginate strictly at 2 events per page to verify multi-page cursor anchoring.
				return timeline.filter((e) => (e.seq ?? 0) > afterSeq).slice(0, 2)
			},
		}

		const result = await runWithLocalTools(client, {
			sessionId: "sess_paginated",
			prompt: "Follow up",
			tools: [],
			pollIntervalMs: 0,
		})

		expect(result.stopReason).toBe("end_turn")
		expect(result.text).toBe("Turn 2 fresh reply")
		expect(result.events.some((e) => e.id === "m1_b" || e.id === "i1")).toBe(false)
	})

	it("does not execute an agent.custom_tool_use already answered by user.custom_tool_result in the same batch", async () => {
		let executions = 0
		const timeline: Array<LocalToolEvent> = []
		let seq = 0

		const client: LocalToolSessionClient = {
			sendEvent: async (_sessionId, event) => {
				if (event.type === "user.message") {
					timeline.push(
						{
							id: "call_answered",
							seq: (seq += 1),
							type: "agent.custom_tool_use",
							name: "once_tool",
							input: {},
						},
						{
							id: "res_answered",
							seq: (seq += 1),
							type: "user.custom_tool_result",
							custom_tool_use_id: "call_answered",
							content: [{ type: "text", text: "already-handled" }],
						},
						{
							id: "msg_done",
							seq: (seq += 1),
							type: "agent.message",
							content: [{ type: "text", text: "Resolved without re-running" }],
						},
						{
							id: "idle_done",
							seq: (seq += 1),
							type: "session.status_idle",
							stop_reason: { type: "end_turn" },
						},
					)
				}
			},
			listEvents: async (_sessionId, afterSeq = 0) =>
				timeline.filter((e) => (e.seq ?? 0) > afterSeq),
		}

		const onceTool = defineTool({
			name: "once_tool",
			description: "Must not run twice",
			inputSchema: { type: "object" },
			execute: () => {
				executions += 1
				return "ran"
			},
		})

		const result = await runWithLocalTools(client, {
			sessionId: "sess_answered_batch",
			prompt: "Check",
			tools: [onceTool],
			pollIntervalMs: 0,
		})

		expect(executions).toBe(0)
		expect(result.toolRuns).toEqual([])
		expect(result.text).toBe("Resolved without re-running")
		expect(result.stopReason).toBe("end_turn")
	})

	it("returns immediately on session.status_terminated instead of spinning to maxIterations", async () => {
		const timeline: Array<LocalToolEvent> = []
		let seq = 0
		let sent = false
		let postSendListCalls = 0
		let toolExecutions = 0

		const client: LocalToolSessionClient = {
			sendEvent: async (_sessionId, event) => {
				if (event.type === "user.message") {
					sent = true
					timeline.push(
						{
							id: "call_cancelled",
							seq: (seq += 1),
							type: "agent.custom_tool_use",
							name: "never_run",
							input: {},
						},
						{
							id: "err_fatal",
							seq: (seq += 1),
							type: "session.error",
						},
						{
							id: "term_1",
							seq: (seq += 1),
							type: "session.status_terminated",
						},
					)
				}
			},
			listEvents: async (_sessionId, afterSeq = 0) => {
				if (sent) {
					postSendListCalls += 1
				}
				return timeline.filter((e) => (e.seq ?? 0) > afterSeq)
			},
		}

		const neverRunTool = defineTool({
			name: "never_run",
			description: "Should not run after termination",
			inputSchema: { type: "object" },
			execute: () => {
				toolExecutions += 1
				return "bad"
			},
		})

		const result = await runWithLocalTools(client, {
			sessionId: "sess_terminated",
			prompt: "Trigger termination",
			tools: [neverRunTool],
			maxIterations: 20,
			pollIntervalMs: 0,
		})

		expect(postSendListCalls).toBe(1)
		expect(toolExecutions).toBe(0)
		expect(result.stopReason).toBe("terminated")
		expect(result.toolRuns).toEqual([])
		expect(result.events.some((e) => e.type === "session.status_terminated")).toBe(true)
	})

	it("returns immediately on session.archived instead of spinning to maxIterations", async () => {
		const timeline: Array<LocalToolEvent> = []
		let seq = 0
		let sent = false
		let postSendListCalls = 0

		const client: LocalToolSessionClient = {
			sendEvent: async (_sessionId, event) => {
				if (event.type === "user.message") {
					sent = true
					timeline.push({
						id: "arch_1",
						seq: (seq += 1),
						type: "session.archived",
					})
				}
			},
			listEvents: async (_sessionId, afterSeq = 0) => {
				if (sent) {
					postSendListCalls += 1
				}
				return timeline.filter((e) => (e.seq ?? 0) > afterSeq)
			},
		}

		const result = await runWithLocalTools(client, {
			sessionId: "sess_archived",
			prompt: "Archive mid-turn",
			tools: [],
			maxIterations: 20,
			pollIntervalMs: 0,
		})

		expect(postSendListCalls).toBe(1)
		expect(result.stopReason).toBe("archived")
		expect(result.events.some((e) => e.type === "session.archived")).toBe(true)
	})

	it("aborts immediately during a long pollIntervalMs wait without waiting for the timer", async () => {
		const controller = new AbortController()
		let sent = false
		let abortedOnWait = false

		const client: LocalToolSessionClient = {
			sendEvent: async () => {
				sent = true
			},
			listEvents: async () => {
				if (sent && !abortedOnWait) {
					abortedOnWait = true
					setTimeout(() => controller.abort(new Error("cancelled during poll")), 25)
				}
				return []
			},
		}

		const startedAt = Date.now()
		await expect(
			runWithLocalTools(client, {
				sessionId: "sess_abort_wait",
				prompt: "Wait forever",
				tools: [],
				maxIterations: 5,
				pollIntervalMs: 60_000,
				signal: controller.signal,
			}),
		).rejects.toThrow("cancelled during poll")
		expect(Date.now() - startedAt).toBeLessThan(1000)
	}, 2000)

	it("rejects before sending when options.signal is already aborted and cleans up abort listeners across polls", async () => {
		const preAborted = new AbortController()
		preAborted.abort(new Error("already aborted"))
		let sendCalled = false

		const preClient: LocalToolSessionClient = {
			sendEvent: async () => {
				sendCalled = true
			},
			listEvents: async () => [],
		}

		await expect(
			runWithLocalTools(preClient, {
				sessionId: "sess_pre_abort",
				prompt: "Should not send",
				tools: [],
				signal: preAborted.signal,
			}),
		).rejects.toThrow("already aborted")
		expect(sendCalled).toBe(false)

		// Verify abort listener cleanup across multiple poll intervals
		const controller = new AbortController()
		let added = 0
		let removed = 0
		const originalAdd = controller.signal.addEventListener.bind(controller.signal)
		const originalRemove = controller.signal.removeEventListener.bind(controller.signal)
		controller.signal.addEventListener = ((...args: Parameters<typeof originalAdd>) => {
			if (args[0] === "abort") {
				added += 1
			}
			return originalAdd(...args)
		}) as typeof originalAdd
		controller.signal.removeEventListener = ((...args: Parameters<typeof originalRemove>) => {
			if (args[0] === "abort") {
				removed += 1
			}
			return originalRemove(...args)
		}) as typeof originalRemove

		let sent = false
		let polls = 0
		const timeline: Array<LocalToolEvent> = []
		let seq = 0
		const pollClient: LocalToolSessionClient = {
			sendEvent: async () => {
				sent = true
			},
			listEvents: async (_sessionId, afterSeq = 0) => {
				if (sent) {
					polls += 1
					if (polls === 3) {
						timeline.push(
							{
								id: "msg_after_polls",
								seq: (seq += 1),
								type: "agent.message",
								content: [{ type: "text", text: "Done after polls" }],
							},
							{
								id: "idle_after_polls",
								seq: (seq += 1),
								type: "session.status_idle",
								stop_reason: { type: "end_turn" },
							},
						)
					}
				}
				return timeline.filter((e) => (e.seq ?? 0) > afterSeq)
			},
		}

		const res = await runWithLocalTools(pollClient, {
			sessionId: "sess_listener_cleanup",
			prompt: "Poll a few times",
			tools: [],
			pollIntervalMs: 5,
			signal: controller.signal,
		})
		expect(res.text).toBe("Done after polls")
		expect(added).toBe(2)
		expect(removed).toBe(2)
	})

	it("rejects with AbortError when controller.abort() is called without a custom reason during poll wait", async () => {
		const controller = new AbortController()
		let sent = false
		let scheduled = false

		const client: LocalToolSessionClient = {
			sendEvent: async () => {
				sent = true
			},
			listEvents: async () => {
				if (sent && !scheduled) {
					scheduled = true
					setTimeout(() => controller.abort(), 20)
				}
				return []
			},
		}

		const startedAt = Date.now()
		let caught: unknown
		try {
			await runWithLocalTools(client, {
				sessionId: "sess_abort_default_reason",
				prompt: "Wait",
				tools: [],
				maxIterations: 5,
				pollIntervalMs: 60_000,
				signal: controller.signal,
			})
		} catch (error) {
			caught = error
		}

		expect(Date.now() - startedAt).toBeLessThan(1000)
		expect(caught).toBeInstanceOf(Error)
		expect(caught instanceof Error ? caught.name : undefined).toBe("AbortError")
	}, 2000)
})
