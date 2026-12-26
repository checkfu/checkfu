import { execFileSync } from "node:child_process"
import { copyFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { reads, reasonToSkip } from "../src/Oxlint.ts"

let root = ""
afterEach(() => {
	if (root !== "") {
		rmSync(root, { recursive: true, force: true })
		root = ""
	}
})

const add = (file: string) => `M 644 inline ${file}\ndata 4\nnew\n`
const remove = (file: string) => `D ${file}\n`
const commit = (branch: string, mark: number, parents: string, ...changes: ReadonlyArray<string>) =>
	`commit refs/heads/${branch}\nmark :${mark}\ncommitter test <test@example.com> 0 +0000\ndata 0\n${parents}${changes.join("")}\n`

/** Writes a repository in two git processes, because a busy machine takes long to start each. */
const repository = (...commits: ReadonlyArray<string>) => {
	root = mkdtempSync(join(tmpdir(), "oxlint-"))
	execFileSync("git", ["init", "--quiet", "--initial-branch=main"], { cwd: root })
	execFileSync("git", ["fast-import", "--quiet"], { cwd: root, input: commits.join("") })
}
const start = commit("main", 1, "", add("docs/a-page.mdx"), add("src/a-file.ts"))
/** What GitHub checks out for a pull request: its merge into a main that moved on. */
const pullRequest = (...changes: ReadonlyArray<string>) => {
	repository(
		start,
		commit("change", 2, "from :1\n", ...changes),
		commit("main", 3, "from :1\n", add("src/only-on-main.ts")),
		commit("main", 4, "from :3\nmerge :2\n", ...changes),
	)
}

it("skips on a pull request that changes only files oxlint cannot read, and says why", () => {
	pullRequest(add("README.md"), add("logo.svg"), add("client/a_file.py"), remove("docs/a-page.mdx"))
	expect(reasonToSkip("pull_request", root)).toBe(
		"it reads none of the 4 changed files (.md, .mdx, .py, .svg)",
	)
})

it("always runs outside a pull request", () => {
	pullRequest(add("README.md"))
	for (const event of ["push", "merge_group", "workflow_dispatch", "workflow_run", "", undefined]) {
		expect(reasonToSkip(event, root), event).toBeUndefined()
	}
})

it.each([
	"src/a-file.ts",
	"src/new.tsx",
	"scripts/run.mjs",
	"package.json",
	"tsconfig.base.json",
	"oxlint.config.ts",
	"bun.lock",
	".gitignore",
	".github/workflows/ci.yml",
	"patches/a.patch",
	"docs/PAGE.MD",
	"an-unknown-kind.xyz",
	"no-kind",
])("runs for a change to %s, also beside a page", (file) => {
	expect(reads(["docs/a-page.mdx"])).toBe(false)
	expect(reads(["docs/a-page.mdx", file])).toBe(true)
})

it("runs for a deleted code file", () => {
	pullRequest(remove("src/a-file.ts"))
	expect(reasonToSkip("pull_request", root)).toBeUndefined()
})

it("runs for a code file renamed to a page", () => {
	pullRequest(remove("src/a-file.ts"), add("src/a-file.md"))
	expect(reasonToSkip("pull_request", root)).toBeUndefined()
})

it("runs when nothing changed", () => {
	expect(reads([])).toBe(true)
})

it("runs when this is not a merge commit", () => {
	repository(start, commit("main", 2, "from :1\n", add("README.md")))
	expect(reasonToSkip("pull_request", root)).toBeUndefined()
})

it("runs when the commit to compare with was not fetched", () => {
	pullRequest(add("README.md"))
	expect(reasonToSkip("pull_request", root)).toBeDefined()
	// How git marks a fetch of the newest commit only.
	copyFileSync(join(root, ".git/refs/heads/main"), join(root, ".git/shallow"))
	expect(reasonToSkip("pull_request", root)).toBeUndefined()
})
