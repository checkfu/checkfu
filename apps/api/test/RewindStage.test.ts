import { assert, describe, it } from "@effect/vitest"
import { inStage, namespacesOf, targetsOf } from "../src/Recovery/RewindStage.ts"

// KIR-287. A stage is matched whole: `kira` must not take in `kira2`.
describe("a stage's namespaces", () => {
	it("matches the stage name whole, never a longer stage that starts with it", () => {
		assert.isTrue(inStage("checkfu-apiworker-kiralive-abc123", "kiralive"))
		assert.isFalse(inStage("checkfu-apiworker-kiralive2-abc123", "kiralive"))
		assert.isFalse(inStage("checkfu-apiworker-prekiralive-abc123", "kiralive"))
		assert.isTrue(inStage("checkfu-apiworker-kiralive", "kiralive"))
	})

	it("keeps the stage's namespaces and gives their objects the class", () => {
		const listed = [
			{ id: "n1", class: "SessionDO", script: "checkfu-apiworker-kiralive-x" },
			{ id: "n2", class: "SessionDO", script: "checkfu-apiworker-other-x" },
		]
		const ours = namespacesOf(listed, "kiralive")
		assert.deepStrictEqual(
			ours.map((one) => one.id),
			["n1"],
		)
		assert.deepStrictEqual(
			targetsOf(ours[0] as (typeof ours)[number], [{ id: "a" }, { id: "b" }]),
			[
				{ class: "SessionDO", id: "a" },
				{ class: "SessionDO", id: "b" },
			],
		)
	})
})
