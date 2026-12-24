import { readFileSync } from "node:fs"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { parse } from "yaml"
import { mainRunProblem } from "./MainRun.ts"

const commit = "a".repeat(40)
const run = (status: string, conclusion: string | null) => ({
	html_url: `https://github.com/checkfu/checkfu/actions/runs/${status}-${conclusion}`,
	status,
	conclusion,
})

it("releases a commit whose main run succeeded, whatever else ran on it", () => {
	expect(mainRunProblem(commit, [run("completed", "success")])).toBeUndefined()
	expect(
		mainRunProblem(commit, [run("completed", "cancelled"), run("completed", "success")]),
	).toBeUndefined()
})

it.each(["failure", "cancelled", "timed_out"])("refuses a main run that ended as %s", (ended) => {
	const latest = run("completed", ended)
	const problem = mainRunProblem(commit, [latest])
	expect(problem).toContain(`run on ${commit} ended as ${ended}. Rerun it`)
	expect(problem).toContain(latest.html_url)
})

it.each(["queued", "pending", "in_progress"])(
	"asks to wait for a main run that is %s",
	(status) => {
		const active = run(status, null)
		const problem = mainRunProblem(commit, [run("completed", "failure"), active])
		expect(problem).toContain(`run on ${commit} is still ${status}. Wait for it`)
		expect(problem).toContain(active.html_url)
	},
)

it("refuses a commit that main never ran", () => {
	expect(mainRunProblem(commit, [])).toContain(`never ran on ${commit}`)
})

it("asks before the deployment bundle is written, with the right to read the runs", () => {
	const Workflow = Schema.Struct({
		jobs: Schema.Struct({
			release: Schema.Struct({
				permissions: Schema.Record(Schema.String, Schema.String),
				steps: Schema.Array(Schema.Struct({ run: Schema.optionalKey(Schema.String) })),
			}),
		}),
	})
	const { permissions, steps } = Schema.decodeUnknownSync(Workflow)(
		parse(
			readFileSync(
				new URL("../../.github/workflows/verify-candidate.yml", import.meta.url),
				"utf8",
			),
		),
	).jobs.release
	expect(permissions).toEqual({ contents: "read", actions: "read" })
	const commands = steps.flatMap(({ run }) => run ?? [])
	expect(commands[0]).toBe("bun tools/release/MainRun.ts")
	expect(commands[1]).toMatch(/^bun run verify release /u)
})
