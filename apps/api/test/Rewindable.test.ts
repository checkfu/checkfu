import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { TestClock } from "effect/testing"
import { REWIND_KEPT_FOR_MS, rewindable } from "../src/Recovery/Rewindable.ts"
import type { RewindState } from "../src/Recovery/Rewindable.ts"

// An object's database goes back to a moment only from inside it. A fake storage says what it is asked.

const NOW = 100 * 24 * 60 * 60 * 1000

const made = (over: Partial<RewindState["storage"]> = {}) => {
	const did: Array<string> = []
	const pending: Array<Promise<unknown>> = []
	const state: RewindState = {
		storage: {
			getCurrentBookmark: () => Promise.resolve("stands"),
			getBookmarkForTime: (time) => Promise.resolve(`mark-of-${time}`),
			onNextSessionRestoreBookmark: (bookmark) => {
				did.push(`to ${bookmark}`)
				return Promise.resolve("undoes")
			},
			...over,
		},
		abort: () => void did.push("abort"),
		waitUntil: (promise) => void pending.push(promise),
	}
	return { did, pending, state }
}

describe("an object that can be taken back", () => {
	it.effect("says where it stands and where the moment was, without changing anything", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			const one = made()
			const marks = yield* rewindable(one.state).rewindMarks(NOW - 60_000)
			assert.deepStrictEqual(marks, { before: "stands", to: `mark-of-${NOW - 60_000}` })
			assert.deepStrictEqual(one.did, [])
		}),
	)

	it.effect("refuses a moment that is not in the last thirty days, or has no bookmark", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			for (const at of [NOW, NOW + 1, NOW - REWIND_KEPT_FOR_MS - 1, Number.NaN]) {
				const exit = yield* Effect.exit(rewindable(made().state).rewindMarks(at))
				assert.isTrue(Exit.isFailure(exit), String(at))
			}
			const none = made({ getBookmarkForTime: () => Promise.reject(new Error("no such moment")) })
			assert.isTrue(Exit.isFailure(yield* Effect.exit(rewindable(none.state).rewindMarks(NOW - 1))))
		}),
	)

	it.effect(
		"sets itself back to a bookmark and answers how to undo it, without ending itself",
		() =>
			Effect.gen(function* () {
				const one = made()
				const answer = yield* rewindable(one.state).rewindTo("mark-1")
				assert.deepStrictEqual(answer, { undo: "undoes" })
				yield* TestClock.adjust("2 seconds")
				assert.deepStrictEqual(one.pending, [])
				assert.deepStrictEqual(one.did, ["to mark-1"])
			}),
	)

	it.effect("ends itself after its answer when asked to restart", () =>
		Effect.gen(function* () {
			const one = made()
			yield* rewindable(one.state).rewindTo("mark-1", true)
			assert.deepStrictEqual(one.did, ["to mark-1"])
			yield* TestClock.adjust("2 seconds")
			yield* Effect.forEach(one.pending, (promise) => Effect.promise(() => promise))
			assert.deepStrictEqual(one.did, ["to mark-1", "abort"])
		}),
	)

	it.effect("is not ended when it could not be set back", () =>
		Effect.gen(function* () {
			const one = made({ onNextSessionRestoreBookmark: () => Promise.reject(new Error("no")) })
			assert.isTrue(Exit.isFailure(yield* Effect.exit(rewindable(one.state).rewindTo("mark-1"))))
			assert.deepStrictEqual(one.pending, [])
		}),
	)
})
