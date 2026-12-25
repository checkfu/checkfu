import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { dirname, relative, resolve } from "node:path"
import { REPO_ROOT } from "./CheckDirectives.ts"

export const git = (...args: ReadonlyArray<string>): ReadonlyArray<string> =>
	execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" })
		.split("\0")
		.filter((file) => file !== "")

export const trackedFiles: ReadonlySet<string> = new Set(git("ls-files", "-z"))

const packageFile = (from: string, value: string): string => {
	try {
		return createRequire(resolve(REPO_ROOT, from)).resolve(value)
	} catch {
		// Service tags also begin with the package scope.
		return ""
	}
}

/**
 * The paths from the repository root that strings in the file `from` stand for, when `exists` holds:
 * an import, a relative path or a path from the root. A glob stands for the folder it starts in. A
 * path put together from pieces is not seen.
 */
export const pathsFrom = (
	from: string,
	values: Iterable<string>,
	exists: (path: string) => boolean,
): ReadonlyArray<string> =>
	[...values].flatMap((value) => {
		const [start = "", ...glob] = value.split("*")
		const named = glob.length === 0 ? value : start.slice(0, start.lastIndexOf("/") + 1)
		const path = relative(
			REPO_ROOT,
			named.startsWith("@checkfu/")
				? packageFile(from, named)
				: resolve(REPO_ROOT, named.startsWith(".") ? dirname(from) : "", named),
		)
		return exists(path) ? [path] : []
	})
