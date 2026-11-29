import type { JsonSession, JsonSessionEvent } from "@checkfu/sdk/client"
import { afterEach, expect, it, vi } from "vitest"
import { loadSessionTrace } from "../src/session-diagnostics.ts"
import { modelRequestsOf, toolElapsedOf } from "../src/session-timing.ts"

const at = "2026-11-28T12:00:00.000Z"
const session: JsonSession = {
	type: "session",
	id: "sess_trace",
	title: "Fix the parser",
	status: "idle",
	turn: 1,
	agent: {
		type: "agent",
		id: "agent_1",
		version: 2,
		name: "Developer",
		model: { id: "fixture" },
		system: null,
		description: null,
		tools: [],
		mcp_servers: [],
	},
	environment_id: "env_1",
	resources: [],
	mcp_server_credentials: [],
	usage: {
		input_tokens: 10,
		output_tokens: 4,
		cache_read_input_tokens: 20,
		cache_creation_input_tokens: 30,
	},
	created_at: at,
	updated_at: at,
	archived_at: null,
}
const envelope = (seq: number, time = at) => ({
	id: `evt_${seq}`,
	seq,
	created_at: time,
	processed_at: time,
})
const message = (seq: number): JsonSessionEvent => ({
	...envelope(seq),
	type: "user.message",
	content: [{ type: "text", text: `Message ${seq}` }],
})

afterEach(() => vi.unstubAllGlobals())

it("captures every history page in sequence while excluding events appended after its cutoff", async () => {
	const requested: Array<string | null> = []
	vi.stubGlobal("fetch", async (input: string) => {
		const url = new URL(input, "https://app.test")
		if (!url.pathname.endsWith("/events")) {
			return Response.json(session)
		}
		const page = url.searchParams.get("page")
		requested.push(page)
		if (page === null) {
			return Response.json({ data: [message(5), message(4)], next_page: "older-a" })
		}
		if (page === "older-a") {
			return Response.json({ data: [message(3), message(2)], next_page: "older-b" })
		}
		return Response.json({ data: [message(6), message(1)], next_page: null })
	})
	const trace = await loadSessionTrace(session.id, new AbortController().signal)
	expect(requested).toEqual([null, "older-a", "older-b"])
	expect(trace.through_seq).toBe(5)
	expect(trace.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5])
	expect(trace.session.agent.version).toBe(2)
	expect(trace.session.usage).toEqual(session.usage)
})

it("stops on a repeated history cursor instead of exporting a partial or duplicated trace", async () => {
	let pages = 0
	vi.stubGlobal("fetch", async (input: string) => {
		if (!input.includes("/events")) {
			return Response.json(session)
		}
		pages += 1
		return Response.json({ data: [message(pages === 1 ? 2 : 1)], next_page: "repeated" })
	})
	await expect(loadSessionTrace(session.id, new AbortController().signal)).rejects.toThrow(
		"repeated a page",
	)
	expect(pages).toBe(2)
})

it("continues through an empty page without discarding older history", async () => {
	vi.stubGlobal("fetch", async (input: string) => {
		const url = new URL(input, "https://app.test")
		if (!url.pathname.endsWith("/events")) {
			return Response.json(session)
		}
		return Response.json(
			url.searchParams.has("page")
				? { data: [message(2), message(1)], next_page: null }
				: { data: [], next_page: "older" },
		)
	})
	const trace = await loadSessionTrace(session.id, new AbortController().signal)
	expect(trace.through_seq).toBe(2)
	expect(trace.events.map((event) => event.seq)).toEqual([1, 2])
})

it("stops collecting history after cancellation", async () => {
	const controller = new AbortController()
	let pages = 0
	vi.stubGlobal("fetch", async (input: string) => {
		if (!input.includes("/events")) {
			return Response.json(session)
		}
		pages += 1
		controller.abort()
		return Response.json({ data: [message(2)], next_page: "older" })
	})
	await expect(loadSessionTrace(session.id, controller.signal)).rejects.toThrow()
	expect(pages).toBe(1)
})

it("pairs model and tool timestamps by identity, includes approval wait, and leaves unfinished calls without a duration", () => {
	const events: ReadonlyArray<JsonSessionEvent> = [
		{ ...envelope(1), type: "span.model_request_start", model_request_start_id: "request-a" },
		{
			...envelope(2, "2026-11-28T12:00:00.250Z"),
			type: "span.model_request_end",
			model_request_start_id: "request-a",
			model_usage: { input_tokens: 3, output_tokens: 2 },
			is_error: false,
		},
		{
			...envelope(3),
			type: "agent.mcp_tool_use",
			tool_use_id: "docs",
			name: "search",
			mcp_server_name: "docs",
			input: { query: "parser" },
			evaluated_permission: "ask",
		},
		{
			...envelope(4, "2026-11-28T12:00:05.000Z"),
			type: "user.tool_confirmation",
			tool_use_id: "docs",
			result: "allow",
		},
		{
			...envelope(5, "2026-11-28T12:00:05.500Z"),
			type: "agent.mcp_tool_result",
			tool_use_id: "docs",
			content: [{ type: "text", text: "Found" }],
			is_error: false,
		},
		{ ...envelope(6), type: "span.model_request_start", model_request_start_id: "request-b" },
		{
			...envelope(7),
			type: "agent.tool_use",
			tool_use_id: "unfinished",
			name: "bash",
			input: { command: "test" },
		},
	]
	expect(modelRequestsOf(events).map((request) => [request.id, request.elapsed_ms])).toEqual([
		["request-a", 250],
		["request-b", null],
	])
	expect([...toolElapsedOf(events)]).toEqual([["docs", 5500]])
})

it("keeps unavailable processing timestamps distinct from a zero-duration completed call", () => {
	const events: ReadonlyArray<JsonSessionEvent> = [
		{
			...envelope(1),
			processed_at: null,
			type: "span.model_request_start",
			model_request_start_id: "request",
		},
		{
			...envelope(2),
			type: "span.model_request_end",
			model_request_start_id: "request",
			model_usage: { input_tokens: 0, output_tokens: 0 },
			is_error: false,
		},
		{
			...envelope(3),
			processed_at: null,
			type: "agent.tool_use",
			tool_use_id: "call",
			name: "read",
			input: { path: "/workspace/input.ts" },
		},
		{
			...envelope(4),
			type: "agent.tool_result",
			tool_use_id: "call",
			is_error: false,
			content: [{ type: "text", text: "source" }],
		},
	]
	expect(modelRequestsOf(events)).toMatchObject([{ completed: true, elapsed_ms: null }])
	expect([...toolElapsedOf(events)]).toEqual([])
})
