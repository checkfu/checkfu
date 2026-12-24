import { spawnSync } from "node:child_process"
import { readdirSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { parse } from "yaml"
import { groupNames, groups } from "./Journeys.ts"

const root = resolve(import.meta.dirname, "../..")

const TimeoutMinutes = Schema.Int.check(Schema.isGreaterThan(0))

const Ci = Schema.Struct({
	jobs: Schema.Struct({
		"test-packages": Schema.Struct({
			steps: Schema.Array(
				Schema.Struct({
					if: Schema.optionalKey(Schema.String),
					run: Schema.optionalKey(Schema.String),
				}),
			),
		}),
		test: Schema.Struct({ needs: Schema.Array(Schema.String) }),
		"workerd-tests": Schema.Struct({
			strategy: Schema.Struct({
				matrix: Schema.Struct({
					leg: Schema.Array(
						Schema.Struct({
							group: Schema.String,
							mode: Schema.optionalKey(Schema.Literal("--full")),
							timeout: Schema.optionalKey(TimeoutMinutes),
							jobTimeout: Schema.optionalKey(TimeoutMinutes),
						}),
					),
				}),
			}),
			steps: Schema.Array(
				Schema.Struct({
					run: Schema.optionalKey(Schema.String),
					"timeout-minutes": Schema.optionalKey(Schema.String),
				}),
			),
		}),
		journeys: Schema.Struct({
			strategy: Schema.Struct({ matrix: Schema.Struct({ group: Schema.Array(Schema.String) }) }),
		}),
	}),
})

const Candidate = Schema.Struct({
	on: Schema.Struct({
		workflow_dispatch: Schema.Struct({
			inputs: Schema.Struct({ group: Schema.Struct({ options: Schema.Array(Schema.String) }) }),
		}),
	}),
	jobs: Schema.Struct({
		packages: Schema.Struct({
			env: Schema.Struct({
				WORKERD_JOURNEY_BUDGETS: Schema.optionalKey(
					Schema.fromJsonString(
						Schema.Record(
							Schema.String,
							Schema.Struct({
								journeyTimeout: TimeoutMinutes,
								jobTimeout: Schema.optionalKey(TimeoutMinutes),
							}),
						),
					),
				),
			}),
		}),
	}),
})

const workflow = <A, I>(name: string, schema: Schema.Codec<A, I>): A =>
	Schema.decodeUnknownSync(schema)(
		parse(readFileSync(new URL(`../../.github/workflows/${name}`, import.meta.url), "utf8")),
	)

const isWorkerd = (name: (typeof groupNames)[number]) => groups[name].script === "test:workerd"

it("requires installed Python tests for every release leg, including unaffected JS packages", () => {
	const jobs = workflow("ci.yml", Ci).jobs
	expect(jobs.test.needs).toContain("test-packages")
	const step = jobs["test-packages"].steps.find(({ run }) => run?.includes("CHECKFU_TEST_PYTHON"))
	expect(step?.if).toBe("matrix.leg.name == 'release'")
	expect(step?.run).toContain("python3 -m venv")
	expect(step?.run).toContain("-m pip install")
	expect(step?.run).toContain("-I -m unittest discover -s packages/sdk-python/tests")
	expect(step?.run).toContain(
		'CHECKFU_TEST_PYTHON="$py" bun run --cwd tools/release test Python.test.ts',
	)
})

it("runs every Workerd group in exactly one CI leg after merge", () => {
	const legs = workflow("ci.yml", Ci).jobs["workerd-tests"].strategy.matrix.leg
	expect(legs.map((leg) => leg.group).toSorted()).toEqual(groupNames.filter(isWorkerd).toSorted())
})

it("runs every other journey group in the journeys job after merge", () => {
	const journeys = workflow("ci.yml", Ci).jobs.journeys.strategy.matrix.group
	expect(journeys.toSorted()).toEqual(groupNames.filter((name) => !isWorkerd(name)).toSorted())
})

it("offers every group when verifying a candidate by hand", () => {
	const options = workflow("verify-candidate.yml", Candidate).on.workflow_dispatch.inputs.group
		.options
	expect(options.toSorted()).toEqual(["all", ...groupNames].toSorted())
})

it("gives candidate Workerd journeys at least the time they get on main", () => {
	const main = workflow("ci.yml", Ci).jobs["workerd-tests"]
	const budgets = workflow("verify-candidate.yml", Candidate).jobs.packages.env
		.WORKERD_JOURNEY_BUDGETS
	const defaultStep = main.steps.find(({ run }) => run?.includes("bun run verify"))
	const defaultTimeout = Number(defaultStep?.["timeout-minutes"]?.match(/\|\| (\d+)/u)?.[1])
	for (const group of ["project", "tool-contract", "workerd-rest"]) {
		const mainLeg = main.strategy.matrix.leg.find((leg) => leg.group === group)
		const candidateLeg = budgets?.[group]
		expect(mainLeg, group).toBeDefined()
		expect(candidateLeg?.journeyTimeout ?? 0, group).toBeGreaterThanOrEqual(
			mainLeg?.timeout ?? defaultTimeout,
		)
		if (mainLeg?.jobTimeout !== undefined) {
			expect(candidateLeg?.jobTimeout ?? 0, group).toBeGreaterThanOrEqual(mainLeg.jobTimeout)
		}
	}
})

// The coding groups share files and select different tests from them by tag.
const codingGroups = ["coding-sdk-mcp", "coding-cli-yaml"] as const
const isCoding = (name: string) => codingGroups.some((coding) => coding === name)

it("puts each Workerd file in one group, or in both coding groups", () => {
	const runs = groupNames
		.filter(isWorkerd)
		.flatMap((name) =>
			groups[name].files.map((file) => `${isCoding(name) ? groups[name].tag : ""} ${file}`),
		)
	expect(runs.filter((run, index) => runs.indexOf(run) !== index)).toEqual([])
})

it("runs every test of a tagged Workerd group after merge, except where the coding groups split", () => {
	const legs = workflow("ci.yml", Ci).jobs["workerd-tests"].strategy.matrix.leg
	const tagged = groupNames.filter(
		(name) => isWorkerd(name) && !isCoding(name) && groups[name].tag !== undefined,
	)
	expect(legs.flatMap(({ group, mode }) => (mode === "--full" ? [group] : [])).toSorted()).toEqual(
		tagged.toSorted(),
	)
})

const list = (
	name: (typeof groupNames)[number],
	files: ReadonlyArray<string>,
	...options: ReadonlyArray<string>
) => {
	const config = isWorkerd(name) ? ["--config", "test/workerd/vitest.config.ts"] : []
	const run = spawnSync(
		"node_modules/.bin/vitest",
		["list", ...config, "--json", ...options, ...files],
		{ cwd: resolve(root, groups[name].cwd), encoding: "utf8" },
	)
	expect(run.status, `${name}: ${run.stderr}`).toBe(0)
	return Schema.decodeSync(
		Schema.fromJsonString(Schema.Array(Schema.Struct({ name: Schema.String }))),
	)(run.stdout).map((test) => test.name)
}

it.for(groupNames.filter((name) => groups[name].tag !== undefined))(
	"leaves %s some tests to run under its tag",
	{ timeout: 60_000 },
	(name) => {
		const { cwd, files, tag = "" } = groups[name]
		const tagged = files.filter((file) =>
			readFileSync(resolve(root, cwd, file), "utf8").includes("tags:"),
		)
		expect(tagged).not.toEqual([])
		expect(list(name, tagged, "--tagsFilter", tag)).not.toEqual([])
	},
)

// These files compute their tags, so they are loaded and not only parsed.
it("runs every test of the coding files in a coding group", { timeout: 120_000 }, () => {
	const neither = codingGroups.map((name) => `!${groups[name].tag}`).join(" && ")
	const files = [...new Set(codingGroups.flatMap((name) => groups[name].files))]
	expect(list("coding-sdk-mcp", files, "--staticParse=false", "--tagsFilter", neither)).toEqual([])
})

it("names a fixed runner image in every workflow", () => {
	const dir = new URL("../../.github/workflows/", import.meta.url)
	const floating = readdirSync(dir).filter((file) =>
		readFileSync(new URL(file, dir), "utf8").includes("-latest"),
	)
	expect(floating).toEqual([])
})

it("counts the package tests in the result of every run", () => {
	const summary = Schema.Struct({ needs: Schema.Array(Schema.String) })
	const { jobs } = workflow(
		"ci.yml",
		Schema.Struct({ jobs: Schema.Struct({ test: summary, "main-result": summary }) }),
	)
	expect(jobs.test.needs).toContain("test-packages")
	expect(jobs["main-result"].needs).toContain("test-packages")
})
