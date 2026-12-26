import { describe, expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as TestClock from "effect/testing/TestClock"
import {
	DEFAULT_TIMINGS,
	LEASE_LOST,
	NO_RUNNER,
	makeWorkQueue,
} from "../src/SelfHosted/WorkQueue.ts"
import type { WorkRequest } from "../src/SelfHosted/WorkQueue.ts"

const request = (
	session: string,
	op: WorkRequest["op"],
	argv: Array<string> = [],
): WorkRequest => ({
	session_id: session,
	op,
	argv,
	cwd: null,
	env: {},
	stdin_base64: null,
	stdin_file: null,
})

const ok = { exit_code: 0, stdout: "done", stderr: "" }

const counter = () => {
	let next = 0
	return () => `work_${++next}`
}

describe("EnvironmentWork queue", () => {
	it.effect("checks the lease deadline before renewal regardless of the first observer", () =>
		Effect.gen(function* () {
			for (const elapsed of [29_999, 30_000, 30_001, 30_500]) {
				for (const first of ["heartbeat", "leased", "result"]) {
					const queue = yield* makeWorkQueue(undefined, counter())
					const waiting = yield* Effect.forkChild(queue.submit(request("s1", "exec")))
					yield* Effect.yieldNow
					const [job] = yield* queue.lease("runner", 1, 0)
					yield* TestClock.adjust(elapsed)
					const expired = elapsed > 30_000
					const beat = queue.heartbeat("runner", ["work_1"])
					const read = queue.leased("work_1")
					const report = queue.result("runner", "work_1", ok)
					if (first === "leased") {
						expect(yield* read).toEqual(expired ? null : job)
					}
					if (first === "result") {
						expect((yield* report)._tag).toBe(expired ? "late" : "accepted")
					}
					expect(yield* beat).toEqual({ cancel: [], expired: expired ? ["work_1"] : [] })
					expect(yield* read).toEqual(expired || first === "result" ? null : job)
					expect((yield* report)._tag).toBe(expired ? "late" : "accepted")
					expect(yield* Fiber.join(waiting)).toEqual(
						expired ? { _tag: "failed", message: LEASE_LOST } : { _tag: "completed", result: ok },
					)
				}
			}
		}),
	)

	it.effect("leases pending work once and delivers the first result to the waiter", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const waiting = yield* Effect.forkChild(queue.submit(request("s1", "exec", ["echo", "hi"])))
			yield* Effect.yieldNow
			const leased = yield* queue.lease("runner-a", 4, 0)
			expect(leased.map(({ id, argv }) => ({ id, argv }))).toEqual([
				{ id: "work_1", argv: ["echo", "hi"] },
			])
			expect(yield* queue.lease("runner-a", 4, 0)).toEqual([])

			expect(yield* queue.result("runner-a", "work_1", ok)).toEqual({
				_tag: "accepted",
				result: ok,
			})
			const second = { exit_code: 1, stdout: "", stderr: "again" }
			expect(yield* queue.result("runner-a", "work_1", second)).toEqual({
				_tag: "accepted",
				result: ok,
			})
			expect(yield* Fiber.join(waiting)).toEqual({ _tag: "completed", result: ok })
			expect(yield* queue.result("runner-a", "work_9", ok)).toEqual({ _tag: "unknown" })
		}),
	)

	it.live("wakes a long-polling runner within a second of submission", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const polling = yield* Effect.forkChild(queue.lease("runner-a", 1, "25 seconds"))
			yield* Effect.yieldNow
			const waiting = yield* Effect.forkChild(queue.submit(request("s1", "start")))
			yield* Effect.yieldNow
			const leased = yield* Fiber.join(polling).pipe(Effect.timeout("1 second"))
			expect(leased.map(({ op }) => op)).toEqual(["start"])
			yield* queue.result("runner-a", leased[0]!.id, ok)
			expect((yield* Fiber.join(waiting))._tag).toBe("completed")
		}),
	)

	it.effect("gives work to a restarted runner's new poll, not to the poll it left waiting", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const abandoned = yield* Effect.forkChild(queue.lease("runner-a", 1, "25 seconds"))
			yield* Effect.yieldNow
			const restarted = yield* Effect.forkChild(queue.lease("runner-a", 1, "25 seconds"))
			yield* Effect.yieldNow
			const waiting = yield* Effect.forkChild(queue.submit(request("s1", "start")))
			yield* Effect.yieldNow
			const leased = yield* Fiber.join(restarted)
			expect(leased.map(({ op }) => op)).toEqual(["start"])
			yield* queue.result("runner-a", leased[0]!.id, ok)
			expect((yield* Fiber.join(waiting))._tag).toBe("completed")
			yield* TestClock.adjust("26 seconds")
			expect(yield* Fiber.join(abandoned)).toEqual([])
		}),
	)

	it.effect("keeps work for the next runner when one stopped with a lease still waiting", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const left = yield* Effect.forkChild(queue.lease("runner-a", 1, "25 seconds"))
			yield* Effect.yieldNow
			yield* queue.heartbeat("runner-a", [], true)
			const waiting = yield* Effect.forkChild(queue.submit(request("s1", "start")))
			yield* TestClock.adjust("3 seconds")
			const leased = yield* queue.lease("runner-a", 1, "25 seconds")
			expect(leased.map(({ op }) => op)).toEqual(["start"])
			yield* queue.result("runner-a", leased[0]!.id, ok)
			expect((yield* Fiber.join(waiting))._tag).toBe("completed")
			yield* TestClock.adjust("26 seconds")
			expect(yield* Fiber.join(left)).toEqual([])
		}),
	)

	it.effect("gives work a runner did not receive to the next one, and waits for that one", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const waiting = yield* Effect.forkChild(queue.submit(request("s1", "start")))
			yield* Effect.yieldNow
			const [item] = yield* queue.lease("runner-a", 1, 0)
			const next = yield* Effect.forkChild(queue.lease("runner-b", 1, "25 seconds"))
			yield* Effect.yieldNow
			yield* queue.heartbeat("runner-a", [], false, [item!.id])
			expect(yield* Fiber.join(next)).toEqual([item])
			yield* TestClock.adjust("20 seconds")
			yield* queue.heartbeat("runner-b", [item!.id])
			yield* TestClock.adjust("20 seconds")
			expect(yield* queue.result("runner-a", item!.id, ok)).toMatchObject({ _tag: "late" })
			yield* queue.result("runner-b", item!.id, ok)
			expect(yield* Fiber.join(waiting)).toEqual({ _tag: "completed", result: ok })
		}),
	)

	it.effect("says that no runner is there when work given back is not taken again", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const waiting = yield* Effect.forkChild(queue.submit(request("s1", "start")))
			yield* Effect.yieldNow
			const [item] = yield* queue.lease("runner-a", 1, 0)
			yield* queue.heartbeat("runner-a", [], false, [item!.id])
			yield* TestClock.adjust("61 seconds")
			expect(yield* Fiber.join(waiting)).toEqual({ _tag: "failed", message: NO_RUNNER })
		}),
	)

	it.effect("loses work that reaches the lease a killed runner left waiting", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const left = yield* Effect.forkChild(queue.lease("runner-a", 1, "25 seconds"))
			yield* Effect.yieldNow
			const waiting = yield* Effect.forkChild(queue.submit(request("s1", "start")))
			yield* TestClock.adjust("3 seconds")
			expect((yield* Fiber.join(left)).map(({ op }) => op)).toEqual(["start"])
			expect(yield* queue.lease("runner-a", 1, 0)).toEqual([])
			yield* TestClock.adjust("31 seconds")
			expect(yield* Fiber.join(waiting)).toEqual({ _tag: "failed", message: LEASE_LOST })
		}),
	)

	it.effect(
		"names the runner of a session's machine, else the one heard from last, until it falls silent",
		() =>
			Effect.gen(function* () {
				const queue = yield* makeWorkQueue(undefined, counter())
				expect(yield* queue.runner()).toBeNull()
				const docs = { name: "docs", access: "read_only" } as const
				yield* Effect.forkChild(queue.submit(request("s1", "start")))
				yield* Effect.yieldNow
				yield* queue.lease("runner-a", 1, 0, [docs])
				expect(yield* queue.runner()).toEqual({ mounts: [docs], seenAt: 0 })
				yield* TestClock.adjust("20 seconds")
				yield* queue.heartbeat("runner-a", [])
				expect(yield* queue.runner()).toEqual({ mounts: [docs], seenAt: 20_000 })
				yield* TestClock.adjust("20 seconds")
				yield* queue.lease("runner-b", 1, 0)
				expect(yield* queue.runner()).toEqual({ mounts: [], seenAt: 40_000 })
				expect(yield* queue.runner("s1")).toEqual({ mounts: [docs], seenAt: 20_000 })
				expect(yield* queue.runner("s2")).toEqual({ mounts: [], seenAt: 40_000 })
				yield* TestClock.adjust("46 seconds")
				expect(yield* queue.runner()).toBeNull()
			}),
	)

	it.effect("answers an empty lease when the wait runs out", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const polling = yield* Effect.forkChild(queue.lease("runner-a", 1, "25 seconds"))
			yield* TestClock.adjust("26 seconds")
			expect(yield* Fiber.join(polling)).toEqual([])
		}),
	)

	it.effect("fails work no runner leases before its deadline and never runs it later", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const waiting = yield* Effect.forkChild(queue.submit(request("s1", "exec", ["true"])))
			yield* TestClock.adjust("31 seconds")
			expect(yield* Fiber.join(waiting)).toEqual({ _tag: "failed", message: NO_RUNNER })
			expect(yield* queue.lease("runner-a", 1, 0)).toEqual([])
		}),
	)

	it.effect("keeps a heartbeated lease and fails one whose heartbeats stop", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const kept = yield* Effect.forkChild(queue.submit(request("s1", "exec", ["sleep", "40"])))
			const lost = yield* Effect.forkChild(queue.submit(request("s2", "exec", ["sleep", "40"])))
			yield* Effect.yieldNow
			yield* queue.lease("runner-a", 1, 0)
			yield* queue.lease("runner-b", 1, 0)
			for (let beat = 0; beat < 4; beat++) {
				yield* TestClock.adjust("10 seconds")
				expect(yield* queue.heartbeat("runner-a", ["work_1"])).toEqual({ cancel: [], expired: [] })
			}
			expect(yield* Fiber.join(lost)).toEqual({ _tag: "failed", message: LEASE_LOST })
			expect(yield* queue.heartbeat("runner-b", ["work_2"])).toEqual({
				cancel: [],
				expired: ["work_2"],
			})
			const late = yield* queue.result("runner-b", "work_2", ok)
			expect(late._tag).toBe("late")
			yield* queue.result("runner-a", "work_1", ok)
			expect((yield* Fiber.join(kept))._tag).toBe("completed")
		}),
	)

	it.effect("keeps a session's work on the runner that started its machine", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const started = yield* Effect.forkChild(queue.submit(request("s1", "start")))
			yield* Effect.yieldNow
			yield* queue.lease("runner-a", 1, 0)
			yield* queue.result("runner-a", "work_1", ok)
			yield* Fiber.join(started)

			const exec = yield* Effect.forkChild(queue.submit(request("s1", "exec", ["ls"])))
			const other = yield* Effect.forkChild(queue.submit(request("s2", "start")))
			yield* Effect.yieldNow
			expect((yield* queue.lease("runner-b", 4, 0)).map(({ session_id }) => session_id)).toEqual([
				"s2",
			])
			expect((yield* queue.lease("runner-a", 4, 0)).map(({ session_id }) => session_id)).toEqual([
				"s1",
			])
			yield* queue.result("runner-a", "work_2", ok)
			yield* queue.result("runner-b", "work_3", ok)
			yield* Fiber.join(exec)
			yield* Fiber.join(other)
			expect((yield* queue.result("runner-b", "work_2", ok))._tag).toBe("accepted")
		}),
	)

	it.effect("moves a session to another runner once its runner falls silent", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const started = yield* Effect.forkChild(queue.submit(request("s1", "start")))
			yield* Effect.yieldNow
			yield* queue.lease("runner-a", 1, 0)
			yield* queue.result("runner-a", "work_1", ok)
			yield* Fiber.join(started)

			yield* TestClock.adjust("46 seconds")
			const restart = yield* Effect.forkChild(queue.submit(request("s1", "start")))
			yield* Effect.yieldNow
			expect((yield* queue.lease("runner-b", 1, 0)).map(({ id }) => id)).toEqual(["work_2"])
			yield* queue.result("runner-b", "work_2", ok)
			expect((yield* Fiber.join(restart))._tag).toBe("completed")
		}),
	)

	it.effect("tells the runner to cancel work Checkfu stopped waiting for", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const waiting = yield* Effect.forkChild(queue.submit(request("s1", "exec", ["sleep", "9"])))
			yield* Effect.yieldNow
			yield* queue.lease("runner-a", 1, 0)
			yield* Fiber.interrupt(waiting)
			expect(yield* queue.heartbeat("runner-a", ["work_1"])).toEqual({
				cancel: ["work_1"],
				expired: [],
			})
			expect((yield* queue.result("runner-a", "work_1", ok))._tag).toBe("late")

			const dropped = yield* Effect.forkChild(queue.submit(request("s1", "exec", ["true"])))
			yield* Effect.yieldNow
			yield* Fiber.interrupt(dropped)
			expect(yield* queue.lease("runner-a", 1, 0)).toEqual([])
		}),
	)

	it.effect("shortens a pending start on lease and expires without traffic", () =>
		Effect.gen(function* () {
			const queue = yield* makeWorkQueue(undefined, counter())
			const start = yield* Effect.forkChild(queue.submit(request("start", "start")))
			yield* TestClock.adjust(0)
			expect(yield* queue.lease("runner", 1, 0)).toHaveLength(1)
			yield* TestClock.adjust(30_000)
			expect(start.pollUnsafe()).toBeUndefined()
			yield* TestClock.adjust(1)
			expect(yield* Fiber.join(start)).toEqual({ _tag: "failed", message: LEASE_LOST })
			yield* TestClock.adjust("10 minutes")
			expect((yield* queue.result("runner", "work_1", ok))._tag).toBe("late")
			yield* TestClock.adjust(1)
			expect((yield* queue.result("runner", "work_1", ok))._tag).toBe("unknown")
		}),
	)
	it.effect("does not scan the other leases during an idle tick", () =>
		Effect.gen(function* () {
			let reads = 0
			const queue = yield* makeWorkQueue(
				{
					...DEFAULT_TIMINGS,
					get leaseWindow() {
						reads++
						return DEFAULT_TIMINGS.leaseWindow
					},
				},
				counter(),
			)
			for (let i = 0; i < 10; i++) {
				yield* Effect.forkChild(queue.submit(request(String(i), "exec")))
			}
			yield* Effect.yieldNow
			expect(yield* queue.lease("runner", 10, 0)).toHaveLength(10)
			yield* TestClock.adjust(0)
			reads = 0
			yield* TestClock.adjust("1 second")
			expect(reads).toBe(0)
		}),
	)
})
