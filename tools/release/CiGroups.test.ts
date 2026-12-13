import { readdirSync, readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { parse } from "yaml"
import { groupNames, groups } from "./Journeys.ts"

const TimeoutMinutes = Schema.Int.check(Schema.isGreaterThan(0))

const Ci = Schema.Struct({
	jobs: Schema.Struct({
		"workerd-tests": Schema.Struct({
			if: Schema.String,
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
			if: Schema.String,
			strategy: Schema.Struct({ matrix: Schema.Struct({ group: Schema.Array(Schema.String) }) }),
		}),
		workerd: Schema.Struct({
			needs: Schema.Array(Schema.String),
			steps: Schema.Array(Schema.Struct({ run: Schema.String })),
		}),
		test: Schema.Struct({
			needs: Schema.Array(Schema.String),
			steps: Schema.Array(Schema.Struct({ run: Schema.String })),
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

it("runs every Workerd group in exactly one CI leg in the merge queue", () => {
	const legs = workflow("ci.yml", Ci).jobs["workerd-tests"].strategy.matrix.leg
	expect(legs.map((leg) => leg.group).toSorted()).toEqual(groupNames.filter(isWorkerd).toSorted())
})

it("runs every other journey group in the journeys job in the merge queue", () => {
	const journeys = workflow("ci.yml", Ci).jobs.journeys.strategy.matrix.group
	expect(journeys.toSorted()).toEqual(groupNames.filter((name) => !isWorkerd(name)).toSorted())
})

// `workerd` and `test` are required checks: a queue entry merges only when every group passed.
it("holds a merge queue entry until every Workerd and journey group has passed", () => {
	const { jobs } = workflow("ci.yml", Ci)
	const inQueue = "github.event_name == 'merge_group'"
	expect([jobs["workerd-tests"].if, jobs.journeys.if]).toEqual([inQueue, inQueue])
	expect(jobs.workerd.needs).toContain("workerd-tests")
	expect(jobs.workerd.steps[0]?.run).toContain(
		'if [ "$EVENT" = merge_group ]; then test "$FULL" = success; fi',
	)
	expect(jobs.test.needs).toContain("journeys")
	expect(jobs.test.steps[0]?.run).toContain(
		'if [ "$EVENT" != merge_group ]; then exit 0; fi\ntest "$JOURNEYS" = success',
	)
})

it("offers every group when verifying a candidate by hand", () => {
	const options = workflow("verify-candidate.yml", Candidate).on.workflow_dispatch.inputs.group
		.options
	expect(options.toSorted()).toEqual(["all", ...groupNames].toSorted())
})

it("gives candidate Workerd journeys at least the time they get in the merge queue", () => {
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
