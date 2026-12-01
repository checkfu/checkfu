import type { JsonSessionEvent } from "@checkfu/sdk/client"
import { accumulateSessionEvent } from "@checkfu/sdk/client"
import { describe, expect, it } from "vitest"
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

describe("transcript view", () => {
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
