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

const isCoding = (name: string) => name === "coding-sdk-mcp" || name === "coding-cli-yaml"

it("puts each Workerd file in one group, or in both coding groups", () => {
	const runs = groupNames
		.filter(isWorkerd)
		.flatMap((name) =>
			groups[name].files.map((file) => `${isCoding(name) ? groups[name].filter : ""} ${file}`),
		)
	expect(runs.filter((run, index) => runs.indexOf(run) !== index)).toEqual([])
})

it("runs every test of a filtered Workerd group after merge, and splits the coding files whole", () => {
	const legs = workflow("ci.yml", Ci).jobs["workerd-tests"].strategy.matrix.leg
	const filtered = groupNames.filter(
		(name) => isWorkerd(name) && !isCoding(name) && groups[name].filter !== undefined,
	)
	expect(legs.flatMap(({ group, mode }) => (mode === "--full" ? [group] : [])).toSorted()).toEqual(
		filtered.toSorted(),
	)
	const [rest, yaml] = [groups["coding-sdk-mcp"], groups["coding-cli-yaml"]]
	expect(rest.filter).toBe(`!${yaml.filter}`)
	expect(rest.files).toEqual(expect.arrayContaining([...yaml.files]))
})

it.for(groupNames.filter((name) => groups[name].filter !== undefined))(
	"leaves %s some tests to run under its filter",
	{ timeout: 60_000 },
	(name) => {
		const { cwd, files, filter = "" } = groups[name]
		const tagged = files.filter((file) =>
			readFileSync(resolve(root, cwd, file), "utf8").includes("tags:"),
		)
		expect(tagged).not.toEqual([])
		const run = spawnSync(
			"node_modules/.bin/vitest",
			[
				"list",
				...(isWorkerd(name) ? ["--config", "test/workerd/vitest.config.ts"] : []),
				"--json",
				"--tagsFilter",
				filter,
				...tagged,
			],
			{ cwd: resolve(root, cwd), encoding: "utf8" },
		)
		expect(run.status, run.stderr).toBe(0)
		const listed = Schema.decodeSync(Schema.fromJsonString(Schema.Array(Schema.Unknown)))
		expect(listed(run.stdout)).not.toEqual([])
	},
)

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
