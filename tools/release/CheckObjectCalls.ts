import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { acceptedCallChanges } from "./ObjectCallList.ts"
import { callChanges } from "./ObjectCalls.ts"
import type { SourceTree } from "./ObjectCalls.ts"

/**
 * Run by hand before a release: `bun run release:object-calls [previous] [candidate]`.
 *
 * Workers take new code at once. An idle Durable Object takes it at its next call, a busy one keeps the
 * code it has for up to the `maxDelay` in Compatibility.ts (24 hours for sessions).
 *
 * A new method alone is no finding: what counts is who calls it, and from where. The API Worker runs
 * `makeSessionRunnerRemote`, which calls the session object's `runner*` methods. `makeSessionRunner`
 * runs inside that object, so its calls to its own session never meet another release.
 */
const root = resolve(import.meta.dirname, "../..")

const git = (arguments_: ReadonlyArray<string>, input = ""): Buffer =>
	execFileSync("git", arguments_, { cwd: root, input, maxBuffer: 512 * 1024 * 1024 })

const sourceAt = (commit: string): SourceTree => {
	const paths = git(["ls-tree", "-r", "-z", "--name-only", commit, "apps/api/src", "packages"])
		.toString()
		.split("\0")
		.filter((path) => path.endsWith("/package.json") || path.endsWith(".ts"))
	const objects = git(["cat-file", "--batch"], paths.map((path) => `${commit}:${path}\n`).join(""))
	const tree = new Map<string, string>()
	let at = 0
	for (const path of paths) {
		const start = objects.indexOf("\n", at) + 1
		const size = Number(objects.toString("utf8", at, start).trim().split(" ").at(-1))
		tree.set(path, objects.toString("utf8", start, start + size))
		at = start + size + 1
	}
	return tree
}

const head = process.argv[3] ?? "HEAD"
// The candidate may carry its own tag already.
const previous =
	process.argv[2] ||
	git(["describe", "--tags", "--abbrev=0", "--match", "v*", `${head}^`])
		.toString()
		.trim()

const { changes, unread } = callChanges(sourceAt(previous), sourceAt(head))
const accepted = new Set(acceptedCallChanges.flatMap((group) => group.changes))
const open = changes.filter((change) => !accepted.has(change))
const past = [...accepted].filter((change) => !changes.includes(change))
const lines = (title: string, entries: ReadonlyArray<string>) =>
	entries.length === 0 ? "" : `${title}\n${entries.map((entry) => `  ${entry}\n`).join("")}`

process.stdout.write(
	`${lines("Answer not checked, its type is inferred:", unread)}${previous} -> ${head}: ${changes.length} differences, ${open.length} not in tools/release/ObjectCallList.ts\n`,
)
if (open.length > 0 || past.length > 0) {
	process.stderr.write(
		`${lines("After a deployment, objects of both releases call each other. Read who calls these, then repair the call or list it with its reason:", open)}${lines("Listed, but no longer a difference. Remove from tools/release/ObjectCallList.ts:", past)}`,
	)
	process.exitCode = 1
}
