import { describe, expect, it } from "vitest"
import {
	assertManagedToolBoundary,
	collectPagedSessionEvents,
} from "./workerd/ToolContractBoundary.ts"
import type { ExpectedManagedCall, SessionEventPage } from "./workerd/ToolContractBoundary.ts"
import type { SessionEventItem } from "./workerd/WorkerdStack.ts"

const SERVER = "contract_small"
const LIMIT = 64

const echoCalls = (count: number): ReadonlyArray<ExpectedManagedCall> =>
	Array.from({ length: count }, (_, index) => ({
		name: "echo",
		arguments: { text: `managed-${String(index + 1).padStart(2, "0")}` },
	}))

type BoundaryTestEvent = SessionEventItem & {
	readonly error?: {
		readonly type: string
		readonly retry_status: { readonly type: string }
	}
}

const buildTranscript = (options: {
	readonly mode: "exact" | "limit"
	readonly echoCount: number
	readonly discoveryToolName?: string
	readonly observedNativeTools?: number
}): ReadonlyArray<BoundaryTestEvent> => {
	const events: Array<BoundaryTestEvent> = []
	let seq = 0
	const push = (event: Omit<BoundaryTestEvent, "id" | "seq">) => {
		seq += 1
		events.push({ id: `evt_${seq}`, seq, ...event })
	}

	push({ type: "user.message", content: [{ type: "text", text: "prompt" }] })

	for (let index = 0; index < (options.observedNativeTools ?? 0); index += 1) {
		const id = `tu_1_10000${index + 1}`
		push({ type: "agent.tool_use", tool_use_id: id, name: "read", input: { path: "/workspace/a" } })
		push({
			type: "agent.tool_result",
			tool_use_id: id,
			is_error: false,
			content: [{ type: "text", text: "ok" }],
		})
	}

	let nextTask = 1
	if (options.discoveryToolName !== undefined) {
		const id = `tu_1_${nextTask}`
		nextTask += 1
		push({
			type: "agent.tool_use",
			tool_use_id: id,
			name: options.discoveryToolName,
			input: { query: "echo" },
		})
		push({
			type: "agent.tool_result",
			tool_use_id: id,
			is_error: false,
			content: [{ type: "text", text: "mcp__contract_small__echo" }],
		})
	}

	for (const call of echoCalls(options.echoCount)) {
		const id = `tu_1_${nextTask}`
		nextTask += 1
		push({
			type: "agent.mcp_tool_use",
			tool_use_id: id,
			name: call.name,
			mcp_server_name: SERVER,
			input: call.arguments,
		})
		push({
			type: "agent.mcp_tool_result",
			tool_use_id: id,
			is_error: false,
			content: [{ type: "text", text: `echo:${call.arguments.text}:scripted-1` }],
		})
	}

	if (options.mode === "exact") {
		push({
			type: "agent.message",
			content: [{ type: "text", text: "The managed-call-exact contract held." }],
		})
		push({ type: "session.status_idle", stop_reason: { type: "end_turn" } })
	} else {
		push({
			type: "session.error",
			error: { type: "tool_limit", retry_status: { type: "exhausted" } },
		})
		push({ type: "session.status_idle", stop_reason: { type: "retries_exhausted" } })
	}

	return events
}

const paginate = (
	events: ReadonlyArray<SessionEventItem>,
	pageSize = 100,
): ((cursor?: string) => Promise<SessionEventPage>) => {
	return async (cursor) => {
		const offset = cursor === undefined ? 0 : Number(cursor)
		const slice = events.slice(offset, offset + pageSize)
		const nextOffset = offset + slice.length
		return {
			data: slice,
			next_page: nextOffset < events.length ? String(nextOffset) : null,
		}
	}
}

describe("ToolContractBoundary acceptance assertions", () => {
	it("accepts exact 64-call completion and paged readback (including excluded native observed calls)", async () => {
		const events = buildTranscript({ mode: "exact", echoCount: 64, observedNativeTools: 3 })
		const paged = await collectPagedSessionEvents(paginate(events))
		expect(paged.pages).toHaveLength(2)
		assertManagedToolBoundary({
			events: paged.events,
			physicalCalls: echoCalls(64),
			expectedEchoCalls: echoCalls(64),
			serverName: SERVER,
			managedLimit: LIMIT,
			mode: "exact",
			expectedReply: "The managed-call-exact contract held.",
		})
	})

	it("accepts Pi discovery + 63 MCP calls = 64 host-managed calls on overflow", async () => {
		const events = buildTranscript({
			mode: "limit",
			echoCount: 63,
			discoveryToolName: "tool_search",
		})
		const paged = await collectPagedSessionEvents(paginate(events))
		assertManagedToolBoundary({
			events: paged.events,
			physicalCalls: echoCalls(63),
			expectedEchoCalls: echoCalls(63),
			serverName: SERVER,
			managedLimit: LIMIT,
			mode: "limit",
			discoveryToolName: "tool_search",
		})
	})

	it("rejects an off-by-one execution regression (63 physical calls instead of 64)", () => {
		const events = buildTranscript({ mode: "exact", echoCount: 64 })
		expect(() =>
			assertManagedToolBoundary({
				events,
				physicalCalls: echoCalls(63),
				expectedEchoCalls: echoCalls(64),
				serverName: SERVER,
				managedLimit: LIMIT,
				mode: "exact",
				expectedReply: "The managed-call-exact contract held.",
			}),
		).toThrow()
	})

	it("rejects a leaked 65th physical tool effect on overflow", () => {
		const events = buildTranscript({ mode: "limit", echoCount: 64 })
		expect(() =>
			assertManagedToolBoundary({
				events,
				physicalCalls: echoCalls(65),
				expectedEchoCalls: echoCalls(64),
				serverName: SERVER,
				managedLimit: LIMIT,
				mode: "limit",
			}),
		).toThrow()
	})

	it("rejects duplicate tool_use_id values across the 64 retained pairs", () => {
		const events = [...buildTranscript({ mode: "limit", echoCount: 64 })]
		const useIndex = events.findIndex(({ type }) => type === "agent.mcp_tool_use")
		const secondUseIndex = events.findIndex(
			({ type }, index) => type === "agent.mcp_tool_use" && index > useIndex,
		)
		const firstId = events[useIndex]?.tool_use_id
		const secondUse = events[secondUseIndex]
		if (firstId !== undefined && secondUse !== undefined) {
			events[secondUseIndex] = { ...secondUse, tool_use_id: firstId }
		}
		expect(() =>
			assertManagedToolBoundary({
				events,
				physicalCalls: echoCalls(64),
				expectedEchoCalls: echoCalls(64),
				serverName: SERVER,
				managedLimit: LIMIT,
				mode: "limit",
			}),
		).toThrow()
	})

	it("rejects duplicated events across a pagination boundary", async () => {
		const events = buildTranscript({ mode: "limit", echoCount: 64 })
		await expect(
			collectPagedSessionEvents(async (cursor) =>
				cursor === undefined
					? { data: events.slice(0, 100), next_page: "p2" }
					: { data: events.slice(99), next_page: null },
			),
		).rejects.toThrow(/Duplicate event id/u)
	})

	it("rejects dropped events at a pagination boundary", async () => {
		const events = buildTranscript({ mode: "limit", echoCount: 64 })
		const paged = await collectPagedSessionEvents(async (cursor) =>
			cursor === undefined
				? { data: events.slice(0, 100), next_page: "p2" }
				: { data: events.slice(101), next_page: null },
		)
		expect(() =>
			assertManagedToolBoundary({
				events: paged.events,
				physicalCalls: echoCalls(64),
				expectedEchoCalls: echoCalls(64),
				serverName: SERVER,
				managedLimit: LIMIT,
				mode: "limit",
			}),
		).toThrow()
	})

	it("rejects a repeated pagination cursor", async () => {
		const events = buildTranscript({ mode: "limit", echoCount: 64 })
		await expect(
			collectPagedSessionEvents(async (cursor) =>
				cursor === undefined
					? { data: events.slice(0, 100), next_page: "stuck" }
					: { data: events.slice(100), next_page: "stuck" },
			),
		).rejects.toThrow(/repeated pagination cursor/u)
	})

	it("rejects truncated pagination that drops trailing pages", async () => {
		const events = buildTranscript({ mode: "limit", echoCount: 64 })
		await expect(
			collectPagedSessionEvents(async () => ({
				data: events.slice(0, 100),
				next_page: null,
			})),
		).rejects.toThrow()
	})
})
