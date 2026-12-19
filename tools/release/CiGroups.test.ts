import { readdirSync, readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { parse } from "yaml"
import { groupNames, groups } from "./Journeys.ts"
import { catalog } from "./Lanes.ts"

const TimeoutMinutes = Schema.Int.check(Schema.isGreaterThan(0))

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

it("offers every group when verifying a candidate by hand", () => {
	const options = workflow("verify-candidate.yml", Candidate).on.workflow_dispatch.inputs.group
		.options
	expect(options.toSorted()).toEqual(["all", ...groupNames].toSorted())
})

// A group the candidate workflow runs in one piece must have at least the time main's lanes give its
// files one after another, on an idle machine.
it("gives candidate Workerd journeys at least the time their files take on main", () => {
	const budgets = workflow("verify-candidate.yml", Candidate).jobs.packages.env
		.WORKERD_JOURNEY_BUDGETS
	for (const group of ["project", "tool-contract", "workerd-rest"] as const) {
		const seconds = catalog("push")
			.filter((each) =>
				each.commands.some((command) =>
					command.argv.some((arg) => (groups[group].files as ReadonlyArray<string>).includes(arg)),
				),
			)
			.reduce((sum, each) => sum + each.seconds, 0)
		expect(seconds, group).toBeGreaterThan(0)
		expect((budgets?.[group]?.journeyTimeout ?? 0) * 60, group).toBeGreaterThanOrEqual(seconds)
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
