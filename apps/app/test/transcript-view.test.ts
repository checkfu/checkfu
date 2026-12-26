import type { JsonSessionEvent } from "@checkfu/sdk/client"
import { accumulateSessionEvent } from "@checkfu/sdk/client"
import { describe, expect, it } from "vitest"
import { vaultCredentialPath } from "../src/effect-ui/Navigation.ts"
import { ReadSessionHistory } from "../src/effect-ui/SessionData.ts"
import { renderTranscript } from "./render-transcript.ts"

import {
	historyRowCount,
	historyRowMarkers,
	makeTranscriptFixture,
	previewEvents,
	renderedRowMarker,
	waitingCallName,
} from "./transcript-fixture.ts"

const reply = (seq: number, truncated: boolean): JsonSessionEvent => ({
	id: `evt_${seq}`,
	seq,
	type: "agent.message",
	created_at: "2026-11-24T00:00:00.000Z",
	processed_at: "2026-11-24T00:00:00.000Z",
	content: [{ type: "text", text: `reply ${seq}` }],
	...(truncated ? { truncated: true as const } : {}),
})

const budgetIdle = (
	seq: number,
	type: "budget_reached" | "budget_unavailable",
	budget_stop?: Extract<JsonSessionEvent, { type: "session.status_idle" }>["budget_stop"],
): JsonSessionEvent => ({
	id: `evt_${seq}`,
	seq,
	type: "session.status_idle",
	turn: seq,
	created_at: "2026-11-24T00:00:00.000Z",
	processed_at: "2026-11-24T00:00:00.000Z",
	stop_details: null,
	stop_reason: { type },
	...(budget_stop === undefined ? {} : { budget_stop }),
})

describe("transcript view", () => {
	it("names the budget that stopped a turn and how to let the next one run", async () => {
		const html = await renderTranscript([
			budgetIdle(1, "budget_unavailable", {
				reason: "unpriced_request",
				budget: { id: "bdg_team", name: "Team spend", scope_kind: "agent" },
			}),
			budgetIdle(2, "budget_reached", {
				reason: "limit_reached",
				budget: { id: "bdg_all", name: "All spend", scope_kind: "workspace" },
			}),
			budgetIdle(3, "budget_reached", { reason: "limit_reached", budget: null }),
			budgetIdle(4, "budget_unavailable"),
			budgetIdle(5, "budget_reached", {
				reason: "limit_reached",
				budget: null,
				limit: "automation_run",
			}),
			budgetIdle(6, "budget_unavailable", {
				reason: "unpriced_request",
				budget: null,
				limit: "session",
			}),
		])
		const lines = [...html.matchAll(/Turn \d ended[^<]*(?:<[^>]+>[^<]*<\/[^>]+>)?[^<]*/gu)].map(
			(match) => match[0].replaceAll(/<[^>]+>/gu, ""),
		)
		expect(lines).toEqual([
			"Turn 1 ended · The agent budget “Team spend” stopped it: a request of unknown price settled under it this window. An admin can raise its limit or pause it on the Budgets page. Then send a message to continue.",
			"Turn 2 ended · The workspace budget “All spend” reached its hard limit. An admin can raise its limit or pause it on the Budgets page. Then send a message to continue.",
			"Turn 3 ended · A spend limit of this session, its run or its parent session was reached. Raise the session's limit, or start a new run.",
			"Turn 4 ended · Model spend could not be confirmed. Review Model usage before continuing.",
			"Turn 5 ended · The workflow run's budget was reached. Raise the run budget on the automation whose run is spent, then rerun: a run keeps the budget it started with.",
			"Turn 6 ended · A request of unknown price ran under the session's spend limit. Remove the limit, then send a message to continue.",
		])
	})
	it("says where a turn ends that its reply does not match its output schema, and nothing when it does or is not known", async () => {
		const ended = (
			seq: number,
			output_grade?: Extract<JsonSessionEvent, { type: "session.status_idle" }>["output_grade"],
		): JsonSessionEvent => ({
			id: `evt_${seq}`,
			seq,
			type: "session.status_idle",
			turn: seq,
			created_at: "2026-11-24T00:00:00.000Z",
			processed_at: "2026-11-24T00:00:00.000Z",
			stop_details: null,
			stop_reason: { type: "end_turn" },
			...(output_grade === undefined ? {} : { output_grade }),
		})
		const html = await renderTranscript([
			ended(1, { status: "invalid", attempts: 3, errors: ["The reply is not valid JSON."] }),
			ended(2, { status: "valid", attempts: 1, errors: [] }),
			ended(3),
		])
		expect(
			[...html.replaceAll(/<[^>]+>/gu, "\n").matchAll(/Turn \d ended.*/gu)].map(([line]) => line),
		).toEqual([
			"Turn 1 ended · The reply does not match its output schema: The reply is not valid JSON.",
			"Turn 2 ended",
			"Turn 3 ended",
		])
	})
	it("names the person a message is from, and says You when it names no one", async () => {
		const message = (seq: number, actor?: string): JsonSessionEvent => ({
			id: `evt_${seq}`,
			seq,
			type: "user.message",
			created_at: "2026-11-24T00:00:00.000Z",
			processed_at: "2026-11-24T00:00:00.000Z",
			content: [{ type: "text", text: `message ${seq}` }],
			...(actor === undefined ? {} : { actor }),
		})
		const html = await renderTranscript([message(1, "user_42"), message(2), reply(3, false)])
		const text = html.replaceAll(/<[^>]+>/gu, " ").replaceAll(/\s+/gu, " ")
		expect(text).toContain("user_42 message 1 You message 2 Agent")
	})
	it("says that a message waits for a running session of the workspace, and its place in line", async () => {
		const html = await renderTranscript([
			{
				id: "evt_1",
				seq: 1,
				type: "session.status_queued",
				turn: 1,
				reason: "running_session_limit",
				position: 3,
				created_at: "2026-11-24T00:00:00.000Z",
				processed_at: "2026-11-24T00:00:00.000Z",
			},
		])
		expect(html).toContain(
			"Waiting for a running session of this workspace to finish. Place in line when sent: 3.",
		)
	})
	it("says which turn took a waiting message, and which mounts left with an agent version", async () => {
		const at = {
			created_at: "2026-11-24T00:00:00.000Z",
			processed_at: "2026-11-24T00:00:00.000Z",
		}
		const html = await renderTranscript([
			{
				id: "evt_1",
				seq: 1,
				type: "user.message_steered",
				steered_event_id: "evt_0",
				turn: 4,
				...at,
			},
			{
				id: "evt_0_requeued_4",
				seq: 4,
				type: "user.message_requeued",
				requeued_event_id: "evt_0",
				turn: 5,
				...at,
			},
			{
				id: "evt_2",
				seq: 2,
				type: "session.agent_updated",
				from_version: 1,
				to_version: 3,
				removed_resources: [
					{
						type: "memory_store",
						id: "sesrsc_1",
						memory_store_id: "memstore_1",
						access: "read_write",
						name: "Notes",
					},
				],
				...at,
			},
			{
				id: "evt_3",
				seq: 3,
				type: "session.agent_updated",
				from_version: 3,
				to_version: 2,
				removed_resources: [],
				...at,
			},
		])
		const text = html.replaceAll(/<[^>]+>/gu, "")
		expect(text).toContain("A waiting message was handed to turn 4.")
		expect(text).toContain("A message handed to this turn now waits for turn 5.")
		expect(text).toContain(
			"Moved from version 1 to version 3 of the agent. No longer mounted: Notes.",
		)
		expect(text).toContain("Moved from version 3 to version 2 of the agent.")
		expect(text.match(/No longer mounted/gu)).toHaveLength(1)
	})
	it("opens the bound account from a failed call, and from no other", async () => {
		const at = { created_at: "2026-11-24T00:00:00.000Z", processed_at: "2026-11-24T00:00:00.000Z" }
		const called = (
			seq: number,
			server: string,
			outcome: { readonly is_error: boolean; readonly rejected?: "blocked" },
		): ReadonlyArray<JsonSessionEvent> => [
			{
				...at,
				id: `evt_${seq}`,
				seq,
				type: "agent.mcp_tool_use",
				tool_use_id: `call_${seq}`,
				name: "lookup",
				mcp_server_name: server,
				input: {},
				evaluated_permission: "allow",
			},
			{
				...at,
				id: `evt_${seq + 1}`,
				seq: seq + 1,
				type: "agent.mcp_tool_result",
				tool_use_id: `call_${seq}`,
				content: [{ type: "text", text: "answer" }],
				...outcome,
			},
		]
		const accounts = ["docs", "billing", "wiki", "files"].map((mcp_server_name) => ({
			mcp_server_name,
			credential_id: `vcrd_${mcp_server_name}`,
			vault_id: "vlt_1",
		}))
		const withoutVault = { mcp_server_name: "older", credential_id: "vcrd_older" }
		const html = await renderTranscript(
			[
				...called(1, "docs", { is_error: true }),
				...called(3, "billing", { is_error: false }),
				...called(5, "wiki", { is_error: true, rejected: "blocked" }),
				...called(7, "public", { is_error: true }),
				...called(9, "older", { is_error: true }),
				...called(11, "files", { is_error: true }),
				{
					...at,
					id: "evt_13",
					seq: 13,
					type: "user.tool_confirmation",
					tool_use_id: "call_11",
					result: "deny",
				},
			],
			{ accounts: [...accounts, withoutVault] },
		)
		expect([...html.matchAll(/href="(\/vaults\/[^"]+)"/gu)].map((match) => match[1])).toEqual([
			vaultCredentialPath("vlt_1", "vcrd_docs"),
		])
		expect(html).toContain("Open current account in Vault (new tab) for docs")
	})

	it("marks only the replies reported as incomplete", async () => {
		const html = await renderTranscript([reply(1, false), reply(2, true)])
		expect(html.match(/This reply is incomplete\./gu)).toHaveLength(1)
		expect(html.indexOf("This reply is incomplete.")).toBeGreaterThan(html.indexOf("reply 2"))
	})
	it("keeps previews last and the cross-page answer on the waiting tool", async () => {
		const fixture = makeTranscriptFixture(100)
		const cursor = String(fixture.newest - fixture.pageSize)
		const events = ReadSessionHistory.items([
			{ page: fixture.page(), cursor: null },
			{ page: fixture.page(Number(cursor)), cursor },
		]).toReversed()
		const preview = previewEvents("evt_preview", "Partial response").reduce<
			ReturnType<typeof accumulateSessionEvent>
		>(accumulateSessionEvent, undefined)
		const html = await renderTranscript(events, { preview: preview ?? null, answers: true })
		const rows = html.match(/<li(?:\s[^>]*)?>.*?<\/li>/gsu) ?? []
		expect(rows).toHaveLength(historyRowCount(100) + 1)
		expect(rows.slice(0, -1).map((row) => row.match(renderedRowMarker)?.[0])).toEqual(
			historyRowMarkers(fixture.newest - 99, fixture),
		)
		expect(rows.at(-1)).toContain("Partial response")
		const actions = rows.filter((row) => row.includes("Send result"))
		expect(actions).toHaveLength(1)
		expect(actions[0]).toContain(waitingCallName)
	})
})
