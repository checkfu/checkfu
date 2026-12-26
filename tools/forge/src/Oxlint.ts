import { execFileSync, spawnSync } from "node:child_process"
import { extname, resolve } from "node:path"
import { REPO_ROOT } from "./CheckDirectives.ts"

/** Kinds of file that oxlint neither checks nor takes types or settings from. Any other kind runs it. */
const UNREAD = new Set([
	".md",
	".mdx",
	".py",
	".gif",
	".ico",
	".jpeg",
	".jpg",
	".png",
	".svg",
	".webp",
])

/**
 * The files that a pull request changes, from its merge commit's first parent. A renamed file counts
 * under both names. Undefined outside a pull request, and when this is not its merge commit.
 */
export const changedFiles = (
	event: string | undefined,
	root: string,
): ReadonlyArray<string> | undefined => {
	if (event !== "pull_request") {
		return undefined
	}
	const git = (...args: ReadonlyArray<string>) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
	try {
		git("rev-parse", "--verify", "--quiet", "HEAD^2^{commit}")
		return git("diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD")
			.split("\0")
			.filter((file) => file !== "")
	} catch {
		return undefined
	}
}

/** Whether oxlint can read any of the changed files. An empty list says nothing, so it counts as yes. */
export const reads = (changed: ReadonlyArray<string>): boolean =>
	changed.length === 0 || changed.some((file) => !UNREAD.has(extname(file)))

/** Why oxlint has nothing to check, or undefined when it runs. It can skip only on a pull request. */
export const reasonToSkip = (event: string | undefined, root: string): string | undefined => {
	const changed = changedFiles(event, root)
	if (changed === undefined || reads(changed)) {
		return undefined
	}
	const kinds = [...new Set(changed.map((file) => extname(file)))].toSorted().join(", ")
	return `it reads none of the ${changed.length} changed files (${kinds})`
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
	const reason = reasonToSkip(process.env["GITHUB_EVENT_NAME"], REPO_ROOT)
	if (reason === undefined) {
		const { error, status } = spawnSync(
			"effect-tsgo",
			[
				"oxlint",
				"--disable-nested-config",
				"--type-aware",
				"--deny-warnings",
				"--report-unused-disable-directives",
				".",
				...process.argv.slice(2),
			],
			{ cwd: REPO_ROOT, stdio: "inherit" },
		)
		if (error !== undefined) {
			throw error
		}
		process.exitCode = status ?? 1
	} else {
		process.stdout.write(`oxlint skipped: ${reason}. Main's own run lints everything.\n`)
	}
}
