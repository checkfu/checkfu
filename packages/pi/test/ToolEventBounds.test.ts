import * as Base64 from "effect/encoding/Base64"
import { describe, expect, it } from "vitest"
import { prepareMcpToolResult, publishedMcpResult } from "../src/Harness/McpToolResult.ts"
import {
	MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH,
	MAX_TOOL_CALLS_PER_TURN,
	MAX_TOOL_INPUT_JSON_LENGTH,
	MAX_TURN_PUBLISHED_TOOL_TEXT_LENGTH,
	classifyToolKind,
} from "../src/Protocol/SessionFields.ts"
import {
	boundToolEvents,
	toolUseId,
	toolUseOf,
	turnCalls,
} from "../src/Protocol/ToolEventBounds.ts"
import {
	machineTimeIn,
	piWorkspaceExtension,
	totalMachineTime,
} from "../src/Workspace/PiWorkspace.ts"
import type { ToolResultFile } from "../src/Workspace/ToolResultFiles.ts"

describe("ToolEventBounds and McpToolResult bounds", () => {
	it("parses valid tool_use IDs and rejects malformed identifiers", () => {
		expect(toolUseId(3, 12)).toBe("tu_3_12")
		expect(toolUseOf("tu_3_12")).toEqual({ turn: 3, task_id: 12 })
		expect(toolUseOf("tu_0_0")).toEqual({ turn: 0, task_id: 0 })
		expect(toolUseOf("tu_01_2")).toBeUndefined()
		expect(toolUseOf("tu_-1_2")).toBeUndefined()
		expect(toolUseOf("tu_1_2_3")).toBeUndefined()
		expect(toolUseOf("bad_1_2")).toBeUndefined()
	})

	it("caps admitted tool calls per turn and keeps re-admission idempotent", () => {
		const calls = turnCalls()
		for (let i = 0; i < MAX_TOOL_CALLS_PER_TURN; i += 1) {
			expect(calls.admit(i)).toBe(true)
		}
		// Existing task IDs remain admitted; new ones beyond the cap are refused.
		expect(calls.admit(0)).toBe(true)
		expect(calls.admit(MAX_TOOL_CALLS_PER_TURN)).toBe(false)
		expect(calls.admitted()).toHaveLength(MAX_TOOL_CALLS_PER_TURN)
	})

	it("reports no more machine time than passed for calls that ran side by side", () => {
		const at = (second: number) => `2026-01-01T00:00:0${second}.000Z`
		const call = { started_at: at(0), duration_ms: 1500 }
		expect(totalMachineTime([call, call, call, call])).toEqual(call)
		expect(
			totalMachineTime([
				{ started_at: at(2), duration_ms: 4000 },
				{ started_at: at(1), duration_ms: 3000, setup_ms: 500 },
			]),
		).toEqual({ started_at: at(1), duration_ms: 5000, setup_ms: 500 })
		// Calls that ran one after another keep their sum, without the time between them.
		expect(totalMachineTime([call, { started_at: at(5), duration_ms: 1000 }])).toEqual({
			started_at: at(0),
			duration_ms: 2500,
		})
	})

	it("carries the machine time a workspace tool reported onto its result, failed or not", async () => {
		const machine = { started_at: "2026-01-01T00:00:00.000Z", duration_ms: 1004 }
		const ran = (name: string) =>
			piWorkspaceExtension(
				[{ name, description: name, parameters: { type: "object" } }],
				undefined,
				async () => ({
					content: [{ type: "text", text: "[Stopped after 1 seconds.]" }],
					isError: true,
					...(name === "bash" ? { machine } : {}),
				}),
			).tools?.[0]?.execute({}, { callId: "call_1", taskId: 1 } as never, {} as never)
		const [inMachine, stored] = await Promise.all([ran("bash"), ran("read")])
		expect(stored).toEqual({ output: [expect.anything()], isError: true })
		expect(machineTimeIn(inMachine?.details)).toEqual(machine)
		expect(machineTimeIn({ checkfu_machine: { duration_ms: -1 } })).toBeUndefined()
		expect(totalMachineTime([])).toBeUndefined()
		expect(
			totalMachineTime([machine, { started_at: "2025-12-31T23:59:59.000Z", duration_ms: 6 }]),
		).toEqual({ started_at: "2025-12-31T23:59:59.000Z", duration_ms: 1010 })
		expect(
			totalMachineTime([
				{ ...machine, setup_ms: 900 },
				{ started_at: "2025-12-31T23:59:59.000Z", duration_ms: 6, setup_ms: 100 },
			]),
		).toEqual({ started_at: "2025-12-31T23:59:59.000Z", duration_ms: 1010, setup_ms: 1000 })

		const bounds = boundToolEvents(1)
		for (const [id, task_id] of [
			["call_1", 1],
			["call_2", 2],
		] as const) {
			bounds.use({ id, name: "bash", input: {} })
			bounds.result({
				id,
				task_id,
				content: [],
				is_error: true,
				...(task_id === 1 ? { machine: machineTimeIn(inMachine?.details)! } : {}),
			})
		}
		const results = bounds.events().filter((event) => event.type === "tool_result")
		expect(results.map((event) => event.machine)).toEqual([machine, undefined])
	})

	it("keeps the machine time of two calls in one reply that share a call id", () => {
		const machine = (duration_ms: number) => ({
			started_at: "2026-01-01T00:00:00.000Z",
			duration_ms,
		})
		const bounds = boundToolEvents(1)
		bounds.use({ id: "same", name: "bash", input: { command: "one" } })
		bounds.use({ id: "same", name: "build", input: { command: "two" } })
		const ran = { content: [{ type: "text" as const, text: "ok" }], is_error: false }
		bounds.result({ ...ran, id: "same", name: "build", task_id: 8, machine: machine(600) })
		bounds.result({ ...ran, id: "same", name: "bash", task_id: 7, machine: machine(500) })
		// Which arguments belong to which result is unknown, so they are left out.
		const expected = (task: number, name: string, duration_ms: number) => [
			{
				type: "tool_use",
				tool_use_id: toolUseId(1, task),
				name,
				tool_kind: classifyToolKind(name, undefined),
				input: {},
				truncated: true,
			},
			{
				type: "tool_result",
				tool_use_id: toolUseId(1, task),
				...ran,
				machine: machine(duration_ms),
			},
		]
		expect(bounds.events()).toEqual([...expected(8, "build", 600), ...expected(7, "bash", 500)])
		expect(bounds.complete()).toBe(false)
	})

	it("lists a subagent's calls before the result of the subagent call that started it", () => {
		const bounds = boundToolEvents(1)
		// The engine reads the parent's transcript first, then each child's.
		bounds.use({ id: "call_parent", name: "subagent", input: { task: "list" } })
		bounds.result({ id: "call_parent", task_id: 15, content: [], is_error: false })
		bounds.use({ id: "call_other", name: "read", input: {} })
		bounds.result({ id: "call_other", task_id: 16, content: [], is_error: false })
		bounds.round()
		bounds.use({ id: "call_child", name: "ls", input: {}, subagent_id: toolUseId(1, 15) })
		bounds.result({ id: "call_child", task_id: 17, content: [], is_error: false })
		expect(
			bounds
				.events()
				.map(
					(event) =>
						`${event.type} ${event.tool_use_id}${event.subagent_id === undefined ? "" : " child"}`,
				),
		).toEqual([
			"tool_use tu_1_15",
			"tool_use tu_1_17 child",
			"tool_result tu_1_17 child",
			"tool_result tu_1_15",
			"tool_use tu_1_16",
			"tool_result tu_1_16",
		])
	})

	it("truncates oversized inputs and results, enforces turn text budget, and ignores ambiguous duplicate call IDs", () => {
		const bounds = boundToolEvents(2, (name) =>
			name === "mcp_search"
				? { server: "docs", tool: "search", title: "Search Docs", permission: "allow" }
				: undefined,
		)

		// Oversized tool input is omitted with truncated=true; oversized result is clamped.
		bounds.use({
			id: "call_big",
			name: "mcp_search",
			input: { payload: "x".repeat(MAX_TOOL_INPUT_JSON_LENGTH + 50) },
		})
		bounds.result({
			id: "call_big",
			task_id: 1,
			content: [{ type: "text", text: "y".repeat(MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH + 500) }],
			is_error: false,
		})

		// Duplicate open IDs in the same round are treated as ambiguous and dropped cleanly.
		bounds.use({ id: "dup", name: "bash", input: { cmd: "echo 1" } })
		bounds.use({ id: "dup", name: "bash", input: { cmd: "echo 2" } })
		bounds.result({
			id: "dup",
			task_id: 2,
			content: [{ type: "text", text: "1" }],
			is_error: false,
		})
		bounds.result({
			id: "dup",
			task_id: 3,
			content: [{ type: "text", text: "2" }],
			is_error: false,
		})

		// Exhaust remaining per-turn published text budget across repeated tool results.
		const roundsNeeded = Math.ceil(
			MAX_TURN_PUBLISHED_TOOL_TEXT_LENGTH / MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH,
		)
		for (let i = 0; i < roundsNeeded; i += 1) {
			bounds.use({ id: `call_${i}`, name: "bash", input: { i } })
			bounds.result({
				id: `call_${i}`,
				task_id: 10 + i,
				content: [{ type: "text", text: "z".repeat(MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH) }],
				is_error: false,
			})
		}

		const events = bounds.events()
		const firstUse = events[0]
		const firstResult = events[1]
		expect(firstUse).toMatchObject({
			type: "tool_use",
			tool_use_id: "tu_2_1",
			name: "search",
			mcp_server_name: "docs",
			evaluated_permission: "allow",
			input: {},
			truncated: true,
		})
		expect(firstResult).toMatchObject({
			type: "tool_result",
			tool_use_id: "tu_2_1",
			mcp: true,
			truncated: true,
		})
		if (firstResult?.type === "tool_result") {
			expect(firstResult.content[0]?.text.length).toBe(MAX_PUBLISHED_TOOL_RESULT_TEXT_LENGTH)
		}

		const totalResultChars = events
			.filter((event) => event.type === "tool_result")
			.flatMap((event) => event.content)
			.reduce((sum, block) => sum + block.text.length, 0)
		expect(totalResultChars).toBeLessThanOrEqual(MAX_TURN_PUBLISHED_TOOL_TEXT_LENGTH)
	})

	it("bounds published MCP results and spills oversized content and images to workspace files", async () => {
		const published = publishedMcpResult({
			ok: true,
			isError: false,
			content: [
				{ type: "image", mimeType: "image/png", data: Base64.encode(new Uint8Array([1, 2, 3])) },
			],
			structuredContent: { items: [1, 2, 3] },
		})
		expect(published.truncated).toBe(true)
		expect(published.content.map((b) => b.text)).toEqual(['{"items":[1,2,3]}', "[image/png image]"])

		const savedFiles: Array<ToolResultFile> = []
		const largeStructured = { rows: Array.from({ length: 400 }, (_, i) => `item_${i}_value`) }
		const prepared = await prepareMcpToolResult(
			{
				ok: true,
				isError: false,
				content: [
					{ type: "text", text: '{"huge":true}' },
					{ type: "image", mimeType: "image/png", data: Base64.encode(new Uint8Array([9, 8, 7])) },
					{ type: "image", mimeType: "image/svg+xml", data: Base64.encode(new Uint8Array([1])) },
				],
				structuredContent: largeStructured,
			},
			{ turn: 4, taskId: 7 },
			async (files) => {
				savedFiles.push(...files)
				return true
			},
			false,
			() => false,
		)
		expect(savedFiles.map((file) => file.name)).toEqual([
			"2.png",
			"structured.json",
			"content.json",
		])
		expect(prepared.isError).toBe(false)
		expect(prepared.truncated).toBe(true)
		expect(prepared.full).toBe("/workspace/.checkfu/tool-results/4/7/content.json")
		expect(prepared.preface.some((b) => b.text.includes("1 tool result images exceeded"))).toBe(
			true,
		)

		// When saving result files fails, prepareMcpToolResult marks the call errored and truncated.
		const failedSave = await prepareMcpToolResult(
			{
				ok: true,
				isError: false,
				content: [{ type: "text", text: "large output" }],
			},
			{ turn: 4, taskId: 8 },
			async () => false,
			false,
			() => false,
		)
		expect(failedSave.isError).toBe(true)
		expect(failedSave.truncated).toBe(true)
		expect(failedSave.full).toBeUndefined()
	})

	it("shows the first lines of a spilled JSON result and of large structured content beside their paths", async () => {
		const rows = Array.from({ length: 3000 }, (_, i) => ({ id: i, name: `row ${i}` }))
		const pretty = JSON.stringify({ rows }, null, 2)
		const prepared = await prepareMcpToolResult(
			{
				ok: true,
				isError: false,
				content: [{ type: "text", text: pretty }],
				structuredContent: { rows },
			},
			{ turn: 2, taskId: 5 },
			() => Promise.resolve(true),
			false,
			() => false,
		)
		const preface = prepared.preface.map(({ text }) => text)
		const whole = preface.find((text) => text.startsWith("Full tool result"))
		expect(whole).toContain("/workspace/.checkfu/tool-results/2/5/content.json")
		expect(whole?.split("\n").slice(1)).toEqual(pretty.split("\n").slice(0, 20))
		const structured = preface.find((text) => text.startsWith("Structured tool result"))
		expect(structured).toContain("/workspace/.checkfu/tool-results/2/5/structured.json")
		expect(structured?.split("\n")[1]).toBe(JSON.stringify({ rows }).slice(0, 2048))
		for (const text of preface) {
			expect(new TextEncoder().encode(text).byteLength).toBeLessThan(2400)
		}

		const plain = await prepareMcpToolResult(
			{ ok: true, isError: false, content: [{ type: "text", text: "line\n".repeat(5000) }] },
			{ turn: 2, taskId: 6 },
			() => Promise.resolve(true),
			false,
			() => false,
		)
		expect(plain.preface.map(({ text }) => text)).toEqual([
			`Full tool result (25000 bytes): /workspace/.checkfu/tool-results/2/6/content.txt`,
		])

		const fits = await prepareMcpToolResult(
			{ ok: true, isError: false, content: [{ type: "text", text: "small" }] },
			{ turn: 2, taskId: 7 },
			() => Promise.resolve(true),
			false,
			() => true,
		)
		expect(fits.preface).toEqual([])
		expect(fits.content).toEqual([{ type: "text", text: "small" }])
	})
})
