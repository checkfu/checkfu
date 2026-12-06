import {
	boundToolEvents,
	toolCallCommandId,
	toolRecordsOf,
	toolResultCommandId,
	turnCalls,
} from "@checkfu/domain/Session/RecordToolEvents"
import type { ToolRecord, TurnCalls } from "@checkfu/domain/Session/RecordToolEvents"
import { MAX_TOOL_CALLS_PER_TURN } from "@checkfu/domain/Session/SessionTypes"
import type { ToolEvent } from "@checkfu/domain/Session/SessionTypes"
import { toolUseId } from "@checkfu/domain/Session/ToolEventBounds"
import { emptySessionFold, foldSessionEvents } from "@checkfu/sdk"
import type { SessionFoldEvent } from "@checkfu/sdk"
import fc from "fast-check"
import { describe, expect, it } from "vitest"

type Kind = "plain" | "ask" | "custom"
interface Made {
	readonly kind: Kind
	readonly allow: boolean
	readonly order: number
}

type Entry =
	| { readonly use: { readonly id: string; readonly name: string; readonly input: { n: number } } }
	| {
			readonly result: {
				readonly id: string
				readonly task_id: number
				readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
				readonly is_error: boolean
				readonly use_published?: true
			}
	  }

const NAMES: Record<Kind, string> = {
	plain: "read",
	ask: "mcp__docs__deploy",
	custom: "lookup_order",
}
const mcpToolOf = (name: string) =>
	name === NAMES.ask ? { server: "docs", tool: "deploy", permission: "ask" as const } : undefined

const wire = (event: ToolEvent): SessionFoldEvent =>
	event.type === "tool_use"
		? event.mcp_server_name === undefined
			? {
					type: "agent.tool_use",
					tool_use_id: event.tool_use_id,
					name: event.name,
					input: event.input,
				}
			: {
					type: "agent.mcp_tool_use",
					tool_use_id: event.tool_use_id,
					name: event.name,
					input: event.input,
					mcp_server_name: event.mcp_server_name,
				}
		: {
				type: event.mcp === true ? "agent.mcp_tool_result" : "agent.tool_result",
				tool_use_id: event.tool_use_id,
				content: [...event.content],
				is_error: event.is_error,
				...(event.truncated === true ? { truncated: true as const } : {}),
			}

const published = (
	record: ToolRecord,
): { readonly id: string; readonly events: Array<ToolEvent> } =>
	record.type === "result"
		? { id: toolResultCommandId(record.result.tool_use_id), events: [record.result] }
		: {
				id: toolCallCommandId(record.call.tool_use_id),
				events: [
					{
						type: "tool_use",
						tool_use_id: record.call.tool_use_id,
						name: record.call.name,
						input: record.call.input,
						...(record.call.input_truncated === true ? { truncated: true as const } : {}),
						...(record.call.mcp_server_name === undefined
							? {}
							: { mcp_server_name: record.call.mcp_server_name }),
					},
					{
						type: "tool_result",
						tool_use_id: record.call.tool_use_id,
						content: record.call.content,
						is_error: record.call.is_error,
						...(record.call.result_truncated === true ? { truncated: true as const } : {}),
						...(record.call.mcp_server_name === undefined ? {} : { mcp: true as const }),
					},
				],
			}

interface Ran {
	readonly log: ReadonlyArray<SessionFoldEvent>
	readonly fates: ReadonlyMap<string, "ran" | "denied" | "refused">
	readonly waited: ReadonlySet<string>
}

const runTurn = (rounds: ReadonlyArray<ReadonlyArray<Made>>, calls: TurnCalls): Ran => {
	const transcript: Array<Entry> = []
	const log: Array<SessionFoldEvent> = [{ type: "session.status_running", turn: 1 }]
	const sent = new Map<string, string>()
	const fates = new Map<string, "ran" | "denied" | "refused">()
	const waited = new Set<string>()
	let task = 0
	const read = () => {
		const bounds = boundToolEvents(1, mcpToolOf, calls)
		for (const entry of transcript) {
			if ("use" in entry) {
				bounds.use(entry.use)
			} else {
				bounds.result(entry.result)
			}
		}
		const events = bounds.events()
		const records = toolRecordsOf(events)
		expect(records.flatMap((record) => published(record).events)).toHaveLength(events.length)
		for (const record of records) {
			const { id, events: recorded } = published(record)
			const body = JSON.stringify(record)
			const before = sent.get(id)
			if (before === undefined) {
				sent.set(id, body)
				log.push(...recorded.map(wire))
			} else {
				expect(body).toBe(before)
			}
		}
	}
	for (const round of rounds) {
		const made = round.map((call) => ({ ...call, task: (task += 1) }))
		for (const call of made) {
			transcript.push({
				use: { id: `c${call.task}`, name: NAMES[call.kind], input: { n: call.task } },
			})
		}
		const parked: Array<(typeof made)[number]> = []
		const settle = (call: (typeof made)[number], text: string, is_error: boolean) =>
			transcript.push({
				result: {
					id: `c${call.task}`,
					task_id: call.task,
					content: [{ type: "text", text }],
					is_error,
					...(waited.has(toolUseId(1, call.task)) ? { use_published: true as const } : {}),
				},
			})
		for (const call of made.toSorted((a, b) => a.order - b.order)) {
			const id = toolUseId(1, call.task)
			if (call.kind === "plain") {
				fates.set(id, "ran")
				settle(call, "read", false)
			} else if (calls.admit(call.task)) {
				waited.add(id)
				parked.push(call)
			} else {
				fates.set(id, "refused")
				settle(call, "This turn has recorded its limit of tool calls.", true)
			}
		}
		if (parked.length === 0) {
			continue
		}
		read()
		for (const call of parked) {
			log.push(
				call.kind === "ask"
					? {
							type: "agent.mcp_tool_use",
							tool_use_id: toolUseId(1, call.task),
							name: "deploy",
							mcp_server_name: "docs",
							input: { n: call.task },
							evaluated_permission: "ask",
						}
					: {
							type: "agent.custom_tool_use",
							tool_use_id: toolUseId(1, call.task),
							name: NAMES.custom,
							input: { n: call.task },
						},
			)
		}
		log.push({
			type: "session.status_idle",
			usage: { input_tokens: 0, output_tokens: 0 },
			turn: 1,
			stop_reason: {
				type: "requires_action",
				event_ids: parked.map((call) => toolUseId(1, call.task)),
			},
		})
		for (const call of parked) {
			const id = toolUseId(1, call.task)
			if (call.kind === "custom") {
				log.push({
					type: "user.custom_tool_result",
					custom_tool_use_id: id,
					content: [{ type: "text", text: "shipped" }],
				})
				fates.set(id, "ran")
				settle(call, "shipped", false)
			} else {
				log.push({
					type: "user.tool_confirmation",
					tool_use_id: id,
					result: call.allow ? "allow" : "deny",
				})
				fates.set(id, call.allow ? "ran" : "denied")
				settle(call, call.allow ? "deployed" : "The user denied this call.", !call.allow)
			}
		}
		log.push({ type: "session.status_running", turn: 1 })
	}
	read()
	log.push({
		type: "session.status_idle",
		usage: { input_tokens: 0, output_tokens: 0 },
		turn: 1,
		stop_reason: { type: "end_turn" },
	})
	return { log, fates, waited }
}

const isUse = (event: SessionFoldEvent) =>
	event.type === "agent.tool_use" ||
	event.type === "agent.mcp_tool_use" ||
	event.type === "agent.custom_tool_use"
const isResult = (event: SessionFoldEvent) =>
	event.type === "agent.tool_result" || event.type === "agent.mcp_tool_result"
const idOf = (event: SessionFoldEvent): string =>
	"tool_use_id" in event && typeof event.tool_use_id === "string" ? event.tool_use_id : ""

const expectEveryUseHasItsOutcome = ({ log, fates, waited }: Ran) => {
	const uses = log.filter(isUse).map(idOf)
	const results = log.filter(isResult).map(idOf)
	expect(new Set(uses).size).toBe(uses.length)
	expect(new Set(results).size).toBe(results.length)
	expect(results.toSorted()).toEqual(uses.toSorted())
	expect(uses.length).toBeLessThanOrEqual(MAX_TOOL_CALLS_PER_TURN)
	for (const id of waited) {
		expect(uses).toContain(id)
	}
	for (const [id, fate] of fates) {
		if (fate === "refused") {
			expect(uses).not.toContain(id)
		}
	}
	const fold = foldSessionEvents(emptySessionFold("all"), log)
	expect(fold.turn.status).toBe("settled")
	for (const [id, call] of fold.calls) {
		expect(call.status, `${id} ${fates.get(id)}`).toBe(
			fates.get(id) === "denied" ? "denied" : "done",
		)
	}
	expect(fold.calls.size).toBe(uses.length)
}

const made = (kind: Kind, allow = true, order = 0): Made => ({ kind, allow, order })

describe("every tool use on the session log gets its outcome", () => {
	it("keeps the result of a call approved after the turn's other calls filled its limit", () => {
		const ran = runTurn(
			[Array.from({ length: MAX_TOOL_CALLS_PER_TURN }, () => made("plain")), [made("ask")]],
			turnCalls(),
		)
		expectEveryUseHasItsOutcome(ran)
		expect([...ran.fates.values()].filter((fate) => fate === "refused")).toEqual([])
	})

	it("refuses a call that would wait once every place is taken, and publishes nothing for it", () => {
		const ran = runTurn(
			[
				[made("ask")],
				[
					...Array.from({ length: MAX_TOOL_CALLS_PER_TURN + 6 }, () => made("plain")),
					made("custom"),
				],
				[made("ask"), made("custom")],
				[made("plain")],
			],
			turnCalls(),
		)
		expectEveryUseHasItsOutcome(ran)
		expect([...ran.fates.values()].filter((fate) => fate === "refused")).toHaveLength(2)
	})

	it("holds for any turn, well past the limit, whichever calls wait and whenever it is read", () => {
		const call = fc.record({
			kind: fc.constantFrom<Kind>("plain", "plain", "plain", "ask", "custom"),
			allow: fc.boolean(),
			order: fc.nat(1000),
		})
		const rounds = fc.array(fc.array(call, { minLength: 1, maxLength: 40 }), {
			minLength: 1,
			maxLength: 12,
		})
		fc.assert(
			fc.property(rounds, (turn) => {
				expectEveryUseHasItsOutcome(runTurn(turn, turnCalls()))
			}),
			{ numRuns: 200 },
		)
	}, 120_000)
})
