import { assert, describe, it } from "@effect/vitest"
import { busyOf, inStage, namespacesOf, targetsOf } from "../src/Recovery/RewindStage.ts"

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

describe("the quiet moment", () => {
	it("is quiet when no session runs and no run goes", () => {
		const quiet = busyOf(
			[
				{ id: "s1", status: "idle" },
				{ id: "s2", status: "terminated" },
			],
			[
				{ id: "r1", status: "succeeded" },
				{ id: "r2", status: "failed" },
			],
		)
		assert.deepStrictEqual(quiet, { going: [], waiting: [] })
	})

	it("names every session that runs and every run that is queued, running or started", () => {
		const busy = busyOf(
			[
				{ id: "s1", status: "running" },
				{ id: "s2", status: "idle" },
			],
			[
				{ id: "r1", status: "queued" },
				{ id: "r2", status: "started" },
				{ id: "r3", status: "running" },
			],
		)
		assert.deepStrictEqual(busy.going, [
			"session s1 running",
			"run r1 queued",
			"run r2 started",
			"run r3 running",
		])
	})

	it("says a run waiting on a person apart: it does not write", () => {
		const busy = busyOf([], [{ id: "r1", status: "waiting" }])
		assert.deepStrictEqual(busy, { going: [], waiting: ["run r1 waiting on a person"] })
	})
})
