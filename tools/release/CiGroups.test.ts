import { readdirSync, readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { parse } from "yaml"
import { groupNames, groups } from "./Journeys.ts"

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
it("puts each Workerd file in one group per tag", () => {
	const runs = groupNames
		.filter(isWorkerd)
		.flatMap((name) => groups[name].files.map((file) => `${groups[name].tag} ${file}`))
	expect(runs.filter((run, index) => runs.indexOf(run) !== index)).toEqual([])
})

it("names a fixed runner image in every workflow", () => {
	const dir = new URL("../../.github/workflows/", import.meta.url)
	const floating = readdirSync(dir).filter((file) =>
		readFileSync(new URL(file, dir), "utf8").includes("-latest"),
	)
	expect(floating).toEqual([])
})

it("requires native and real Terraform tests on every event", () => {
	const summary = Schema.Struct({ needs: Schema.Array(Schema.String) })
	const { jobs } = workflow(
		"ci.yml",
		Schema.Struct({
			jobs: Schema.Struct({
				test: summary,
				"main-result": summary,
				"test-packages": Schema.Struct({
					steps: Schema.Array(
						Schema.Struct({
							if: Schema.optionalKey(Schema.String),
							run: Schema.optionalKey(Schema.String),
						}),
					),
				}),
			}),
		}),
	)
	expect(jobs.test.needs).toContain("test-packages")
	expect(jobs["main-result"].needs).toContain("test-packages")
	const step = jobs["test-packages"].steps.find(({ run }) => run?.includes("CHECKFU_TEST_PROVIDER"))
	expect(step?.if).toBe("matrix.leg.name == 'rest'")
	expect(step?.run).toContain("go -C tools/terraform test -count=1 ./...")
	expect(step?.run).toContain(
		"CHECKFU_TEST_PROVIDER=1 bun run --cwd tools/release test Provider.test.ts",
	)
})
