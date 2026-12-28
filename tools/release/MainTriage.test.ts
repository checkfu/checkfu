import { readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { parse } from "yaml"
import { groups } from "./Journeys.ts"
import {
	bisect,
	BROWSER_STEP_TIMEOUT,
	classify,
	culprit,
	failedJobs,
	failedTests,
	JOURNEY_STEP_TIMEOUT,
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
	failed: ["workerd (workerd-rest)"],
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

it("reruns a leg with the command and step limit ci.yml gives it", () => {
	const named = (name: string) => known.find((leg) => leg.name === name)
	expect(named("workerd (workerd-rest)")).toMatchObject({
		command: "export CHECKFU_LOG_DOCKER_READINESS=1\nbun run verify workerd-rest --full",
		timeout: 22,
		machineImages: "true",
	})
	expect(named("workerd (sandboxes)")?.timeout).toBe(12)
	expect(named("journeys (api)")).toMatchObject({
		command: "bun run verify api",
		timeout: JOURNEY_STEP_TIMEOUT,
		chrome: "",
	})
	expect(named("journeys (browser)")).toMatchObject({
		timeout: BROWSER_STEP_TIMEOUT,
		machineImages: "true",
	})
	expect(named("journeys (browser)")?.chrome).not.toBe("")
	expect(named("journeys (browser-dashboard)")).toMatchObject({
		machineImages: "false",
		chrome: named("journeys (browser)")?.chrome,
	})
	expect(ci).toContain(
		`timeout-minutes: \${{ startsWith(matrix.group, 'browser') && ${BROWSER_STEP_TIMEOUT} || ${JOURNEY_STEP_TIMEOUT} }}`,
	)
	expect(named("typecheck")?.command).toContain("bun run typecheck")
	const api = named("test (api)")?.command ?? ""
	expect(api).toContain("--filter=@checkfu/api -- --shard=1/2")
	const second = named("test (api-2)")?.command ?? ""
	expect(second).toContain("--filter=@checkfu/api -- --shard=2/2")
	expect(second).not.toContain("bun run test:bun")
	expect(api).toContain("bun run test:bun")
	// The command-line tests run in the leg that leaves out only what has a leg of its own.
	expect(named("test (cli)")).toBeUndefined()
	const rest = named("test (rest)")?.command ?? ""
	expect(rest.match(/--filter=\S+/gu)).toEqual([
		"--filter=!@checkfu/api",
		"--filter=!@checkfu/app",
		"--filter=!@checkfu/release",
	])
	expect(rest).not.toContain("bun run test:bun")
	expect(rest).not.toContain("CHECKFU_TEST_PYTHON")
	expect(named("test (release)")?.command).toContain("--filter=@checkfu/release")
	expect(named("test (release)")?.command).toContain(
		'CHECKFU_TEST_PYTHON="$py" bun run --cwd tools/release test Python.test.ts',
	)
	expect(named("test (release)")?.command).not.toContain("--filter=@checkfu/cli")
	// On main the package tests run once, whole, in journeys (clients).
	expect(known.filter(({ command }) => command.includes("test:package"))).toEqual([])
	expect(named("journeys (clients)")?.command).toBe("bun run verify clients")
	expect(groups.clients).toMatchObject({ files: ["Package.test.ts"], filter: undefined })
	const fixed = named("static")?.command ?? ""
	expect(fixed).toContain("export GOMEMLIMIT='6GiB'\nbun run lint")
	expect(fixed).not.toContain("CheckPrPolicy")
	expect(fixed).not.toContain("bench:metrics:check")
	expect(rest).not.toContain("bench:metrics:check")
	expect(named("codebase metrics")?.command).toBe(
		'(\nbun tools/release/PackageLegs.ts >> "$GITHUB_OUTPUT"\n)\n(\nbun run bench:metrics:check\n)',
	)
	for (const leg of known) {
		expect(leg.command, leg.name).not.toContain("${{")
		expect(leg.command, leg.name).not.toContain("test:docs")
		expect(leg.jobTimeout, leg.name).toBeGreaterThan(leg.timeout)
	}
})

it("refuses a step whose command or environment it cannot work out outside the run", () => {
	const job = (step: string) =>
		`jobs:\n  static:\n    timeout-minutes: 6\n    steps:\n      - run: bun run lint\n${step}`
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
	expect(signal([job("static", "cancelled"), job(RESULT_JOB, "skipped")])).toBe("none")
	expect(signal([job("static", "failure"), job(RESULT_JOB, "cancelled")])).toBe("none")
	const cancelled = plan({
		jobs: [job("workerd (workerd-rest)", "failure")],
		legs: known,
		tip: "c3",
		green: "c0",
		candidates: ["c3"],
	})
	expect(cancelled.state.signal).toBe("none")
	expect(cancelled.reruns).toEqual([])
})

it("reads a finished run as green or red", () => {
	expect(signal([job("static", "success"), job("workerd pr (x)", "skipped"), done])).toBe("green")
	expect(signal([job("workerd (workerd-rest)", "failure"), done])).toBe("red")
	// A job that passes its time limit ends as cancelled in a run that was not.
	expect(signal([job("workerd (workerd-rest)", "cancelled"), done])).toBe("red")
	expect(failedJobs([job("workerd (workerd-rest)", "failure"), job("workerd", "failure")])).toEqual(
		["workerd (workerd-rest)"],
	)
})

it("reruns each failed leg at the tip and at the last green commit", () => {
	const planned = plan({
		jobs: [job("workerd (workerd-rest)", "failure"), job("cli-platforms / pack", "failure"), done],
		legs: known,
		tip: "c3",
		green: "c0",
		candidates: ["c1", "c2", "c3"],
	})
	expect(planned.reruns.map((entry) => `${entry.commit} ${entry.name}`)).toEqual([
		"c3 workerd (workerd-rest)",
		"c0 workerd (workerd-rest)",
	])
	expect(planned.state.failed).toEqual(["workerd (workerd-rest)"])
	expect(planned.state.notRerun).toEqual(["cli-platforms / pack"])
})

it("reruns only at the tip without a green commit, and caps the legs", () => {
	const many = known.filter((leg) => leg.job === "workerd-tests").map((leg) => leg.name)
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
			rerun("c3", "workerd (workerd-rest)", "failure"),
			rerun("c0", "workerd (workerd-rest)", "success"),
			job("bisect / c1 journeys (api)", "cancelled"),
			rerun("c2", "static", "skipped"),
		]),
	).toEqual([
		{ commit: "c3", leg: "workerd (workerd-rest)", passed: false },
		{ commit: "c0", leg: "workerd (workerd-rest)", passed: true },
		{ commit: "c1", leg: "journeys (api)", passed: false },
	])
})

it("classifies a leg from its reruns", () => {
	const leg = "workerd (workerd-rest)"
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
	const leg = "workerd (workerd-rest)"
	const broken = results([rerun("c3", leg, "failure"), rerun("c0", leg, "success")])
	expect(bisect(state({}), broken, known).map((entry) => `${entry.commit} ${entry.name}`)).toEqual([
		"c1 workerd (workerd-rest)",
		"c2 workerd (workerd-rest)",
	])
	expect(bisect(state({ candidates: ["c3"] }), broken, known)).toEqual([])
	const long = Array.from({ length: MAX_CANDIDATES + 1 }, (_, index) => `d${index}`)
	expect(bisect(state({ candidates: [...long, "c3"] }), broken, known)).toEqual([])
	const flaky = results([rerun("c3", leg, "success"), rerun("c0", leg, "success")])
	expect(bisect(state({}), flaky, known)).toEqual([])
})

it("finds the commit that broke a leg", () => {
	const leg = "workerd (workerd-rest)"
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
			failed: ["workerd (workerd-rest)", "journeys (api)", "typecheck", "static"],
			notRerun: ["cli-platforms / pack"],
		}),
		results([
			rerun("c3", "workerd (workerd-rest)", "success"),
			rerun("c3", "journeys (api)", "failure"),
			rerun("c0", "journeys (api)", "success"),
			rerun("c1", "journeys (api)", "success"),
			rerun("c2", "journeys (api)", "failure"),
			rerun("c3", "typecheck", "failure"),
			rerun("c0", "typecheck", "failure"),
			rerun("c3", "static", "failure"),
			rerun("c0", "static", "success"),
		]),
	)
	expect(found.flakes).toEqual(["- `workerd (workerd-rest)` failed at c3 and passed when rerun"])
	expect(found.culprits).toEqual(["c2"])
	expect(found.red).toEqual([
		"- `cli-platforms / pack`: not rerun",
		"- `journeys (api)`: broken by c2",
		"- `typecheck`: fails again, and now fails at the last green commit too",
		"- `static`: broken since the last green commit; no single commit found",
	])
})

it("names the tests a job's log shows as failed, once each", () => {
	const line = (text: string) => `test (app)\tUNKNOWN STEP\t2026-12-24T12:53:50.4804013Z ${text}`
	const failed = (test: string) => line(`^[[41m^[[1m FAIL ^[[22m^[[49m ${test}`)
	const log = [
		line("^[[32m✓^[[39m passes"),
		failed("test/bundle-budget.test.ts^[[2m > ^[[22mbuilds the dashboard"),
		failed("test/runs.test.ts > lists runs").replaceAll("^[", String.fromCharCode(27)),
		failed("test/runs.test.ts > lists runs"),
		line("##[error]Process completed with exit code 1."),
	]
	expect(failedTests(log.join("\n"))).toEqual([
		"test/bundle-budget.test.ts > builds the dashboard",
		"test/runs.test.ts > lists runs",
	])
})

it("lists the failed tests under their job, up to five", () => {
	const tests = ["one", "two `quoted`", "three", "four", "five", "six", "seven"]
	const found = report(
		state({ notRerun: ["cli-platforms / pack"] }),
		results([rerun("c3", "workerd (workerd-rest)", "success")]),
		new Map([
			["workerd (workerd-rest)", tests],
			["cli-platforms / pack", ["packs"]],
		]),
	)
	expect(found.flakes).toEqual([
		[
			"- `workerd (workerd-rest)` failed at c3 and passed when rerun",
			"  - `one`",
			"  - `two 'quoted'`",
			"  - `three`",
			"  - `four`",
			"  - `five`",
			"  - and 2 more",
		].join("\n"),
	])
	expect(found.red).toEqual(["- `cli-platforms / pack`: not rerun\n  - `packs`"])
})

it("leaves the red issue alone when every failure was a flake", () => {
	const found = report(state({}), results([rerun("c3", "workerd (workerd-rest)", "success")]))
	expect(found.red).toEqual([])
	expect(found.culprits).toEqual([])
})
