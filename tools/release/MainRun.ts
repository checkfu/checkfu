import { execFileSync } from "node:child_process"
import * as Schema from "effect/Schema"

const Runs = Schema.Struct({
	workflow_runs: Schema.Array(
		Schema.Struct({
			html_url: Schema.String,
			status: Schema.String,
			conclusion: Schema.NullOr(Schema.String),
		}),
	),
})

/**
 * Why main's CI does not qualify a commit for release, or undefined when a run of it succeeded.
 * The run's own conclusion decides: its "main result" job succeeds even when other jobs failed.
 */
export const mainRunProblem = (
	commit: string,
	runs: (typeof Runs.Type)["workflow_runs"],
): string | undefined => {
	if (runs.some(({ conclusion }) => conclusion === "success")) {
		return undefined
	}
	const active = runs.find(({ status }) => status !== "completed")
	if (active !== undefined) {
		return `Main's CI run on ${commit} is still ${active.status}. Wait for it to succeed, then rerun this job: ${active.html_url}`
	}
	const [latest] = runs
	return latest === undefined
		? `Main's CI never ran on ${commit}. Release a commit that was pushed to main and has a successful run.`
		: `Main's CI run on ${commit} ended as ${latest.conclusion}. Rerun it until it succeeds, then rerun this job: ${latest.html_url}`
}

if (import.meta.main) {
	const repository = process.env["GITHUB_REPOSITORY"] ?? "checkfu/checkfu"
	const commit = process.env["VERIFY_COMMIT"]
	if (commit === undefined || commit === "") {
		throw new Error("Set VERIFY_COMMIT to the commit to release.")
	}
	const { workflow_runs } = Schema.decodeSync(Schema.fromJsonString(Runs))(
		execFileSync(
			"gh",
			[
				"api",
				`repos/${repository}/actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${commit}`,
			],
			{ encoding: "utf8" },
		),
	)
	const problem = mainRunProblem(commit, workflow_runs)
	if (problem !== undefined) {
		process.stderr.write(`${problem}\n`)
		process.exitCode = 1
	}
}
