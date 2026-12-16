import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { rewindAll } from "../src/Recovery/RewindAll.ts"
import type { RewindTarget } from "../src/Recovery/RewindAll.ts"
import { RewindRefused } from "../src/Recovery/Rewindable.ts"
import type { Rewindable } from "../src/Recovery/Rewindable.ts"

// KIR-287. Every object goes back to one moment, and nothing is set back before the way back is written down.

const AT = 123_456
const targets: ReadonlyArray<RewindTarget> = [
	{ class: "Tenant", id: "a" },
	{ class: "Session", id: "b" },
	{ class: "Session", id: "c" },
]

/** Objects that say what was asked of them, in order, and a bucket. */
const made = (
	over: { readonly marks?: (id: string) => boolean; readonly to?: (id: string) => boolean } = {},
) => {
	const did: Array<string> = []
	const bucket = new Map<string, string>()
	const object = (target: RewindTarget): Rewindable => ({
		rewindMarks: () =>
			over.marks?.(target.id) === false
				? Effect.fail(new RewindRefused({ message: "no bookmark" }))
				: Effect.sync(() => {
						did.push(`marks ${target.id}`)
						return { before: `before-${target.id}`, to: `to-${target.id}` }
					}),
		rewindTo: (to) =>
			over.to?.(target.id) === false
				? Effect.fail(new RewindRefused({ message: "could not" }))
				: Effect.sync(() => {
						did.push(`set ${target.id} to ${to}`)
						return { undo: `undo-${target.id}` }
					}),
	})
	return {
		did,
		bucket,
		ports: {
			object,
			note: (key: string, text: string) =>
				Effect.sync(() => {
					did.push(`note ${key}`)
					bucket.set(key, text)
				}),
			concurrency: 1,
		},
	}
}

describe("taking every object back to one moment", () => {
	it.effect(
		"writes the way back before any object is set back, then writes the undo bookmarks",
		() =>
			Effect.gen(function* () {
				const one = made()
				const report = yield* rewindAll("run-1", AT, targets, one.ports)
				assert.deepStrictEqual(report, { run: "run-1", done: 3, failed: [] })
				const firstSet = one.did.findIndex((line) => line.startsWith("set"))
				assert.strictEqual(one.did.indexOf("note rewind/run-1/before.json"), firstSet - 1)
				assert.isTrue(one.did.every((line, at) => !line.startsWith("marks") || at < firstSet))
				assert.strictEqual(one.did.at(-1), "note rewind/run-1/undo.json")
				assert.deepStrictEqual(JSON.parse(one.bucket.get("rewind/run-1/before.json") ?? "{}"), {
					at: AT,
					objects: [
						{ class: "Tenant", id: "a", before: "before-a", to: "to-a" },
						{ class: "Session", id: "b", before: "before-b", to: "to-b" },
						{ class: "Session", id: "c", before: "before-c", to: "to-c" },
					],
				})
				assert.strictEqual(
					JSON.parse(one.bucket.get("rewind/run-1/undo.json") ?? "{}").objects.length,
					3,
				)
			}),
	)

	it.effect("touches nothing when one object has no bookmark, or a class has no rewind", () =>
		Effect.gen(function* () {
			const none = made({ marks: (id) => id !== "b" })
			const exit = yield* Effect.exit(rewindAll("run-2", AT, targets, none.ports))
			assert.isTrue(Exit.isFailure(exit))
			assert.deepStrictEqual(
				none.did.filter((line) => line.startsWith("set") || line.startsWith("note")),
				[],
			)
			const lacking = made()
			const exit2 = yield* Effect.exit(
				rewindAll("run-3", AT, targets, {
					...lacking.ports,
					object: (target) =>
						target.class === "Tenant" ? undefined : lacking.ports.object(target),
				}),
			)
			assert.isTrue(Exit.isFailure(exit2))
			assert.deepStrictEqual(lacking.did, [])
		}),
	)

	it.effect("does not set anything back when the way back can't be written", () =>
		Effect.gen(function* () {
			const one = made()
			const exit = yield* Effect.exit(
				rewindAll("run-4", AT, targets, { ...one.ports, note: () => Effect.fail("bucket down") }),
			)
			assert.isTrue(Exit.isFailure(exit))
			assert.isFalse(one.did.some((line) => line.startsWith("set")))
		}),
	)

	it.effect(
		"lists the objects that could not be set back, and the undo bookmarks of the rest",
		() =>
			Effect.gen(function* () {
				const one = made({ to: (id) => id !== "b" })
				const report = yield* rewindAll("run-5", AT, targets, one.ports)
				assert.strictEqual(report.done, 2)
				assert.deepStrictEqual(report.failed, [
					{ target: { class: "Session", id: "b" }, message: "could not" },
				])
				assert.deepStrictEqual(JSON.parse(one.bucket.get("rewind/run-5/undo.json") ?? "{}"), {
					objects: [
						{ class: "Tenant", id: "a", undo: "undo-a" },
						{ class: "Session", id: "c", undo: "undo-c" },
					],
				})
			}),
	)
})
