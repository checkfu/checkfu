import { execFileSync } from "node:child_process"
import { appendFileSync, readFileSync } from "node:fs"
import { stripVTControlCharacters } from "node:util"
import * as Schema from "effect/Schema"
import { parse } from "yaml"
import { packageLegs } from "./PackageLegs.ts"
import { DEFAULT_STEP_TIMEOUT } from "./LegDurations.ts"

export const RESULT_JOB = "main result"
const RED_TITLE = "main is red: CI"
const FLAKE_TITLE = "CI flakes on main"
export const MAX_LEGS = 6
const MAX_BISECT_LEGS = 2
const MAX_NAMED_TESTS = 5
const FAILED_TEST = " FAIL  "
const ESCAPE = String.fromCharCode(27)
export const MAX_CANDIDATES = 6
export const BROWSER_STEP_TIMEOUT = 30
export const JOURNEY_STEP_TIMEOUT = 10
// A rerun starts without the turbo cache the original job restored.
const COLD_FACTOR = 3
const SETUP_MINUTES = 15

// Jobs in ci.yml that a rerun cannot or need not repeat: summaries of other jobs, the pull request
// legs, the packaging workflow, and the job that marks a run as finished.
export const NOT_RERUN = ["test", "workerd", "workerd-pr", "cli-platforms", "main-result"] as const
const SUMMARY_JOBS = new Set(["test", "workerd", RESULT_JOB])

const Step = Schema.Struct({
	run: Schema.optional(Schema.String),
	if: Schema.optional(Schema.String),
	env: Schema.optional(Schema.Record(Schema.String, Schema.String)),
})

const CiJob = Schema.Struct({
	name: Schema.optional(Schema.String),
	"timeout-minutes": Schema.optional(Schema.Union([Schema.Finite, Schema.String])),
	strategy: Schema.optional(
		Schema.Struct({
			matrix: Schema.Struct({
				leg: Schema.optional(
					Schema.Array(
						Schema.Struct({
							name: Schema.String,
							args: Schema.optional(Schema.String),
							group: Schema.optional(Schema.String),
							mode: Schema.optional(Schema.String),
							timeout: Schema.optional(Schema.Finite),
						}),
					),
				),
				group: Schema.optional(Schema.Array(Schema.String)),
			}),
		}),
	),
	steps: Schema.optional(Schema.Array(Step)),
})

const Ci = Schema.Struct({ jobs: Schema.Record(Schema.String, CiJob) })

export interface Leg {
	readonly job: string
	readonly name: string
	readonly command: string
	readonly timeout: number
	readonly jobTimeout: number
	readonly machineImages: "true" | "false"
	readonly chrome: string
}

export interface Rerun extends Leg {
	readonly commit: string
}

export interface Job {
	readonly name: string
	readonly conclusion: string | null
}

export type Signal = "none" | "green" | "red"
export type Outcome = "flake" | "break" | "pre-existing" | "unknown"

const holds = (condition: string | undefined, leg: string): boolean =>
	(condition ?? "")
		.replace("${{", "")
		.replace("}}", "")
		.split("&&")
		.map((term) => term.trim())
		.filter((term) => term !== "")
		.every((term) => {
			if (term === "!cancelled()") {
				return true
			}
			if (
				term === "github.event_name == 'pull_request'" ||
				term === "github.event_name != 'push'"
			) {
				return false
			}
			const match = /^matrix\.leg\.name (==|!=) '([^']+)'$/u.exec(term)
			if (match) {
				return match[1] === "==" ? leg === match[2] : leg !== match[2]
			}
			throw new Error(`MainTriage cannot read the step condition: ${term}`)
		})

const quote = (value: string) => `'${value.replaceAll("'", String.raw`'\''`)}'`

const script = (
	steps: ReadonlyArray<typeof Step.Type>,
	leg: string,
	values: Readonly<Record<string, string>>,
): string =>
	steps
		.flatMap((step) => {
			if (step.run === undefined || !holds(step.if, leg)) {
				return []
			}
			const run = Object.entries(values).reduce(
				(text, [key, value]) => text.replaceAll(`\${{ ${key} }}`, value),
				step.run ?? "",
			)
			const env = Object.entries(step.env ?? {}).map(
				([key, value]) => `export ${key}=${quote(value)}`,
			)
			if ([run, ...env].some((text) => text.includes("${{"))) {
				throw new Error(`MainTriage cannot read the step: ${run}`)
			}
			return [`(\n${[...env, run.trim()].join("\n")}\n)`]
		})
		.join("\n")

const leg = (fields: Omit<Leg, "jobTimeout" | "machineImages" | "chrome"> & Partial<Leg>): Leg => ({
	machineImages: "false",
	chrome: "",
	jobTimeout: fields.timeout + SETUP_MINUTES,
	...fields,
})

export const legs = (ciYaml: string): ReadonlyArray<Leg> => {
	const { jobs } = Schema.decodeUnknownSync(Ci)(parse(ciYaml))
	const skipped: ReadonlyArray<string> = NOT_RERUN
	return Object.entries(jobs)
		.filter(([key]) => !skipped.includes(key))
		.flatMap(([key, job]): ReadonlyArray<Leg> => {
			const title = job.name ?? key
			const steps = job.steps ?? []
			if (key === "workerd-tests") {
				return (job.strategy?.matrix.leg ?? []).map((entry) =>
					leg({
						job: key,
						name: title.replace("${{ matrix.leg.name }}", entry.name),
						command:
							`export CHECKFU_LOG_DOCKER_READINESS=1\nbun run verify ${entry.group ?? ""} ${entry.mode ?? ""}`.trim(),
						timeout: entry.timeout ?? DEFAULT_STEP_TIMEOUT,
						machineImages: "true",
					}),
				)
			}
			if (key === "journeys") {
				const chrome =
					steps.find((step) => step.env?.["CHROME_VERSION"] !== undefined)?.env?.[
						"CHROME_VERSION"
					] ?? ""
				return (job.strategy?.matrix.group ?? []).map((group) => {
					const browser = group.startsWith("browser")
					return leg({
						job: key,
						name: title.replace("${{ matrix.group }}", group),
						command: `bun run verify ${group}`,
						timeout: browser ? BROWSER_STEP_TIMEOUT : JOURNEY_STEP_TIMEOUT,
						machineImages: browser && group !== "browser-dashboard" ? "true" : "false",
						chrome: browser ? chrome : "",
					})
				})
			}
			const limit = job["timeout-minutes"]
			if (typeof limit !== "number") {
				throw new Error(`MainTriage needs a fixed time limit on the ${key} job`)
			}
			const timeout = limit * COLD_FACTOR
			const entries = key === "test-packages" ? packageLegs : job.strategy?.matrix.leg
			if (entries === undefined) {
				return [leg({ job: key, name: title, command: script(steps, "", {}), timeout })]
			}
			return entries.map((entry) =>
				leg({
					job: key,
					name: title.replace("${{ matrix.leg.name }}", entry.name),
					command: script(steps, entry.name, { "matrix.leg.args": entry.args ?? "" }),
					timeout,
				}),
			)
		})
}

const RED = new Set<string | null>(["failure", "cancelled", "timed_out"])

export const failedJobs = (jobs: ReadonlyArray<Job>): ReadonlyArray<string> =>
	jobs.flatMap((job) => (RED.has(job.conclusion) && !SUMMARY_JOBS.has(job.name) ? [job.name] : []))

// A run that was cancelled or replaced never reaches its result job, and says nothing about main.
export const signal = (jobs: ReadonlyArray<Job>): Signal => {
	if (jobs.find((job) => job.name === RESULT_JOB)?.conclusion !== "success") {
		return "none"
	}
	return failedJobs(jobs).length === 0 ? "green" : "red"
}

export interface State {
	readonly signal: Signal
	readonly tip: string
	readonly green: string | null
	// Commits after the last green one up to the tip, oldest first.
	readonly candidates: ReadonlyArray<string>
	readonly failed: ReadonlyArray<string>
	readonly notRerun: ReadonlyArray<string>
}

export interface Plan {
	readonly state: State
	readonly reruns: ReadonlyArray<Rerun>
}

export const plan = (input: {
	readonly jobs: ReadonlyArray<Job>
	readonly legs: ReadonlyArray<Leg>
	readonly tip: string
	readonly green: string | undefined
	readonly candidates: ReadonlyArray<string>
}): Plan => {
	const known = new Map(input.legs.map((entry) => [entry.name, entry]))
	const red = signal(input.jobs) === "red" ? failedJobs(input.jobs) : []
	const failed = red.filter((name) => known.has(name)).slice(0, MAX_LEGS)
	const commits = input.green === undefined ? [input.tip] : [input.tip, input.green]
	return {
		state: {
			signal: signal(input.jobs),
			tip: input.tip,
			green: input.green ?? null,
			candidates: input.candidates,
			failed,
			notRerun: red.filter((name) => !failed.includes(name)),
		},
		reruns: failed.flatMap((name) => {
			const entry = known.get(name)
			return entry === undefined ? [] : commits.map((commit) => ({ ...entry, commit }))
		}),
	}
}

export interface Result {
	readonly commit: string
	readonly leg: string
	readonly passed: boolean
}

// A job of the rerun workflow is named "<calling job> / <commit> <leg>".
export const results = (jobs: ReadonlyArray<Job>): ReadonlyArray<Result> =>
	jobs.flatMap((job) => {
		const inner = job.name.slice(job.name.indexOf(" / ") + 3)
		const space = inner.indexOf(" ")
		if (!job.name.includes(" / ") || space < 0) {
			return []
		}
		if (job.conclusion !== "success" && !RED.has(job.conclusion)) {
			return []
		}
		return [
			{
				commit: inner.slice(0, space),
				leg: inner.slice(space + 1),
				passed: job.conclusion === "success",
			},
		]
	})

const passed = (all: ReadonlyArray<Result>, commit: string | null, name: string) =>
	all.find((result) => result.commit === commit && result.leg === name)?.passed

export const classify = (state: State, all: ReadonlyArray<Result>, name: string): Outcome => {
	const tip = passed(all, state.tip, name)
	const green = passed(all, state.green, name)
	if (tip === true) {
		return "flake"
	}
	if (tip === undefined || green === undefined) {
		return "unknown"
	}
	return green ? "break" : "pre-existing"
}

const broken = (state: State, all: ReadonlyArray<Result>) =>
	state.failed.filter((name) => classify(state, all, name) === "break")

export const bisect = (
	state: State,
	all: ReadonlyArray<Result>,
	known: ReadonlyArray<Leg>,
): ReadonlyArray<Rerun> => {
	if (state.candidates.length < 2 || state.candidates.length > MAX_CANDIDATES) {
		return []
	}
	return broken(state, all)
		.slice(0, MAX_BISECT_LEGS)
		.flatMap((name) => {
			const entry = known.find((candidate) => candidate.name === name)
			return entry === undefined
				? []
				: state.candidates.slice(0, -1).map((commit) => ({ ...entry, commit }))
		})
}

// The first commit that fails, when every commit before it passes and every one after it fails.
export const culprit = (
	state: State,
	all: ReadonlyArray<Result>,
	name: string,
): string | undefined => {
	if (classify(state, all, name) !== "break" || state.candidates.at(-1) !== state.tip) {
		return undefined
	}
	const outcomes = state.candidates.map((commit) => passed(all, commit, name))
	const first = outcomes.indexOf(false)
	const clean =
		outcomes.every((outcome) => outcome !== undefined) &&
		outcomes.every((outcome, index) => outcome === index < first)
	return clean ? state.candidates[first] : undefined
}

export interface Report {
	readonly flakes: ReadonlyArray<string>
	readonly red: ReadonlyArray<string>
	readonly culprits: ReadonlyArray<string>
}

// Vitest names each failed test on a line of its own. gh prints the escape character as "^[".
export const failedTests = (log: string): ReadonlyArray<string> => [
	...new Set(
		stripVTControlCharacters(log.replaceAll("^[", ESCAPE))
			.split("\n")
			.flatMap((line) => {
				const at = line.indexOf(FAILED_TEST)
				return at < 0 ? [] : [line.slice(at + FAILED_TEST.length).trim()]
			}),
	),
]

const withTests = (line: string, tests: ReadonlyArray<string>): string =>
	[
		line,
		...tests.slice(0, MAX_NAMED_TESTS).map((test) => `  - \`${test.replaceAll("`", "'")}\``),
		...(tests.length > MAX_NAMED_TESTS ? [`  - and ${tests.length - MAX_NAMED_TESTS} more`] : []),
	].join("\n")

export const report = (
	state: State,
	all: ReadonlyArray<Result>,
	tests: ReadonlyMap<string, ReadonlyArray<string>> = new Map(),
): Report => {
	const flakes: Array<string> = []
	const red: Array<string> = state.notRerun.map((name) =>
		withTests(`- \`${name}\`: not rerun`, tests.get(name) ?? []),
	)
	const culprits = new Set<string>()
	for (const name of state.failed) {
		const outcome = classify(state, all, name)
		const say = (line: string) => withTests(line, tests.get(name) ?? [])
		if (outcome === "flake") {
			flakes.push(say(`- \`${name}\` failed at ${state.tip} and passed when rerun`))
		} else if (outcome === "pre-existing") {
			red.push(say(`- \`${name}\`: fails again, and now fails at the last green commit too`))
		} else if (outcome === "unknown") {
			red.push(say(`- \`${name}\`: fails again; no result at the last green commit`))
		} else {
			const commit = culprit(state, all, name)
			if (commit === undefined) {
				red.push(say(`- \`${name}\`: broken since the last green commit; no single commit found`))
			} else {
				culprits.add(commit)
				red.push(say(`- \`${name}\`: broken by ${commit}`))
			}
		}
	}
	return { flakes, red, culprits: [...culprits] }
}

const Jobs = Schema.Array(
	Schema.Struct({
		jobs: Schema.Array(
			Schema.Struct({
				id: Schema.Finite,
				name: Schema.String,
				conclusion: Schema.NullOr(Schema.String),
			}),
		),
	}),
)
const Runs = Schema.Struct({
	workflow_runs: Schema.Array(Schema.Struct({ head_sha: Schema.String })),
})
const StateJson = Schema.fromJsonString(
	Schema.Struct({
		signal: Schema.Literals(["none", "green", "red"]),
		tip: Schema.String,
		green: Schema.NullOr(Schema.String),
		candidates: Schema.Array(Schema.String),
		failed: Schema.Array(Schema.String),
		notRerun: Schema.Array(Schema.String),
	}),
)

const exec = (command: string, args: ReadonlyArray<string>): string =>
	execFileSync(command, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim()

const attempt = (command: string, args: ReadonlyArray<string>): boolean => {
	try {
		exec(command, args)
		return true
	} catch {
		return false
	}
}

const need = (name: string): string => {
	const value = process.env[name]
	if (value === undefined || value === "") {
		throw new Error(`${name} is not set`)
	}
	return value
}

const jobsOf = (repository: string, run: string) =>
	Schema.decodeSync(Schema.fromJsonString(Jobs))(
		exec("gh", [
			"api",
			"--paginate",
			"--slurp",
			`repos/${repository}/actions/runs/${run}/jobs?per_page=100`,
		]),
	).flatMap((page) => page.jobs)

// A log that cannot be read leaves the report without test names.
const testsOf = (repository: string, job: number): ReadonlyArray<string> => {
	try {
		return failedTests(
			exec("gh", ["run", "view", "--repo", repository, "--job", String(job), "--log-failed"]),
		)
	} catch {
		return []
	}
}

const output = (values: Readonly<Record<string, string>>) => {
	for (const [key, value] of Object.entries(values)) {
		appendFileSync(need("GITHUB_OUTPUT"), `${key}=${value}\n`)
	}
}

const openIssue = (title: string): string =>
	exec("gh", [
		"issue",
		"list",
		"--state",
		"open",
		"--search",
		`"${title}" in:title`,
		"--json",
		"number,title",
		"--jq",
		`[.[] | select(.title == "${title}")][0].number // empty`,
	])

const record = (title: string, body: string) => {
	const open = openIssue(title)
	exec(
		"gh",
		open === ""
			? ["issue", "create", "--title", title, "--body", body]
			: ["issue", "comment", open, "--body", body],
	)
}

const revert = (commit: string, why: string): string | undefined => {
	const branch = `triage/revert-${commit.slice(0, 12)}`
	try {
		const subject = exec("git", ["log", "-1", "--format=%s", commit])
		exec("git", ["checkout", "--force", "-B", branch, "origin/main"])
		exec("git", ["revert", "--no-edit", commit])
		exec("git", ["push", "--force", "origin", branch])
		const open = exec("gh", ["pr", "list", "--head", branch, "--json", "url", "--jq", ".[].url"])
		if (open === "") {
			exec("gh", [
				"pr",
				"create",
				"--base",
				"main",
				"--head",
				branch,
				"--title",
				`revert: ${subject}`,
				"--body",
				why,
			])
		}
		return exec("git", ["rev-parse", "HEAD"])
	} catch {
		attempt("git", ["revert", "--abort"])
		return undefined
	}
}

if (import.meta.main) {
	const repository = need("GITHUB_REPOSITORY")
	const server = process.env["GITHUB_SERVER_URL"] ?? "https://github.com"
	const mode = process.argv[2]
	const known = legs(
		readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"),
	)
	if (mode === "plan") {
		const tip = need("TIP")
		const green = Schema.decodeSync(Schema.fromJsonString(Runs))(
			exec("gh", [
				"api",
				`repos/${repository}/actions/workflows/ci.yml/runs?branch=main&event=push&status=success&per_page=1`,
			]),
		).workflow_runs[0]?.head_sha
		const ancestor =
			green !== undefined &&
			green !== tip &&
			attempt("git", ["merge-base", "--is-ancestor", green, tip])
		const planned = plan({
			jobs: jobsOf(repository, need("RUN_ID")),
			legs: known,
			tip,
			green: ancestor ? green : undefined,
			candidates: ancestor
				? exec("git", ["rev-list", "--first-parent", "--reverse", `${green}..${tip}`]).split("\n")
				: [],
		})
		output({
			signal: planned.state.signal,
			state: JSON.stringify(planned.state),
			reruns: JSON.stringify(planned.reruns),
		})
	} else {
		const state = Schema.decodeSync(StateJson)(need("STATE"))
		const all = results(jobsOf(repository, need("GITHUB_RUN_ID")))
		if (mode === "bisect") {
			output({ reruns: JSON.stringify(bisect(state, all, known)) })
		} else if (mode === "conclude") {
			const run = `${server}/${repository}/actions/runs/${need("RUN_ID")}`
			const triage = `${server}/${repository}/actions/runs/${need("GITHUB_RUN_ID")}`
			if (state.signal === "green") {
				const open = openIssue(RED_TITLE)
				if (open !== "") {
					exec("gh", ["issue", "close", open, "--comment", `Green again at ${state.tip}: ${run}`])
				}
			} else if (state.signal === "red") {
				const named = new Set([...state.failed, ...state.notRerun])
				const found = report(
					state,
					all,
					new Map(
						jobsOf(repository, need("RUN_ID"))
							.filter((job) => named.has(job.name))
							.map((job) => [job.name, testsOf(repository, job.id)]),
					),
				)
				const footer = `Run: ${run}\nReruns: ${triage}`
				if (found.flakes.length > 0) {
					record(FLAKE_TITLE, `${found.flakes.join("\n")}\n\n${footer}`)
				}
				if (found.red.length > 0) {
					const why = `${found.red.join("\n")}\n\nCommit: ${state.tip}\n${footer}`
					const heads: Array<string> = []
					const notes: Array<string> = []
					for (const commit of found.culprits) {
						const head = revert(
							commit,
							`The CI run on main failed and reruns point at ${commit}.\n\n${why}`,
						)
						if (head === undefined) {
							notes.push(`No revert pull request for ${commit}: revert it by hand.`)
						} else {
							heads.push(head)
							notes.push(
								`Revert of ${commit}: ${server}/${repository}/pulls?q=head:triage/revert-${commit.slice(0, 12)}`,
							)
						}
					}
					const compare =
						state.green === null
							? []
							: [
									`Changes since the last green run: ${server}/${repository}/compare/${state.green}...${state.tip}`,
								]
					record(RED_TITLE, [why, ...notes, ...compare].join("\n\n"))
					output({ heads: heads.join(" ") })
				}
			}
		} else {
			throw new Error("Usage: MainTriage.ts plan | bisect | conclude")
		}
	}
}
