import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, expect, it } from "vitest"
import { reads, reasonToSkip } from "../src/Oxlint.ts"

let root = ""
const git = (...args: ReadonlyArray<string>) =>
	execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], {
		cwd: root,
		stdio: "ignore",
	})
const write = (file: string) => {
	mkdirSync(dirname(join(root, file)), { recursive: true })
	writeFileSync(join(root, file), `changed ${file}\n`)
}
const commit = (message: string) => {
	git("add", "--all")
	git("commit", "--quiet", "--no-verify", "--allow-empty", "--message", message)
}
/** Checks out what GitHub checks out for a pull request: its merge into a main that moved on. */
const pullRequest = (change: () => void) => {
	repository()
	git("switch", "--quiet", "--create", "change")
	change()
	commit("change")
	git("switch", "--quiet", "main")
	write("src/only-on-main.ts")
	commit("main moves on")
	git("merge", "--quiet", "--no-ff", "--no-verify", "--message", "merge", "change")
}

const repository = () => {
	root = mkdtempSync(join(tmpdir(), "oxlint-"))
	git("init", "--quiet", "--initial-branch=main")
	for (const file of ["docs/a-page.mdx", "src/a-file.ts"]) {
		write(file)
	}
	commit("start")
}
afterEach(() => {
	if (root !== "") {
		rmSync(root, { recursive: true, force: true })
		root = ""
	}
})

it("skips on a pull request that changes only files oxlint cannot read, and says why", () => {
	pullRequest(() => {
		for (const file of ["README.md", "logo.svg", "client/a_file.py"]) {
			write(file)
		}
		rmSync(join(root, "docs/a-page.mdx"))
	})
	expect(reasonToSkip("pull_request", root)).toBe(
		"it reads none of the 4 changed files (.md, .mdx, .py, .svg)",
	)
})

it("always runs outside a pull request", () => {
	pullRequest(() => write("README.md"))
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
	pullRequest(() => rmSync(join(root, "src/a-file.ts")))
	expect(reasonToSkip("pull_request", root)).toBeUndefined()
})

it("runs for a code file renamed to a page", () => {
	pullRequest(() => renameSync(join(root, "src/a-file.ts"), join(root, "src/a-file.md")))
	expect(reasonToSkip("pull_request", root)).toBeUndefined()
})

it("runs when nothing changed", () => {
	expect(reads([])).toBe(true)
})

it("runs when this is not a merge commit", () => {
	repository()
	write("README.md")
	commit("a page")
	expect(reasonToSkip("pull_request", root)).toBeUndefined()
})

it("runs when the commit to compare with was not fetched", () => {
	pullRequest(() => write("README.md"))
	expect(reasonToSkip("pull_request", root)).toBeDefined()
	// How git marks a fetch of the newest commit only.
	copyFileSync(join(root, ".git/refs/heads/main"), join(root, ".git/shallow"))
	expect(reasonToSkip("pull_request", root)).toBeUndefined()
})
