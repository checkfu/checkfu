import { execFileSync } from "node:child_process"
import { mkdtemp, readdir, rename, rm, symlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { REPO_ROOT } from "./WorkerdStack.ts"

export const git = (...args: ReadonlyArray<string>) =>
	execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" }).trim()

/** The import specifier of an API module in a checkout, for a generated stack file. */
export const apiModule = (root: string, name: string) =>
	JSON.stringify(join(root, "apps/api", name + ".ts"))

const stableTag = /^v\d+\.\d+\.\d+$/u

/** Checks out and installs the last stable release before this commit, beside this checkout. */
export const checkoutPreviousRelease = async () => {
	const tag =
		process.env["CHECKFU_UPGRADE_FROM_TAG"] ||
		git("tag", "--merged", "HEAD^", "--sort=-version:refname")
			.split("\n")
			.find((name) => stableTag.test(name))
	if (!tag || !stableTag.test(tag)) {
		throw new Error("Expected a previous stable release tag.")
	}
	const previous = git("rev-parse", `refs/tags/${tag}^{commit}`)
	const candidate = git("rev-parse", "HEAD")
	if (candidate === previous) {
		throw new Error(`This commit is the release ${tag} itself.`)
	}
	const folder = await mkdtemp(join(tmpdir(), "worker-skew-"))
	const released = join(folder, "released")
	const remove = async () => {
		try {
			git("worktree", "remove", "--force", released)
		} finally {
			await rm(folder, { recursive: true, force: true })
		}
	}
	try {
		git("worktree", "add", "--detach", released, previous)
		execFileSync("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], {
			cwd: released,
			stdio: "inherit",
		})
		// Alchemy plans both stacks in one process. Share matching third-party runtimes so
		// Effect's Redacted registry can read configuration across the two revisions.
		const store = "node_modules/.bun"
		const installed = new Set(await readdir(join(REPO_ROOT, store)))
		for (const name of await readdir(join(released, store))) {
			if (!/^(?:effect|alchemy|@alchemy\.run\+cloudflare)@/u.test(name)) {
				continue
			}
			if (!installed.has(name)) {
				throw new Error("Incompatible planning dependency: " + name)
			}
			const target = join(released, store, name)
			await rename(target, join(folder, name))
			await symlink(join(REPO_ROOT, store, name), target, "dir")
		}
	} catch (error) {
		await remove()
		throw error
	}
	return { tag, previous, candidate, folder, released, remove }
}
