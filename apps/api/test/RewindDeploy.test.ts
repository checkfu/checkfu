import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import {
	NOT_REWOUND,
	REWIND_BATCH,
	RewindNotDone,
	rewindBack,
	rewindForward,
	rewindCheck,
} from "../src/Recovery/RewindDeploy.ts"
import type { RewindPorts, RewindTarget } from "../src/Recovery/RewindDeploy.ts"
import type { RewindAnswer, RewindRequest } from "../src/Recovery/RewindCall.ts"

// KIR-287. The deployer's step: every object back to one moment, with the way back written first.

const AT = 1_000
const some = (cls: string, count: number): ReadonlyArray<RewindTarget> =>
	Array.from({ length: count }, (_, i) => ({ class: cls, id: `${cls}-${i}` }))

/** A deployment's objects, the calls made to them in order, and a bucket. */
const made = (
	targets: ReadonlyArray<RewindTarget>,
	over: {
		readonly marksRefuse?: (id: string) => boolean
		readonly toRefuse?: (id: string) => boolean
		readonly noteFails?: (key: string) => boolean
		/** objects made after the moment */
		readonly newer?: (id: string) => boolean
		/** the session ids the API lists */
		readonly names?: ReadonlyArray<string>
	} = {},
) => {
	const calls: Array<string> = []
	const asked: Array<typeof RewindRequest.Type> = []
	const said: Array<string> = []
	const bucket = new Map<string, string>()
	const ports: RewindPorts<string> = {
		list: () => Effect.succeed(targets),
		names: () => Effect.succeed(over.names ?? []),
		ask: (request) =>
			Effect.sync(() => {
				asked.push(request)
				if (request.phase === "resolve") {
					calls.push(`resolve ${request.class}`)
					return request.names.map((name): RewindAnswer => ({
						class: request.class,
						id: `hex-${name}`,
						name,
						ok: true,
					}))
				}
				return request.targets.map((target): RewindAnswer => {
					if (request.phase === "marks") {
						calls.push(`marks ${target.name ?? target.id}`)
						return over.newer?.(target.id) === true
							? {
									...target,
									ok: false,
									message:
										"That moment has no bookmark: Requested time is before this database existed.",
								}
							: over.marksRefuse?.(target.id) === true
								? { ...target, ok: false, message: "no bookmark" }
								: { ...target, ok: true, before: `before-${target.id}`, to: `to-${target.id}` }
					}
					calls.push(`${request.restart === true ? "restart " : ""}to ${target.name ?? target.id}`)
					return over.toRefuse?.(target.id) === true
						? { ...target, ok: false, message: "could not" }
						: { ...target, ok: true, undo: `undo-${target.id}` }
				})
			}),
		note: (key, text) =>
			over.noteFails?.(key) === true
				? Effect.fail("bucket down")
				: Effect.sync(() => {
						calls.push(`note ${key}`)
						bucket.set(key, text)
					}),
		read: (key) => {
			const text = bucket.get(key)
			return text === undefined ? Effect.fail("missing") : Effect.succeed(text)
		},
		say: (line) => Effect.sync(() => void said.push(line)),
	}
	return { ports, calls, asked, said, bucket }
}

const covered = [...some("SessionDO", 3), ...some("TenantDO", 1)]

describe("the deployer's rewind step", () => {
	it.effect(
		"writes every bookmark to the bucket before it sets any object back, and the undo after",
		() =>
			Effect.gen(function* () {
				const world = made(covered)
				const report = yield* rewindBack("r1", AT, world.ports)
				const at = (what: string) => world.calls.indexOf(what)
				assert.isAbove(at("note rewind/r1/before.json"), at("marks SessionDO-2"))
				assert.isBelow(at("note rewind/r1/before.json"), at("to SessionDO-0"))
				assert.isAbove(at("note rewind/r1/undo.json"), at("to TenantDO-0"))
				assert.deepStrictEqual(
					{ done: report.done, failed: report.failed },
					{ done: 4, failed: [] },
				)
				const before = JSON.parse(world.bucket.get("rewind/r1/before.json") ?? "{}")
				assert.strictEqual(before.objects.length, 4)
			}),
	)

	it.effect("changes nothing when one object cannot say where it stands", () =>
		Effect.gen(function* () {
			const world = made(covered, { marksRefuse: (id) => id === "SessionDO-1" })
			const exit = yield* Effect.exit(rewindBack("r1", AT, world.ports))
			assert.isTrue(Exit.isFailure(exit))
			assert.isFalse(world.calls.some((call) => call.startsWith("to ") || call.startsWith("note ")))
		}),
	)

	it.effect("changes nothing when the way back cannot be written", () =>
		Effect.gen(function* () {
			const world = made(covered, { noteFails: (key) => key.endsWith("before.json") })
			const exit = yield* Effect.exit(rewindBack("r1", AT, world.ports))
			assert.isTrue(Exit.isFailure(exit))
			assert.isFalse(world.calls.some((call) => call.startsWith("to ")))
		}),
	)

	it.effect("refuses a class it does not cover that holds objects, and changes nothing", () =>
		Effect.gen(function* () {
			const world = made([...covered, ...some("InboundChannels", 2)])
			const exit = yield* Effect.exit(rewindBack("r1", AT, world.ports))
			assert.isTrue(Exit.isFailure(exit))
			assert.include(String(exit), "InboundChannels")
			assert.deepStrictEqual(world.calls, [])
		}),
	)

	it.effect("leaves a class alone only when the caller names it, and says how many", () =>
		Effect.gen(function* () {
			const world = made([...covered, ...some("InboundChannels", 2)])
			const report = yield* rewindBack("r1", AT, world.ports, { leave: ["InboundChannels"] })
			assert.strictEqual(report.done, 4)
			assert.isTrue(
				world.said.some((line) => line.includes("InboundChannels") && line.includes("2")),
			)
			assert.isFalse(world.calls.some((call) => call.includes("InboundChannels")))
		}),
	)

	it.effect("says which classes it takes as holding no state, with the reason, on every run", () =>
		Effect.gen(function* () {
			const world = made([...covered, ...some("SessionSandbox", 2)])
			yield* rewindBack("r1", AT, world.ports)
			const said = world.said.join("\n")
			for (const [name, why] of Object.entries(NOT_REWOUND)) {
				assert.include(said, name)
				assert.include(said, why)
			}
			assert.isFalse(world.calls.some((call) => call.includes("SessionSandbox")))
		}),
	)

	it.effect("asks no more than a batch at a time", () =>
		Effect.gen(function* () {
			const world = made(some("SessionDO", REWIND_BATCH * 2 + 1))
			yield* rewindBack("r1", AT, world.ports)
			assert.isTrue(
				world.asked.every(
					(request) => request.phase === "resolve" || request.targets.length <= REWIND_BATCH,
				),
			)
			assert.strictEqual(world.asked.filter((request) => request.phase === "marks").length, 3)
		}),
	)

	it.effect("does not restart an object unless asked", () =>
		Effect.gen(function* () {
			const kept = made(covered)
			yield* rewindBack("r1", AT, kept.ports)
			assert.isFalse(kept.calls.some((call) => call.startsWith("restart ")))
			const restarted = made(covered)
			yield* rewindBack("r1", AT, restarted.ports, { restart: true })
			assert.isTrue(restarted.calls.some((call) => call === "restart to SessionDO-0"))
		}),
	)

	it.effect("lists the objects that could not be set back, with the rest done", () =>
		Effect.gen(function* () {
			const world = made(covered, { toRefuse: (id) => id === "SessionDO-2" })
			const report = yield* rewindBack("r1", AT, world.ports)
			assert.strictEqual(report.done, 3)
			assert.deepStrictEqual(
				report.failed.map((one) => one.id),
				["SessionDO-2"],
			)
			const undo = JSON.parse(world.bucket.get("rewind/r1/undo.json") ?? "{}")
			assert.strictEqual(undo.objects.length, 3)
		}),
	)

	it.effect("only reads, in a check: nothing is written or set back", () =>
		Effect.gen(function* () {
			const world = made(covered)
			const report = yield* rewindCheck(AT, world.ports)
			assert.strictEqual(report.ok, 4)
			assert.isFalse(world.calls.some((call) => call.startsWith("to ") || call.startsWith("note ")))
		}),
	)

	it.effect("goes forward by the undo bookmarks written by a run", () =>
		Effect.gen(function* () {
			const world = made(covered)
			yield* rewindBack("r1", AT, world.ports)
			world.calls.length = 0
			const report = yield* rewindForward("r1", world.ports)
			assert.strictEqual(report.done, 4)
			const forward = world.asked.at(-1)
			assert.strictEqual(forward?.phase, "to")
			if (forward?.phase !== "to") return
			assert.isTrue(
				forward.targets.every((target) =>
					String((target as { to?: string }).to).startsWith("undo-"),
				),
			)
		}),
	)

	it.effect("says so when a run's undo bookmarks are not in the bucket", () =>
		Effect.gen(function* () {
			const world = made(covered)
			const exit = yield* Effect.exit(rewindForward("nope", world.ports))
			assert.isTrue(Exit.isFailure(exit))
			assert.deepStrictEqual(world.calls, [])
		}),
	)

	const sessions = [
		{ class: "PiSession", id: "hex-sess_1" },
		{ class: "SessionWorkspace", id: "hex-sess_1" },
	]

	it.effect("reaches the classes that read their name from their id by the session's name", () =>
		Effect.gen(function* () {
			const world = made([...covered, ...sessions], { names: ["sess_1", "sess_2"] })
			const report = yield* rewindBack("r1", AT, world.ports)
			assert.strictEqual(report.done, 6)
			assert.isTrue(world.calls.includes("marks sess_1"))
			assert.isTrue(world.calls.includes("to sess_1"))
			assert.isTrue(world.calls.some((call) => call === "resolve PiSession"))
		}),
	)

	it.effect("stops, changing nothing, when an object of those classes belongs to no session", () =>
		Effect.gen(function* () {
			const world = made([...covered, ...sessions, { class: "PiSession", id: "hex-orphan" }], {
				names: ["sess_1"],
			})
			const exit = yield* Effect.exit(rewindBack("r1", AT, world.ports))
			assert.isTrue(Exit.isFailure(exit))
			assert.include(String(exit), "PiSession")
			assert.isFalse(world.calls.some((call) => call.startsWith("to ") || call.startsWith("note ")))
		}),
	)

	it.effect("leaves an object that no session explains, with its id said, when asked to", () =>
		Effect.gen(function* () {
			const world = made([...covered, ...sessions, { class: "PiSession", id: "hex-orphan" }], {
				names: ["sess_1"],
			})
			const report = yield* rewindBack("r1", AT, world.ports, { leaveUnexplained: true })
			assert.strictEqual(report.done, 6)
			assert.isTrue(
				world.said.some((line) => line.includes("hex-orphan") && line.includes("no session")),
			)
			assert.isFalse(world.calls.some((call) => call.includes("orphan")))
		}),
	)

	it.effect("stops when an object did not exist at the moment, and changes nothing", () =>
		Effect.gen(function* () {
			const world = made(covered, { newer: (id) => id === "SessionDO-1" })
			const exit = yield* Effect.exit(rewindBack("r1", AT, world.ports))
			assert.isTrue(Exit.isFailure(exit))
			assert.include(String(exit), "existed")
			assert.isFalse(world.calls.some((call) => call.startsWith("to ") || call.startsWith("note ")))
		}),
	)

	it.effect("leaves an object made after the moment, saying so, when asked to", () =>
		Effect.gen(function* () {
			const world = made(covered, { newer: (id) => id === "SessionDO-1" })
			const report = yield* rewindBack("r1", AT, world.ports, { leaveNewer: true })
			assert.strictEqual(report.done, 3)
			assert.isTrue(
				world.said.some(
					(line) => line.includes("SessionDO-1") && line.includes("after the moment"),
				),
			)
			assert.isFalse(world.calls.includes("to SessionDO-1"))
			const before = JSON.parse(world.bucket.get("rewind/r1/before.json") ?? "{}")
			assert.strictEqual(before.objects.length, 3)
		}),
	)

	it.effect("asks for no names when no object of those classes is listed", () =>
		Effect.gen(function* () {
			const world = made(covered)
			yield* rewindBack("r1", AT, world.ports)
			assert.isFalse(world.calls.some((call) => call.startsWith("resolve")))
		}),
	)

	it("names its refusal", () => {
		assert.strictEqual(new RewindNotDone({ message: "x" })._tag, "RewindNotDone")
	})
})
