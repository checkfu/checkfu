import { spawnSync } from "node:child_process"
import { resolve } from "node:path"
import { REPO_ROOT } from "./CheckDirectives.ts"
import { changedFiles } from "./Oxlint.ts"

/** Turbo knows which packages a file in these folders reaches. A change anywhere else checks all. */
const TRACED = ["apps/", "packages/", "examples/", "release-notes/"]

/** Whether checking only the packages that a change reaches is enough. An unknown change needs all. */
export const affectedIsEnough = (changed: ReadonlyArray<string> | undefined): boolean =>
	changed !== undefined &&
	changed.length > 0 &&
	changed.every((file) => TRACED.some((folder) => file.startsWith(folder)))

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	const affected = affectedIsEnough(changedFiles(process.env["GITHUB_EVENT_NAME"], REPO_ROOT))
	process.stdout.write(
		affected
			? "Type-checking the packages that this pull request reaches. Main checks every package.\n"
			: "Type-checking every package.\n",
	)
	const { error, status } = spawnSync(
		"turbo",
		[
			"run",
			"typecheck",
			"--output-logs=errors-only",
			"--continue",
			...(affected ? ["--affected"] : []),
			...process.argv.slice(2),
			// By default each package gets four checkers, and each of them works out the types they share
			// again: on a CI runner that took 40 s longer and left 1 GB of memory instead of 10.
			"--",
			"--checkers",
			"1",
		],
		{ cwd: REPO_ROOT, stdio: "inherit", env: { ...process.env, TURBO_SCM_BASE: "HEAD^1" } },
	)
	if (error !== undefined) {
		throw error
	}
	process.exitCode = status ?? 1
}
