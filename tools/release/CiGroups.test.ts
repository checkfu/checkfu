import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { parse } from "yaml"
import { groupNames, groups, usesMachineImages } from "./Journeys.ts"
import { legLimits } from "./LegDurations.ts"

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
							name: Schema.String,
							group: Schema.String,
							mode: Schema.optionalKey(Schema.Literal("--full")),
						}),
					),
				}),
			}),
		}),
		journeys: Schema.Struct({
			strategy: Schema.Struct({
				matrix: Schema.Struct({ group: Schema.Array(Schema.String), exclude: Schema.String }),
			}),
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
			steps: Schema.Array(
				Schema.Struct({
					id: Schema.optionalKey(Schema.String),
					run: Schema.optionalKey(Schema.String),
				}),
			),
		}),
	}),
})

const SummaryStep = Schema.Struct({
	run: Schema.String,
	env: Schema.Record(Schema.String, Schema.String),
})

const CandidateSetup = Schema.Struct({
	jobs: Schema.Struct({
		verify: Schema.Struct({
			steps: Schema.Array(
				Schema.Struct({
					with: Schema.optionalKey(
						Schema.Struct({ "machine-images": Schema.optionalKey(Schema.String) }),
					),
				}),
			),
		}),
	}),
})

const Selected = Schema.fromJsonString(
	Schema.Array(
		Schema.Struct({
			group: Schema.String,
			journeyTimeout: Schema.optionalKey(TimeoutMinutes),
			jobTimeout: Schema.optionalKey(TimeoutMinutes),
		}),
	),
)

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

const Summaries = Schema.Struct({
	jobs: Schema.Struct({
		test: Schema.Struct({ if: Schema.String, steps: Schema.Tuple([SummaryStep]) }),
		workerd: Schema.Struct({ if: Schema.String, steps: Schema.Tuple([SummaryStep]) }),
	}),
})

const summary = (name: "test" | "workerd", results: Readonly<Record<string, string>>) => {
	const job = workflow("ci.yml", Summaries).jobs[name]
	expect(job.if).toBe("${{ !cancelled() }}")
	const [step] = job.steps
	expect(Object.keys(step.env)).toEqual(expect.arrayContaining(Object.keys(results)))
	const { status, stdout } = spawnSync("bash", ["-e", "-c", step.run], {
		encoding: "utf8",
		env: { PATH: process.env.PATH, ...results },
	})
	return { passes: status === 0, stdout }
}

it("fails both required summaries of a pull request when static or typecheck is red", () => {
	for (const [STATIC, TYPECHECK] of [
		["failure", "success"],
		["success", "failure"],
	] as const) {
		const gate = { EVENT: "pull_request", STATIC, TYPECHECK }
		for (const { passes, stdout } of [
			summary("test", { ...gate, PACKAGES: "skipped", JOURNEYS: "skipped" }),
			summary("workerd", { ...gate, LANES: "[]", MAIN: "skipped", PR: "skipped" }),
		]) {
			expect(passes).toBe(false)
			expect(stdout).toContain(`static ended in ${STATIC} and typecheck in ${TYPECHECK}`)
		}
	}
})

it("rejects a failed static check even when parallel tests pass", () => {
	const gate = { EVENT: "pull_request", STATIC: "failure", TYPECHECK: "success" }
	expect(
		summary("test", {
			...gate,
			PACKAGES: "success",
			METRICS: "success",
			DASHBOARD: "false",
			JOURNEYS: "skipped",
		}).passes,
	).toBe(false)
	expect(
		summary("workerd", { ...gate, LANES: "[{}]", MAIN: "skipped", PR: "success" }).passes,
	).toBe(false)
})

it("fails the required test check when the codebase metrics check did not pass", () => {
	const green = {
		STATIC: "success",
		TYPECHECK: "success",
		PACKAGES: "success",
		JOURNEYS: "success",
	}
	for (const EVENT of ["pull_request", "push"]) {
		const metrics = (METRICS: string) =>
			summary("test", { ...green, EVENT, METRICS, DASHBOARD: "false" })
		expect(metrics("success").passes).toBe(true)
		for (const result of ["failure", "cancelled", "skipped"]) {
			expect(metrics(result).passes).toBe(false)
			expect(metrics(result).stdout).toContain(`codebase metrics check ended in ${result}`)
		}
	}
})

it("accepts skipped browser journeys only when the pull request leaves the Dashboard alone", () => {
	const green = { EVENT: "pull_request", STATIC: "success", TYPECHECK: "success" }
	const journeys = (DASHBOARD: string, JOURNEYS: string) =>
		summary("test", { ...green, PACKAGES: "success", METRICS: "success", DASHBOARD, JOURNEYS })
			.passes
	expect(journeys("false", "skipped")).toBe(true)
	expect(journeys("true", "success")).toBe(true)
	expect(journeys("true", "failure")).toBe(false)
	expect(journeys("true", "skipped")).toBe(false)
	expect(journeys("", "skipped")).toBe(false)
})

it("accepts skipped Workerd lanes only when the pull request needs none", () => {
	const green = { EVENT: "pull_request", STATIC: "success", TYPECHECK: "success", MAIN: "skipped" }
	const lanes = (LANES: string, PR: string) => summary("workerd", { ...green, LANES, PR }).passes
	expect(lanes("[]", "skipped")).toBe(true)
	expect(lanes('[{"name":"turn-budget"}]', "success")).toBe(true)
	expect(lanes('[{"name":"turn-budget"}]', "skipped")).toBe(false)
	expect(lanes('[{"name":"turn-budget"}]', "failure")).toBe(false)
	expect(lanes("", "skipped")).toBe(false)
})

it("runs every Workerd group in exactly one CI leg after merge", () => {
	const legs = workflow("ci.yml", Ci).jobs["workerd-tests"].strategy.matrix.leg
	expect(legs.map((leg) => leg.group).toSorted()).toEqual(groupNames.filter(isWorkerd).toSorted())
	expect(legs.map((leg) => leg.name)).toEqual(legs.map((leg) => leg.group))
})

it("runs every other journey group in the journeys job after merge", () => {
	const journeys = workflow("ci.yml", Ci).jobs.journeys.strategy.matrix.group
	expect(journeys.toSorted()).toEqual(groupNames.filter((name) => !isWorkerd(name)).toSorted())
})

it("runs only the Dashboard's browser journeys in the journeys job of a pull request", () => {
	const { group, exclude } = workflow("ci.yml", Ci).jobs.journeys.strategy.matrix
	const left = group.filter((name) => !exclude.includes(`{"group":"${name}"}`))
	expect(left).toEqual(["browser-dashboard"])
})

it("puts every browser file in exactly one group", () => {
	const files = readdirSync(join(root, "apps/app/test"))
		.filter((name) => name.startsWith("browser-") && name.endsWith(".test.ts"))
		.map((name) => `test/${name}`)
	const grouped = groupNames
		.filter((name) => name.startsWith("browser"))
		.flatMap((name) => [...groups[name].files])
	expect(grouped.toSorted()).toEqual(files.toSorted())
})

it("offers every group when verifying a candidate by hand", () => {
	const options = workflow("verify-candidate.yml", Candidate).on.workflow_dispatch.inputs.group
		.options
	expect(options.toSorted()).toEqual(["all", ...groupNames].toSorted())
})

it("asks for the machine images in the candidate groups that use them", () => {
	const { steps } = workflow("verify-candidate.yml", CandidateSetup).jobs.verify
	const asked = steps.flatMap((step) => step.with?.["machine-images"] ?? []).join()
	expect(groupNames.filter((name) => asked.includes(`"${name}"`))).toEqual(
		groupNames.filter(usesMachineImages),
	)
})

/** Runs the candidate workflow's own choice of groups. */
const selectGroups = (group: string, more = "", tag = "", predecessor = "") => {
	const directory = mkdtempSync(join(tmpdir(), "checkfu-candidate-groups-"))
	try {
		const select = workflow("verify-candidate.yml", Candidate).jobs.packages.steps.find(
			({ id }) => id === "selection",
		)
		const output = join(directory, "output")
		const { status, stderr } = spawnSync("bash", ["-e", "-c", select?.run ?? "exit 1"], {
			cwd: root,
			encoding: "utf8",
			env: {
				PATH: process.env.PATH,
				VERIFY_GROUP: group,
				MORE_GROUPS: more,
				DEPLOYMENT_TAG: tag,
				UPGRADE_FROM_TAG: predecessor,
				GITHUB_OUTPUT: output,
			},
		})
		return {
			status,
			stderr,
			selected:
				status === 0
					? Schema.decodeSync(Selected)(readFileSync(output, "utf8").trim().slice("groups=".length))
					: [],
		}
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
}

it("gives every candidate Workerd group more time than it gets on main", () => {
	const { status, stderr, selected } = selectGroups("all")
	expect(status, stderr).toBe(0)
	expect(selected.map(({ group }) => group)).toEqual(groupNames)
	const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8")
	for (const { name, timeout, jobTimeout } of legLimits(ci)) {
		const candidate = selected.find(({ group }) => group === name)
		expect(candidate?.journeyTimeout, name).toBeGreaterThan(timeout)
		expect(candidate?.jobTimeout, name).toBeGreaterThan(jobTimeout)
	}
})

it("requires all groups for a tagged upgrade", () => {
	const run = selectGroups("all", "", "v1.2.3", "v1.2.2")
	expect(run.status, run.stderr).toBe(0)
	expect(run.selected.map(({ group }) => group)).toEqual(groupNames)
	expect(selectGroups("machines", "", "v1.2.3", "v1.2.2").stderr).toContain("requires group all")
})

it("verifies the chosen candidate groups, each once", () => {
	const names = (group: string, more?: string) =>
		selectGroups(group, more).selected.map((selected) => selected.group)
	expect(names("machines")).toEqual(["machines"])
	expect(names("sandboxes", " machines  self-hosted machines sandboxes ").toSorted()).toEqual([
		"machines",
		"sandboxes",
		"self-hosted",
	])
})

it("refuses an unknown candidate group, and more groups beside all", () => {
	const unknown = selectGroups("machines", "sandboxes no-such-group")
	expect(unknown.status).not.toBe(0)
	expect(unknown.stderr).toContain("No verification group is named no-such-group")
	expect(selectGroups("all", "machines").status).not.toBe(0)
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

it("counts the package tests and the codebase metrics in the result of every run", () => {
	const summary = Schema.Struct({ needs: Schema.Array(Schema.String) })
	const { jobs } = workflow(
		"ci.yml",
		Schema.Struct({ jobs: Schema.Struct({ test: summary, "main-result": summary }) }),
	)
	expect(jobs.test.needs).toContain("test-packages")
	expect(jobs["main-result"].needs).toContain("test-packages")
	expect(jobs.test.needs).toContain("codebase-metrics")
	expect(jobs["main-result"].needs).toContain("codebase-metrics")
})
