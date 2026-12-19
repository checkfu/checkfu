import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { parse } from "yaml"

export const LANE_STEP = "Run the lane"

const CiStep = Schema.Struct({
	name: Schema.optional(Schema.String),
	"timeout-minutes": Schema.optional(Schema.Finite),
})

const Ci = Schema.Struct({
	jobs: Schema.Struct({
		main: Schema.Struct({
			"timeout-minutes": Schema.Finite,
			strategy: Schema.Struct({ matrix: Schema.Struct({ lane: Schema.Array(Schema.Int) }) }),
			steps: Schema.Array(CiStep),
		}),
	}),
})

const Runs = Schema.Struct({ workflow_runs: Schema.Array(Schema.Struct({ id: Schema.Finite })) })

const Step = Schema.Struct({
	name: Schema.String,
	conclusion: Schema.NullOr(Schema.String),
	started_at: Schema.NullOr(Schema.String),
	completed_at: Schema.NullOr(Schema.String),
})

const Jobs = Schema.Struct({
	jobs: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			conclusion: Schema.NullOr(Schema.String),
			steps: Schema.Array(Step),
		}),
	),
})

export interface Limits {
	readonly name: string
	readonly timeout: number
	readonly jobTimeout: number
}

export interface Measured {
	readonly leg: string
	readonly samples: number
	readonly medianMinutes: number
	readonly p95Minutes: number
	readonly timeout: number
}

/** Each lane's limits: its run step's, and the job's that holds it. */
export const legLimits = (ciYaml: string): ReadonlyArray<Limits> => {
	const { main } = Schema.decodeUnknownSync(Ci)(parse(ciYaml)).jobs
	const timeout = main.steps.find((step) => step.name === LANE_STEP)?.["timeout-minutes"]
	if (timeout === undefined) {
		throw new Error(`The ${LANE_STEP} step in ci.yml needs a time limit.`)
	}
	return main.strategy.matrix.lane.map((lane) => ({
		name: `lane ${lane}`,
		timeout,
		jobTimeout: main["timeout-minutes"],
	}))
}

export const percentile = (values: ReadonlyArray<number>, fraction: number): number => {
	const sorted = values.toSorted((a, b) => a - b)
	return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)] ?? 0
}

export const measure = (
	limits: ReadonlyArray<Limits>,
	minutesByLeg: ReadonlyMap<string, ReadonlyArray<number>>,
): ReadonlyArray<Measured> =>
	limits.map((limit) => {
		const minutes = minutesByLeg.get(limit.name) ?? []
		return {
			leg: limit.name,
			samples: minutes.length,
			medianMinutes: percentile(minutes, 0.5),
			p95Minutes: percentile(minutes, 0.95),
			timeout: limit.timeout,
		}
	})

export const closeToLimit = (measured: Measured): boolean =>
	measured.samples > 0 && measured.p95Minutes > (measured.timeout * 2) / 3

const gh = (path: string): string =>
	execFileSync("gh", ["api", path], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })

const minutesBetween = (start: string, end: string) =>
	(Date.parse(end) - Date.parse(start)) / 60_000

const collect = (repository: string, runCount: number, perLeg: number) => {
	const runs = Schema.decodeSync(Schema.fromJsonString(Runs))(
		gh(
			`repos/${repository}/actions/workflows/ci.yml/runs?branch=main&event=push&status=completed&per_page=${runCount}`,
		),
	).workflow_runs
	const minutesByLeg = new Map<string, Array<number>>()
	for (const run of runs) {
		const { jobs } = Schema.decodeSync(Schema.fromJsonString(Jobs))(
			gh(`repos/${repository}/actions/runs/${run.id}/jobs?per_page=100`),
		)
		for (const job of jobs) {
			const leg = /^lane \d+$/u.test(job.name) ? job.name : undefined
			const step = job.steps.find((candidate) => candidate.name === LANE_STEP)
			if (leg === undefined || step?.conclusion !== "success") {
				continue
			}
			if (step.started_at === null || step.completed_at === null) {
				continue
			}
			const samples = minutesByLeg.get(leg) ?? []
			if (samples.length < perLeg) {
				samples.push(minutesBetween(step.started_at, step.completed_at))
			}
			minutesByLeg.set(leg, samples)
		}
	}
	return minutesByLeg
}

const format = (value: number) => value.toFixed(1).padStart(5)

if (import.meta.main) {
	const check = process.argv.includes("--check")
	const repository = process.env["GITHUB_REPOSITORY"] ?? "checkfu/checkfu"
	const limits = legLimits(
		readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"),
	)
	const measured = measure(limits, collect(repository, 40, 30))
	process.stdout.write("leg                              runs  median    p95  step limit\n")
	for (const row of measured) {
		process.stdout.write(
			`${row.leg.padEnd(32)} ${String(row.samples).padStart(4)}  ${format(row.medianMinutes)}  ${format(row.p95Minutes)}  ${String(row.timeout).padStart(10)}${closeToLimit(row) ? "  over two thirds" : ""}\n`,
		)
	}
	const close = measured.filter(closeToLimit)
	if (check && close.length > 0) {
		process.stderr.write(
			`Over two thirds of the step limit at the 95th percentile: ${close.map((row) => row.leg).join(", ")}. Move items to other lanes in tools/release/Lanes.ts (LaneWeights.json), or raise the limit in ci.yml, from these numbers.\n`,
		)
		process.exit(1)
	}
}
