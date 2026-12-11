import { expect } from "vitest"
import type { SessionEventItem } from "./WorkerdStack.ts"

export interface SessionEventPage {
	readonly data: ReadonlyArray<SessionEventItem>
	readonly next_page: string | null
}

export interface ExpectedManagedCall {
	readonly name: string
	readonly arguments: { readonly text: string }
}

export const collectPagedSessionEvents = async (
	fetchPage: (page?: string) => Promise<SessionEventPage>,
	pageLimit = 100,
): Promise<{
	readonly events: ReadonlyArray<SessionEventItem>
	readonly pages: ReadonlyArray<SessionEventPage>
}> => {
	const pages: Array<SessionEventPage> = []
	const events: Array<SessionEventItem> = []
	const seenCursors = new Set<string>()
	const seenIds = new Set<string>()
	let previousSeq = 0
	let cursor: string | undefined

	for (;;) {
		const page = await fetchPage(cursor)
		if (pages.length === 0) {
			expect(page.data).toHaveLength(pageLimit)
			expect(typeof page.next_page === "string" && page.next_page.length > 0).toBe(true)
		} else {
			expect(page.data.length).toBeGreaterThan(0)
			expect(page.data.length).toBeLessThanOrEqual(pageLimit)
		}
		pages.push(page)
		for (const event of page.data) {
			expect(seenIds.has(event.id), `Duplicate event id ${event.id} across pages`).toBe(false)
			seenIds.add(event.id)
			expect(
				event.seq,
				`Expected strictly increasing seq after ${previousSeq}, got ${event.seq}`,
			).toBeGreaterThan(previousSeq)
			previousSeq = event.seq
			events.push(event)
		}
		if (page.next_page === null) {
			break
		}
		expect(
			page.next_page.length > 0 && !seenCursors.has(page.next_page),
			`Invalid or repeated pagination cursor: ${page.next_page}`,
		).toBe(true)
		seenCursors.add(page.next_page)
		cursor = page.next_page
	}

	expect(pages.length).toBeGreaterThanOrEqual(2)
	return { events, pages }
}

export const assertManagedToolBoundary = (options: {
	readonly events: ReadonlyArray<SessionEventItem>
	readonly physicalCalls: ReadonlyArray<{ readonly name: string; readonly arguments: unknown }>
	readonly expectedEchoCalls: ReadonlyArray<ExpectedManagedCall>
	readonly serverName: string
	readonly managedLimit: number
	readonly mode: "exact" | "limit"
	readonly discoveryToolName?: string | undefined
	readonly expectedReply?: string | undefined
	readonly diagnostic?: string | undefined
}) => {
	const {
		events,
		physicalCalls,
		expectedEchoCalls,
		serverName,
		managedLimit,
		mode,
		discoveryToolName,
		expectedReply,
		diagnostic,
	} = options

	if (mode === "exact") {
		expect(
			events.findLast(({ type }) => type === "session.status_idle")?.stop_reason?.type,
			diagnostic,
		).toBe("end_turn")
		expect(
			events.filter(({ type }) => type === "session.error"),
			diagnostic,
		).toEqual([])
		expect(
			events.findLast(({ type }) => type === "agent.message")?.content?.[0]?.text,
			diagnostic,
		).toBe(expectedReply)
	} else {
		expect(
			events.findLast(({ type }) => type === "session.status_idle")?.stop_reason?.type,
			diagnostic,
		).toBe("retries_exhausted")
		expect(
			events.filter(({ type }) => type === "session.error"),
			diagnostic,
		).toMatchObject([{ error: { type: "tool_limit", retry_status: { type: "exhausted" } } }])
	}

	expect(physicalCalls, diagnostic).toEqual(expectedEchoCalls)

	const discoveryIds: Array<string> = []
	if (discoveryToolName !== undefined) {
		const discoveryUses = events.filter(
			({ type, name }) => type === "agent.tool_use" && name === discoveryToolName,
		)
		expect(discoveryUses, diagnostic).toHaveLength(1)
		const discoveryUse = discoveryUses[0]
		const discoveryId = discoveryUse?.tool_use_id
		expect(typeof discoveryId === "string" && discoveryId.length > 0, diagnostic).toBe(true)
		const discoveryResults = events.filter(
			({ type, tool_use_id }) => type === "agent.tool_result" && tool_use_id === discoveryId,
		)
		expect(discoveryResults, diagnostic).toHaveLength(1)
		expect(discoveryResults[0], diagnostic).toMatchObject({
			tool_use_id: discoveryId,
			is_error: false,
		})
		expect(discoveryResults[0]?.seq ?? 0, diagnostic).toBeGreaterThan(discoveryUse?.seq ?? 0)
		discoveryIds.push(discoveryId ?? "")
	}

	const uses = events.filter(({ type }) => type === "agent.mcp_tool_use")
	const results = events.filter(({ type }) => type === "agent.mcp_tool_result")
	expect(uses, diagnostic).toHaveLength(expectedEchoCalls.length)
	expect(results, diagnostic).toHaveLength(expectedEchoCalls.length)
	expect(uses, diagnostic).toMatchObject(
		expectedEchoCalls.map(({ name, arguments: input }) => ({
			name,
			input,
			mcp_server_name: serverName,
		})),
	)
	const mcpIds = uses.map(({ tool_use_id }) => tool_use_id)
	expect(
		mcpIds.every((id) => typeof id === "string" && id.length > 0),
		diagnostic,
	).toBe(true)
	expect(results, diagnostic).toMatchObject(
		uses.map(({ tool_use_id }) => ({ tool_use_id, is_error: false })),
	)

	let previousUseSeq = 0
	for (const [index, use] of uses.entries()) {
		const result = results[index]
		const expectedText = expectedEchoCalls[index]?.arguments.text ?? ""
		expect(use.seq, diagnostic).toBeGreaterThan(previousUseSeq)
		previousUseSeq = use.seq
		expect(result?.seq ?? 0, diagnostic).toBeGreaterThan(use.seq)
		expect(result?.content?.[0]?.text, diagnostic).toContain(`echo:${expectedText}:`)
	}

	const allManagedIds = [...discoveryIds, ...mcpIds]
	expect(allManagedIds, diagnostic).toHaveLength(managedLimit)
	expect(new Set(allManagedIds).size, diagnostic).toBe(managedLimit)

	expect(events.length, diagnostic).toBeGreaterThan(100)
	expect(new Set(events.map(({ id }) => id)).size, diagnostic).toBe(events.length)
	for (let index = 1; index < events.length; index += 1) {
		expect(events[index]?.seq ?? 0, diagnostic).toBeGreaterThan(events[index - 1]?.seq ?? 0)
	}
}
