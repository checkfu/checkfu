import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { describe, expect, it } from "vitest"
import { makeSessionObjectController } from "../src/Session/Session.do.ts"
import {
	DEFAULT_MAX_EVENT_BUS_QUEUE_SIZE,
	DEFAULT_MAX_EVENT_BUS_SUBSCRIBERS,
	makeSessionEventBus,
	makeSessionEventBusRemote,
} from "../src/Session/SessionEventBus.ts"
import type { SessionEventRow } from "../src/Session/SessionStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const row = (seq: number): SessionEventRow => ({
	seq,
	eventId: `sevt_${seq}`,
	turn: 1,
	type: "agent.message",
	payloadJson: "{}",
	commitId: null,
	createdAt: 1_700_000_000_000 + seq,
	spilloverR2Key: null,
	bytes: 2,
})

describe("SessionEventBus bounds", () => {
	it("evicts stalled subscribers on bounded queue overflow without affecting healthy readers", async () => {
		expect(DEFAULT_MAX_EVENT_BUS_QUEUE_SIZE).toBe(256)
		expect(DEFAULT_MAX_EVENT_BUS_SUBSCRIBERS).toBe(64)
		const bus = makeSessionEventBus({ maxQueueSize: 4 })
		await Effect.runPromise(
			Effect.gen(function* () {
				const slow = yield* bus.open("sesn_bound")
				const healthy = yield* bus.open("sesn_bound")
				const healthyFiber = yield* Effect.forkChild(
					healthy.stream.pipe(Stream.take(8), Stream.runCollect),
				)
				for (let seq = 1; seq <= 8; seq += 1) {
					yield* bus.publish("sesn_bound", row(seq))
					yield* Effect.yieldNow
				}
				expect(yield* Fiber.join(healthyFiber).pipe(Effect.timeout("2 seconds"))).toHaveLength(8)
				const slowDone = yield* Stream.runCollect(slow.stream).pipe(
					Effect.timeoutOption("200 millis"),
				)
				expect(Option.isSome(slowDone)).toBe(true)
				if (Option.isSome(slowDone)) {
					expect(slowDone.value).toEqual([])
				}
				yield* healthy.close
			}),
		)
	})

	it("caps per-session subscribers locally and across remote SessionDO.subscribeEvents", async () => {
		const db = makeTestDoSql()
		try {
			const controller = makeSessionObjectController({
				sql: db.sql,
				alarmPlatform: { setAlarm: () => {}, deleteAlarm: () => {} },
				eventBusOptions: { maxSubscribers: 2 },
			})
			const buses = [
				makeSessionEventBus({ maxSubscribers: 2 }),
				makeSessionEventBusRemote({ forSession: () => controller }),
			] as const
			await Effect.runPromise(
				Effect.gen(function* () {
					for (const bus of buses) {
						const sub1 = yield* bus.open("sesn_cap")
						const sub2 = yield* bus.open("sesn_cap")
						const rejected = yield* Effect.result(bus.open("sesn_cap"))
						expect(Result.isFailure(rejected)).toBe(true)
						if (Result.isFailure(rejected)) {
							expect(rejected.failure._tag).toBe("SessionEventBusLimitExceeded")
							expect(rejected.failure.maxSubscribers).toBe(2)
						}
						yield* sub1.close
						const sub3 = yield* Effect.result(bus.open("sesn_cap"))
						expect(Result.isSuccess(sub3)).toBe(true)
						if (Result.isSuccess(sub3)) {
							yield* sub3.success.close
						}
						yield* sub2.close
					}
				}),
			)
		} finally {
			db.close()
		}
	})
})

it("bounds live UTF-8 bytes during replay and keeps a draining reader current", async () => {
	const bus = makeSessionEventBus({ maxQueueBytes: 1024, maxSubscribers: 2 })
	await Effect.runPromise(
		Effect.gen(function* () {
			const slow = yield* bus.open("replay")
			const live = yield* bus.open("replay")
			const healthy = yield* Effect.forkChild(Stream.runCollect(Stream.take(live.stream, 4)))
			for (let seq = 1; seq <= 3; seq += 1) {
				yield* bus.publish("replay", { ...row(seq), payloadJson: "雪".repeat(180) })
				yield* Effect.yieldNow
			}
			expect(yield* Stream.runCollect(slow.stream).pipe(Effect.timeout("1 second"))).toEqual([])
			const replacement = yield* bus.open("replay")
			yield* bus.publish("replay", { ...row(4), bytes: 10_000_000, spilloverR2Key: "object/4" })
			expect((yield* Fiber.join(healthy)).map((event) => event.seq)).toEqual([1, 2, 3, 4])
			expect((yield* Stream.runCollect(Stream.take(replacement.stream, 1)))[0]?.seq).toBe(4)
			const oversized = yield* bus.open("replay")
			yield* bus.publish("replay", { ...row(5), payloadJson: "a".repeat(1024) })
			expect(yield* Stream.runCollect(oversized.stream).pipe(Effect.timeout("1 second"))).toEqual(
				[],
			)
		}),
	)
})
