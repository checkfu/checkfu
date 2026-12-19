import { readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { parse } from "yaml"
import {
	bisect,
	classify,
	culprit,
	failedJobs,
	LANE_STEP_TIMEOUT,
	legs,
	MAX_CANDIDATES,
	MAX_LEGS,
	NOT_RERUN,
	plan,
	report,
	RESULT_JOB,
	results,
	signal,
} from "./MainTriage.ts"
import { MACHINES, plan as lanePlan } from "./Lanes.ts"
import type { Job, State } from "./MainTriage.ts"

const read = (name: string) =>
	readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), "utf8")
const ci = read("ci.yml")
const known = legs(ci)
const done = { name: RESULT_JOB, conclusion: "success" }
const job = (name: string, conclusion: string | null): Job => ({ name, conclusion })
const rerun = (commit: string, leg: string, conclusion: string) =>
	job(`rerun / ${commit} ${leg}`, conclusion)

const state = (fields: Partial<State>): State => ({
	signal: "red",
	tip: "c3",
	green: "c0",
	candidates: ["c1", "c2", "c3"],
	failed: ["lane 2"],
	notRerun: [],
	...fields,
})

it("accounts for every job in ci.yml", () => {
	const jobs = Object.keys(
		Schema.decodeUnknownSync(Schema.Struct({ jobs: Schema.Record(Schema.String, Schema.Unknown) }))(
			parse(ci),
		).jobs,
	)
	expect([...new Set(known.map((leg) => leg.job)), ...NOT_RERUN].toSorted()).toEqual(
		jobs.toSorted(),
	)
	expect(new Set(known.map((leg) => leg.name)).size).toBe(known.length)
})

it("reruns a lane whole, with the plan's own command and the limit ci.yml gives its step", () => {
	const named = (name: string) => known.find((leg) => leg.name === name)
	expect(known.map((leg) => leg.name)).toEqual(
		[...Array(MACHINES.push).keys()].map((number) => `lane ${number + 1}`),
	)
	expect(named("lane 2")).toMatchObject({
		command: "export CHECKFU_LOG_DOCKER_READINESS=1\nbun tools/release/LaneRun.ts push run 2",
		timeout: LANE_STEP_TIMEOUT,
		machineImages: "true",
	})
	expect(ci).toContain(`timeout-minutes: ${LANE_STEP_TIMEOUT}`)
	// a lane that runs the browsers gets the pinned Chrome, and no other does
	const withChrome = known.filter((leg) => leg.chrome !== "").map((leg) => leg.name)
	expect(withChrome).toEqual(
		lanePlan("push")
			.filter((lane) => lane.needs.has("chrome"))
			.map((lane) => `lane ${lane.number}`),
	)
	for (const leg of known) {
		expect(leg.command, leg.name).not.toContain("${{")
		expect(leg.jobTimeout, leg.name).toBeGreaterThan(leg.timeout)
	}
})

it("refuses a step whose command or environment it cannot work out outside the run", () => {
	const job = (step: string) =>
		`jobs:\n  checks:\n    timeout-minutes: 6\n    steps:\n      - run: bun run lint\n${step}`
	expect(legs(job(""))[0]?.command).toBe("(\nbun run lint\n)")
	expect(() => legs(job("        env:\n          BASE: ${{ github.event.before }}\n"))).toThrow(
		"cannot read the step",
	)
	expect(() => legs(job("      - run: echo ${{ github.sha }}\n"))).toThrow("cannot read the step")
	expect(() => legs(job("        if: github.actor == 'someone'\n"))).toThrow(
		"cannot read the step condition",
	)
})

it("names the jobs the workflows use to find each other's results", () => {
	expect(ci).toContain(`name: ${RESULT_JOB}`)
	expect(read("main-triage-rerun.yml")).toContain("name: ${{ matrix.commit }} ${{ matrix.name }}")
})

it("reads a cancelled or replaced run as no result", () => {
	expect(signal([])).toBe("none")
	expect(signal([job("lane 5", "cancelled"), job(RESULT_JOB, "skipped")])).toBe("none")
	expect(signal([job("lane 5", "failure"), job(RESULT_JOB, "cancelled")])).toBe("none")
	const cancelled = plan({
		jobs: [job("lane 2", "failure")],
		legs: known,
		tip: "c3",
		green: "c0",
		candidates: ["c3"],
	})
	expect(cancelled.state.signal).toBe("none")
	expect(cancelled.reruns).toEqual([])
})

it("reads a finished run as green or red", () => {
	expect(signal([job("lane 5", "success"), job("workerd pr (x)", "skipped"), done])).toBe("green")
	expect(signal([job("lane 2", "failure"), done])).toBe("red")
	// A job that passes its time limit ends as cancelled in a run that was not.
	expect(signal([job("lane 2", "cancelled"), done])).toBe("red")
	expect(failedJobs([job("lane 2", "failure"), job("workerd", "failure")])).toEqual(["lane 2"])
})

it("reruns each failed leg at the tip and at the last green commit", () => {
	const planned = plan({
		jobs: [job("lane 2", "failure"), job("cli-platforms / pack", "failure"), done],
		legs: known,
		tip: "c3",
		green: "c0",
		candidates: ["c1", "c2", "c3"],
	})
	expect(planned.reruns.map((entry) => `${entry.commit} ${entry.name}`)).toEqual([
		"c3 lane 2",
		"c0 lane 2",
	])
	expect(planned.state.failed).toEqual(["lane 2"])
	expect(planned.state.notRerun).toEqual(["cli-platforms / pack"])
})

it("reruns only at the tip without a green commit, and caps the legs", () => {
	const many = known.filter((leg) => leg.job === "main").map((leg) => leg.name)
	const planned = plan({
		jobs: [...many.map((name) => job(name, "failure")), done],
		legs: known,
		tip: "c3",
		green: undefined,
		candidates: [],
	})
	expect(planned.reruns).toHaveLength(MAX_LEGS)
	expect(planned.reruns.every((entry) => entry.commit === "c3")).toBe(true)
	expect(planned.state.notRerun).toHaveLength(many.length - MAX_LEGS)
})

it("reads rerun results from job names", () => {
	expect(
		results([
			job("plan", "success"),
			rerun("c3", "lane 2", "failure"),
			rerun("c0", "lane 2", "success"),
			job("bisect / c1 lane 3", "cancelled"),
			rerun("c2", "lane 5", "skipped"),
		]),
	).toEqual([
		{ commit: "c3", leg: "lane 2", passed: false },
		{ commit: "c0", leg: "lane 2", passed: true },
		{ commit: "c1", leg: "lane 3", passed: false },
	])
})

it("classifies a leg from its reruns", () => {
	const leg = "lane 2"
	const at = (tip: string | undefined, green: string | undefined) =>
		classify(
			state({}),
			results([
				...(tip === undefined ? [] : [rerun("c3", leg, tip)]),
				...(green === undefined ? [] : [rerun("c0", leg, green)]),
			]),
			leg,
		)
	expect(at("success", "success")).toBe("flake")
	expect(at("success", undefined)).toBe("flake")
	expect(at("failure", "success")).toBe("break")
	expect(at("failure", "failure")).toBe("pre-existing")
	expect(at("failure", undefined)).toBe("unknown")
	expect(at(undefined, "success")).toBe("unknown")
})

it("reruns a broken leg at the commits between green and the tip", () => {
	const leg = "lane 2"
	const broken = results([rerun("c3", leg, "failure"), rerun("c0", leg, "success")])
	expect(bisect(state({}), broken, known).map((entry) => `${entry.commit} ${entry.name}`)).toEqual([
		"c1 lane 2",
		"c2 lane 2",
	])
	expect(bisect(state({ candidates: ["c3"] }), broken, known)).toEqual([])
	const long = Array.from({ length: MAX_CANDIDATES + 1 }, (_, index) => `d${index}`)
	expect(bisect(state({ candidates: [...long, "c3"] }), broken, known)).toEqual([])
	const flaky = results([rerun("c3", leg, "success"), rerun("c0", leg, "success")])
	expect(bisect(state({}), flaky, known)).toEqual([])
})

it("finds the commit that broke a leg", () => {
	const leg = "lane 2"
	const ends = [rerun("c3", leg, "failure"), rerun("c0", leg, "success")]
	const found = (...between: ReadonlyArray<Job>) =>
		culprit(state({}), results([...ends, ...between]), leg)
	expect(found(rerun("c1", leg, "success"), rerun("c2", leg, "failure"))).toBe("c2")
	expect(found(rerun("c1", leg, "success"), rerun("c2", leg, "success"))).toBe("c3")
	expect(found(rerun("c1", leg, "failure"), rerun("c2", leg, "failure"))).toBe("c1")
	expect(found(rerun("c1", leg, "failure"), rerun("c2", leg, "success"))).toBeUndefined()
	expect(found(rerun("c1", leg, "success"))).toBeUndefined()
	expect(culprit(state({ candidates: ["c3"] }), results(ends), leg)).toBe("c3")
	expect(culprit(state({}), results([rerun("c3", leg, "success")]), leg)).toBeUndefined()
})

it("sends flakes to the flake issue and reverts only a commit shown to break a leg", () => {
	const found = report(
		state({
			failed: ["lane 2", "lane 3", "lane 4", "lane 5"],
			notRerun: ["cli-platforms / pack"],
		}),
		results([
			rerun("c3", "lane 2", "success"),
			rerun("c3", "lane 3", "failure"),
			rerun("c0", "lane 3", "success"),
			rerun("c1", "lane 3", "success"),
			rerun("c2", "lane 3", "failure"),
			rerun("c3", "lane 4", "failure"),
			rerun("c0", "lane 4", "failure"),
			rerun("c3", "lane 5", "failure"),
			rerun("c0", "lane 5", "success"),
		]),
	)
	expect(found.flakes).toEqual(["- `lane 2` failed at c3 and passed when rerun"])
	expect(found.culprits).toEqual(["c2"])
	expect(found.red).toEqual([
		"- `cli-platforms / pack`: not rerun",
		"- `lane 3`: broken by c2",
		"- `lane 4`: fails again, and now fails at the last green commit too",
		"- `lane 5`: broken since the last green commit; no single commit found",
	])
})

it("leaves the red issue alone when every failure was a flake", () => {
	const found = report(state({}), results([rerun("c3", "lane 2", "success")]))
	expect(found.red).toEqual([])
	expect(found.culprits).toEqual([])
})
