import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { RunnerMounts, RunnerWorkItem, RunnerWorkResult } from "@checkfu/sdk/Schemas"

export const INLINE_WORK_BYTES = 1024 * 1024

const MAX_LEASE_WAIT = Duration.seconds(25)
const MAX_LEASE_CAPACITY = 16

export const WorkItem = RunnerWorkItem
export type WorkItem = typeof WorkItem.Type

export type WorkRequest = Omit<WorkItem, "id">

export const WorkResult = RunnerWorkResult
export type WorkResult = typeof WorkResult.Type

export const WorkOutcome = Schema.Union([
	Schema.TaggedStruct("completed", { result: WorkResult }),
	Schema.TaggedStruct("failed", { message: Schema.String }),
])
export type WorkOutcome = typeof WorkOutcome.Type

export const Heartbeat = Schema.Struct({
	cancel: Schema.Array(Schema.String),
	expired: Schema.Array(Schema.String),
})
export type Heartbeat = typeof Heartbeat.Type

/** A runner and the folders it gives sessions. */
export const ConnectedRunner = Schema.Struct({ mounts: RunnerMounts, seenAt: Schema.Finite })
export type ConnectedRunner = typeof ConnectedRunner.Type

export const ResultReceipt = Schema.Union([
	Schema.TaggedStruct("accepted", { result: WorkResult }),
	Schema.TaggedStruct("unknown", {}),
	Schema.TaggedStruct("late", { message: Schema.String }),
])
export type ResultReceipt = typeof ResultReceipt.Type

export interface WorkTimings {
	readonly startPending: Duration.Duration
	readonly pending: Duration.Duration
	readonly leaseWindow: Duration.Duration
	readonly runnerSilence: Duration.Duration
	readonly keepSettled: Duration.Duration
	readonly tick: Duration.Duration
}

export const DEFAULT_TIMINGS: WorkTimings = {
	startPending: Duration.seconds(60),
	pending: Duration.seconds(30),
	leaseWindow: Duration.seconds(30),
	runnerSilence: Duration.seconds(45),
	keepSettled: Duration.minutes(10),
	tick: Duration.seconds(1),
}

export const NO_RUNNER =
	"No runner is polling this self_hosted environment: start one with its runner key."
export const LEASE_LOST =
	"The runner stopped reporting on this work, so it may or may not have run."

type State = "pending" | "leased" | "done" | "failed" | "abandoned"

interface Entry {
	readonly item: WorkItem
	readonly done: Deferred.Deferred<WorkOutcome>
	taken: Deferred.Deferred<void>
	readonly pendingUntil: number
	state: State
	runner: string | null
	/** Whether taking this work gave its session to the runner. */
	bound: boolean
	heard: number
	settled: number
	result: WorkResult | null
	failure: string | null
}

export interface WorkQueue {
	readonly submit: (request: WorkRequest) => Effect.Effect<WorkOutcome>
	readonly lease: (
		runner: string,
		capacity: number,
		wait: Duration.Input,
		mounts?: RunnerMounts,
	) => Effect.Effect<ReadonlyArray<WorkItem>>
	/** The runner that has the session's machine, else the one heard from last. */
	readonly runner: (session?: string) => Effect.Effect<ConnectedRunner | null>
	/**
	 * `stopping` ends the runner's part in new work: the lease it left waiting takes nothing.
	 * `notReceived` is leased work that was never sent to the runner, for the next one to take.
	 */
	readonly heartbeat: (
		runner: string,
		leased: ReadonlyArray<string>,
		stopping?: boolean,
		notReceived?: ReadonlyArray<string>,
	) => Effect.Effect<Heartbeat>
	readonly leased: (item: string) => Effect.Effect<WorkItem | null>
	readonly result: (
		runner: string,
		item: string,
		result: WorkResult,
	) => Effect.Effect<ResultReceipt>
}

const succeeded = (result: WorkResult) => "exit_code" in result && result.exit_code === 0

export const makeWorkQueue = (
	timings: WorkTimings = DEFAULT_TIMINGS,
	newId: () => string = () => `work_${crypto.randomUUID().replaceAll("-", "")}`,
): Effect.Effect<WorkQueue> =>
	Effect.sync(() => {
		const entries = new Map<string, Entry>()
		const runners = new Map<string, number>()
		// A runner polls one lease at a time, so its newer poll means an older one still waiting was left by a runner
		// that stopped: that one takes nothing, and ends empty when its wait runs out.
		const polls = new Map<string, number>()
		const mounts = new Map<string, RunnerMounts>()
		const bindings = new Map<string, string>()
		let wake = Deferred.makeUnsafe<void>()
		const notify = () => {
			Deferred.doneUnsafe(wake, Effect.void)
			wake = Deferred.makeUnsafe<void>()
		}
		const ms = Duration.toMillis

		const settle = (entry: Entry, now: number, outcome: WorkOutcome) => {
			entry.settled = now
			if (outcome._tag === "completed") {
				entry.state = "done"
				entry.result = outcome.result
			} else {
				entry.state = "failed"
				entry.failure = outcome.message
			}
			Deferred.doneUnsafe(entry.done, Effect.succeed(outcome))
		}

		const remaining = (entry: Entry, at: number) => {
			if (entry.state !== "pending" && entry.state !== "leased") {
				return 0
			}
			const until =
				entry.state === "pending" ? entry.pendingUntil : entry.heard + ms(timings.leaseWindow)
			if (at <= until) {
				return Math.floor(until - at) + 1
			}
			settle(entry, at, {
				_tag: "failed",
				message: entry.state === "pending" ? NO_RUNNER : LEASE_LOST,
			})
			return 0
		}
		let lastSweep = Number.NEGATIVE_INFINITY
		const sweep = (now: number) => {
			lastSweep = now
			for (const [runner, seen] of runners) {
				if (now - seen > ms(timings.runnerSilence)) {
					runners.delete(runner)
					polls.delete(runner)
					mounts.delete(runner)
					for (const [session, bound] of bindings) {
						if (bound === runner) {
							bindings.delete(session)
						}
					}
				}
			}
			for (const [id, entry] of entries) {
				if (entry.state === "pending" || entry.state === "leased") {
					remaining(entry, now)
				} else if (now - entry.settled > ms(timings.keepSettled)) {
					entries.delete(id)
				}
			}
		}

		const now = Clock.currentTimeMillis

		const take = (runner: string, capacity: number, at: number): ReadonlyArray<WorkItem> => {
			const taken: Array<WorkItem> = []
			for (const entry of entries.values()) {
				if (taken.length >= capacity) {
					break
				}
				const bound = bindings.get(entry.item.session_id)
				if (entry.state !== "pending" || (bound !== undefined && bound !== runner)) {
					continue
				}
				entry.state = "leased"
				entry.runner = runner
				entry.heard = at
				entry.bound = bound === undefined
				Deferred.doneUnsafe(entry.taken, Effect.void)
				bindings.set(entry.item.session_id, runner)
				taken.push(entry.item)
			}
			return taken
		}

		const submit = (request: WorkRequest) =>
			Effect.gen(function* () {
				const at = yield* now
				if (at - lastSweep >= ms(timings.tick)) {
					sweep(at)
				}
				const entry: Entry = {
					item: { id: newId(), ...request },
					done: Deferred.makeUnsafe<WorkOutcome>(),
					taken: Deferred.makeUnsafe<void>(),
					pendingUntil: at + ms(request.op === "start" ? timings.startPending : timings.pending),
					state: "pending",
					runner: null,
					bound: false,
					heard: at,
					settled: 0,
					result: null,
					failure: null,
				}
				entries.set(entry.item.id, entry)
				notify()
				const watch = Effect.gen(function* () {
					while (true) {
						const wait = remaining(entry, yield* now)
						if (wait === 0) {
							return yield* Deferred.await(entry.done)
						}
						if (entry.state === "pending") {
							yield* Deferred.await(entry.taken).pipe(Effect.timeoutOption(wait))
						} else {
							yield* Effect.sleep(wait)
						}
					}
				})
				return yield* Effect.race(Deferred.await(entry.done), watch).pipe(
					Effect.onInterrupt(() =>
						Effect.map(now, (at) => {
							if (entry.state === "pending") {
								entries.delete(entry.item.id)
							} else if (entry.state === "leased") {
								entry.state = "abandoned"
								entry.settled = at
							}
						}),
					),
				)
			})

		const lease = (
			runner: string,
			capacity: number,
			wait: Duration.Input,
			folders: RunnerMounts = [],
		) =>
			Effect.gen(function* () {
				mounts.set(runner, folders)
				const until =
					(yield* now) + Math.min(ms(Duration.fromInputUnsafe(wait)), ms(MAX_LEASE_WAIT))
				const limit = Math.max(1, Math.min(capacity, MAX_LEASE_CAPACITY))
				const poll = (polls.get(runner) ?? 0) + 1
				polls.set(runner, poll)
				while (true) {
					const at = yield* now
					runners.set(runner, at)
					sweep(at)
					const taken = polls.get(runner) === poll ? take(runner, limit, at) : []
					if (taken.length > 0 || at >= until) {
						return taken
					}
					const woken = wake
					yield* Effect.race(
						Deferred.await(woken),
						Effect.sleep(Math.min(until - at, ms(timings.tick) * 5)),
					)
				}
			})

		const giveBack = (runner: string, ids: ReadonlyArray<string>) => {
			for (const id of ids) {
				const entry = entries.get(id)
				if (entry?.runner !== runner || entry.state !== "leased") {
					continue
				}
				entry.state = "pending"
				entry.runner = null
				entry.taken = Deferred.makeUnsafe<void>()
				if (entry.bound) {
					bindings.delete(entry.item.session_id)
				}
			}
			notify()
		}

		const heartbeat = (
			runner: string,
			leased: ReadonlyArray<string>,
			stopping = false,
			notReceived: ReadonlyArray<string> = [],
		) =>
			Effect.map(now, (at): Heartbeat => {
				runners.set(runner, at)
				if (notReceived.length > 0) {
					giveBack(runner, notReceived)
				}
				sweep(at)
				if (stopping) {
					polls.set(runner, (polls.get(runner) ?? 0) + 1)
				}
				const cancel: Array<string> = []
				const expired: Array<string> = []
				for (const id of leased) {
					const entry = entries.get(id)
					if (entry?.runner === runner && entry.state === "leased") {
						entry.heard = at
					} else if (entry?.runner === runner && entry.state === "abandoned") {
						cancel.push(id)
					} else if (entry?.runner !== runner || entry.state !== "done") {
						expired.push(id)
					}
				}
				return { cancel, expired }
			})

		const result = (runner: string, id: string, reported: WorkResult) =>
			Effect.map(now, (at): ResultReceipt => {
				runners.set(runner, at)
				sweep(at)
				const entry = entries.get(id)
				if (entry === undefined || entry.runner === null) {
					return { _tag: "unknown" }
				}
				if (entry.state === "done" && entry.result !== null) {
					return { _tag: "accepted", result: entry.result }
				}
				if (entry.runner !== runner) {
					return { _tag: "late", message: "Another runner holds this work." }
				}
				if (entry.state !== "leased") {
					return {
						_tag: "late",
						message:
							entry.state === "abandoned"
								? "Checkfu no longer waits for this work."
								: (entry.failure ?? LEASE_LOST),
					}
				}
				settle(entry, at, { _tag: "completed", result: reported })
				if (entry.item.op === "remove" && succeeded(reported)) {
					bindings.delete(entry.item.session_id)
				}
				return { _tag: "accepted", result: reported }
			})

		const leased = (id: string) =>
			Effect.map(now, (at) => {
				sweep(at)
				const entry = entries.get(id)
				return entry?.state === "leased" ? entry.item : null
			})

		const runner = (session?: string) =>
			Effect.map(now, (at): ConnectedRunner | null => {
				sweep(at)
				const bound = session === undefined ? undefined : bindings.get(session)
				let last: ConnectedRunner | null = null
				for (const [id, seenAt] of runners) {
					if (id === bound) {
						return { mounts: mounts.get(id) ?? [], seenAt }
					}
					if (last === null || seenAt >= last.seenAt) {
						last = { mounts: mounts.get(id) ?? [], seenAt }
					}
				}
				return last
			})

		return { submit, lease, runner, heartbeat, leased, result } satisfies WorkQueue
	})
