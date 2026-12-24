import { expect, it } from "@effect/vitest"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import { readTurnTrace } from "../src/Session/TurnTrace.ts"

it("scopes repeated model and tool IDs to a turn within the caller trace", () =>
	Effect.runPromise(
		Effect.gen(function* () {
			const digest = yield* Digest.Digest
			const traceId = "4bf92f3577b34da6a3ce929d0e0e4736"
			const spans = (sessionId: string, turn: number, parent: string) =>
				readTurnTrace(
					digest,
					{
						readTurnEvents: () =>
							Effect.succeed(
								[
									{
										type: "user.message",
										payloadJson: JSON.stringify({ traceparent: `00-${traceId}-${parent}-01` }),
									},
									{
										type: "agent.tool_use",
										payloadJson: JSON.stringify({ tool_use_id: "same", name: "lookup" }),
									},
								].map((event, i) => ({
									...event,
									seq: i + 1,
									turn,
									eventId: String(i),
									createdAt: 1 + i,
									spilloverR2Key: null,
									commitId: null,
									bytes: event.payloadJson.length,
								})),
							),
						listModelRequests: () =>
							Effect.succeed({
								data: [
									{
										seq: 1,
										request_id: "same",
										turn,
										provider: "test",
										model: "test",
										status: "settled" as const,
										input_tokens: 1,
										output_tokens: 1,
										total_tokens: 2,
										cache_read_tokens: 0,
										cache_write_5m_tokens: 0,
										cache_write_1h_tokens: 0,
										cost_micro_usd: 0,
										priced: true,
										cost_reported: true,
										pricing_json: "{}",
										started_at: 1,
										settled_at: 2,
									},
								],
								next_cursor: null,
							}),
					},
					sessionId,
					turn,
				).pipe(Effect.map((trace) => trace?.resourceSpans[0]?.scopeSpans[0]?.spans ?? []))
			const ids = new Set<string>()
			for (const args of [
				["sesn_a", 1, "00f067aa0ba902b7"],
				["sesn_a", 2, "b7ad6b7169203331"],
				["sesn_b", 1, "00f067aa0ba902b7"],
			] as const) {
				const [id, turn, parent] = args
				const page = yield* spans(id, turn, parent)
				expect(yield* spans(id, turn, parent)).toEqual(page)
				expect(page).toHaveLength(3)
				for (const [index, span] of page.entries()) {
					expect(span.traceId).toBe(traceId)
					expect(span.parentSpanId).toBe(index === 0 ? parent : page[0]?.spanId)
					ids.add(span.spanId)
				}
			}
			expect(ids.size).toBe(9)
		}).pipe(Effect.provide(Digest.layerWebCrypto)),
	))
