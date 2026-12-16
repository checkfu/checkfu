import { assert, describe, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { RewindRequest, answerRewind } from "../src/Recovery/RewindCall.ts"
import type { Rewindable } from "../src/Recovery/Rewindable.ts"

// KIR-287. A class that reads its name from its id is reached by the name the deployer gives, not the hex id Cloudflare lists.

const decode = Schema.decodeUnknownSync(RewindRequest)

const object = (said: Array<string>, label: string): Rewindable => ({
	rewindMarks: () => Effect.sync(() => (said.push(`marks ${label}`), { before: "b", to: "t" })),
	rewindTo: (to, restart) =>
		Effect.sync(
			() => (
				said.push(`to ${label} ${to} ${restart === true ? "restart" : "stay"}`),
				{ undo: "u" }
			),
		),
})

describe("the rewind worker's answers", () => {
	it.effect("reaches a named object by its name, and answers under its listed id", () =>
		Effect.gen(function* () {
			const said: Array<string> = []
			const answer = answerRewind({
				PiSession: (target) => object(said, target.name ?? `id:${target.id}`),
			})
			const answers = yield* answer(
				decode({
					phase: "marks",
					at: 5,
					targets: [{ class: "PiSession", id: "hex1", name: "sess_1" }],
				}),
			)
			assert.deepStrictEqual(said, ["marks sess_1"])
			assert.deepStrictEqual(answers[0], {
				class: "PiSession",
				id: "hex1",
				ok: true,
				before: "b",
				to: "t",
			})
		}),
	)

	it.effect("reaches an unnamed object by its id", () =>
		Effect.gen(function* () {
			const said: Array<string> = []
			const answer = answerRewind({
				SessionDO: (target) => object(said, target.name ?? `id:${target.id}`),
			})
			yield* answer(
				decode({ phase: "to", targets: [{ class: "SessionDO", id: "hex2", to: "mark" }] }),
			)
			assert.deepStrictEqual(said, ["to id:hex2 mark stay"])
		}),
	)

	it.effect("restarts only when asked", () =>
		Effect.gen(function* () {
			const said: Array<string> = []
			const answer = answerRewind({ SessionDO: (target) => object(said, target.id) })
			yield* answer(
				decode({ phase: "to", restart: true, targets: [{ class: "SessionDO", id: "h", to: "m" }] }),
			)
			assert.deepStrictEqual(said, ["to h m restart"])
		}),
	)

	it.effect("turns session names into the ids Cloudflare lists, for a named class", () =>
		Effect.gen(function* () {
			const answer = answerRewind({}, { PiSession: (name) => `hex-of-${name}` })
			const answers = yield* answer(
				decode({ phase: "resolve", class: "PiSession", names: ["a", "b"] }),
			)
			assert.deepStrictEqual(
				answers.map((one) => [one.name, one.id, one.ok]),
				[
					["a", "hex-of-a", true],
					["b", "hex-of-b", true],
				],
			)
		}),
	)

	it.effect("says a class is not named when asked to resolve it", () =>
		Effect.gen(function* () {
			const answers = yield* answerRewind(
				{},
				{},
			)(decode({ phase: "resolve", class: "SessionDO", names: ["a"] }))
			assert.isFalse(answers[0]?.ok)
		}),
	)

	it.effect("says so for a class it has no object for", () =>
		Effect.gen(function* () {
			const answers = yield* answerRewind({})(
				decode({ phase: "marks", at: 1, targets: [{ class: "Nope", id: "x" }] }),
			)
			assert.isFalse(answers[0]?.ok)
			assert.include(answers[0]?.message ?? "", "No rewind for Nope")
		}),
	)
})
