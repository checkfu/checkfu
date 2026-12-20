import { describe, expect, it } from "vitest"
import { mergeThreeWay } from "../src/Memory/ThreeWayMerge.ts"

const lines = (...each: ReadonlyArray<string>) => each.join("\n")

describe("mergeThreeWay", () => {
	it("keeps a line added by hand at the top and lines the job added at the end", () => {
		const base = lines("# Notes", "- deploys run on Fridays")
		const ours = lines("# Notes", "- deploys run on Fridays", "- the build needs Node 24")
		const theirs = lines("# Notes", "- ask Sam before a deploy", "- deploys run on Fridays")
		expect(mergeThreeWay(base, ours, theirs)).toEqual({
			type: "merged",
			text: lines(
				"# Notes",
				"- ask Sam before a deploy",
				"- deploys run on Fridays",
				"- the build needs Node 24",
			),
		})
	})

	it("takes a line one side changed and keeps a change both sides made the same way once", () => {
		const base = lines("a", "b", "c")
		expect(mergeThreeWay(base, lines("a", "B", "c"), base)).toEqual({
			type: "merged",
			text: lines("a", "B", "c"),
		})
		expect(mergeThreeWay(base, base, lines("a", "b"))).toEqual({
			type: "merged",
			text: lines("a", "b"),
		})
		expect(mergeThreeWay(base, lines("a", "B", "c"), lines("a", "B", "c"))).toEqual({
			type: "merged",
			text: lines("a", "B", "c"),
		})
	})

	it("is a conflict when both sides changed the same lines differently", () => {
		const base = lines("a", "b", "c")
		expect(mergeThreeWay(base, lines("a", "job", "c"), lines("a", "hand", "c"))).toEqual({
			type: "conflict",
		})
		expect(mergeThreeWay("a", lines("a", "job"), lines("a", "hand"))).toEqual({
			type: "conflict",
		})
	})

	it("merges into an empty base and keeps unrelated edits far apart", () => {
		expect(mergeThreeWay("", "job", "")).toEqual({ type: "merged", text: "job" })
		const base = Array.from({ length: 200 }, (_, index) => `line ${index}`)
		const ours = base.map((line, index) => (index === 10 ? "job edit" : line))
		const theirs = base.map((line, index) => (index === 190 ? "hand edit" : line))
		const merged = mergeThreeWay(base.join("\n"), ours.join("\n"), theirs.join("\n"))
		expect(merged).toEqual({
			type: "merged",
			text: base
				.map((line, index) => (index === 10 ? "job edit" : index === 190 ? "hand edit" : line))
				.join("\n"),
		})
	})
})
