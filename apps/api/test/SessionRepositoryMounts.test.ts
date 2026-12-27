import { execFile } from "node:child_process"
import type { ExecFileOptions } from "node:child_process"
import { chmod, symlink, writeFile, readFile, readdir, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { SessionResourceId } from "@checkfu/domain/Session"
import {
	CLONE,
	cloneCommand,
	cloneNotes,
	cloneRepository,
	codingArtifacts,
	keepClone,
	reuseTaskCommand,
} from "../src/Workspace/Repositories.ts"

const execute = promisify(execFile)
const run = (
	file: string,
	args: ReadonlyArray<string>,
	options?: Pick<ExecFileOptions, "cwd" | "env">,
) =>
	execute(file, args, {
		...options,
		env: {
			...process.env,
			...options?.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_SYSTEM: "/dev/null",
		},
	})
const git = async (cwd: string, ...args: Array<string>) => {
	const identity = ["-c", "user.email=test@example.com", "-c", "user.name=Test"]
	const { stdout } = await run("git", [...identity, ...args], { cwd })
	return stdout.trim()
}
const roots: Array<string> = []

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

const clone = async (dir: string) =>
	run("bash", ["-c", CLONE, "bash", "https://github.com/acme/api", dir, "default", "", "1"]).then(
		() => ({ code: 0, stderr: "" }),
		(error: unknown) => {
			const { code, stderr } = error as { readonly code: number; readonly stderr: string }
			return { code, stderr }
		},
	)

describe("repository mount paths", () => {
	it("refuses to count an existing directory that is not a clone as the cloned repository", async () => {
		const root = await mkdtemp(join(tmpdir(), "checkfu-mounts-"))
		roots.push(root)
		const unrelated = join(root, "api")
		await mkdir(unrelated)
		expect(await clone(unrelated)).toEqual({
			code: 3,
			stderr: `The repository's mount path ${unrelated} already exists and is not a clone, so https://github.com/acme/api was not cloned there.\n`,
		})
		const cloned = join(root, "cloned")
		await mkdir(join(cloned, ".git"), { recursive: true })
		expect(await clone(cloned)).toEqual({ code: 0, stderr: "" })
	})
})

it("creates a task branch once and delivers commits and binary changes applicable to clean clones", async () => {
	const root = await mkdtemp(join(tmpdir(), "task-"))
	roots.push(root)
	const dir = join(root, "work")
	const source = join(root, "source")
	const branch = "checkfu/sesn_example"
	await git(root, "init", "-q", source)
	await git(source, "commit", "--allow-empty", "-m", "base")
	const cloneTask = () => run("sh", ["-c", CLONE, "sh", source, dir, "default", "", "1", branch])
	await cloneTask()
	await writeFile(join(dir, "a.bin"), new Uint8Array([0, 1, 2]))
	await git(dir, "add", "a.bin")
	await git(dir, "commit", "-m", "add binary")
	await cloneTask()
	expect(await git(dir, "branch", "--show-current")).toBe(branch)
	const [cmd, ...args] = codingArtifacts(dir, root, branch)
	await run(cmd, args)
	for (const kind of ["diff", "patch"]) {
		const file = (await readdir(root)).find((name) => name.endsWith("." + kind))
		if (!file) {
			throw new Error("Missing " + kind)
		}
		const target = join(root, kind)
		await git(root, "clone", "-q", source, target)
		await git(target, kind === "patch" ? "am" : "apply", join(root, file))
		expect([...(await readFile(join(target, "a.bin")))]).toEqual([0, 1, 2])
	}
})

it.each([
	{ left: "on a branch of its own", end: [["branch", "-f", "checkfu/task", "refs/checkfu/base"]] },
	{
		left: "on the task branch, ending on newer work of others",
		end: [
			["checkout", "-q", "--detach", "refs/checkfu/base"],
			["commit", "-q", "--allow-empty", "-m", "upstream"],
		],
	},
])(
	"delivers every kind of change the agent left $left, whatever git's settings",
	async ({ left, end }) => {
		const root = await mkdtemp(join(tmpdir(), "task-"))
		roots.push(root)
		const [dir, source] = [join(root, "work"), join(root, "source")]
		await git(root, "init", "-q", source)
		for (const name of ["old name.txt", "gone.txt", "run.sh"]) {
			await writeFile(join(source, name), `${name}\n`.repeat(9))
		}
		await git(source, "add", "-A")
		await git(source, "commit", "-qm", "base")
		await run("sh", ["-c", CLONE, "sh", source, dir, "default", "", "1", "checkfu/task"])
		if (left === "on a branch of its own") {
			await git(dir, "checkout", "-qb", "fix/tests")
		}
		await git(dir, "mv", "old name.txt", "new name.txt")
		await git(dir, "rm", "-q", "gone.txt")
		await chmod(join(dir, "run.sh"), 0o755)
		await writeFile(join(dir, "empty.txt"), "")
		await git(dir, "add", "-A")
		await git(dir, "commit", "-qm", "change")
		const tree = await git(dir, "rev-parse", "HEAD^{tree}")
		for (const command of end) {
			await git(dir, ...command)
		}
		await git(dir, "config", "diff.noprefix", "true")
		await git(dir, "config", "format.noprefix", "true")
		await git(dir, "config", "color.ui", "always")
		const [cmd, ...args] = codingArtifacts(dir, root, "checkfu/task")
		await run(cmd, args)
		for (const kind of ["diff", "patch"]) {
			const file = (await readdir(root)).find((name) => name.endsWith("." + kind))
			const target = join(root, kind)
			await git(root, "clone", "-q", source, target)
			const apply = kind === "patch" ? ["am", "-q"] : ["apply", "--index"]
			await git(target, ...apply, join(root, String(file)))
			expect(await git(target, "write-tree")).toBe(tree)
		}
	},
)

it.each([null, { type: "branch" as const, name: "checkfu" }])(
	"creates a task branch from a branch named checkfu with checkout %j",
	async (checkout) => {
		const root = await mkdtemp(join(tmpdir(), "task-base-"))
		roots.push(root)
		const source = join(root, "source")
		const dir = join(root, "work")
		await run("git", ["init", "-q", "-b", "checkfu", source])
		await git(source, "commit", "--allow-empty", "-qm", "base")
		const branch = "checkfu/sess_next"
		const [file = "sh", ...args] = cloneCommand({
			id: SessionResourceId.make("sesrsc_api"),
			url: `file://${source}`,
			mount_path: dir,
			access: "read_only",
			checkout,
			coding_task: { branch, mode: "patch" },
		})
		await run(file, args)
		expect(await git(dir, "branch", "--show-current")).toBe(branch)
		const base = await git(source, "rev-parse", "refs/heads/checkfu")
		expect(await git(dir, "rev-parse", "HEAD", "refs/checkfu/base", "origin/checkfu")).toBe(
			[base, base, base].join("\n"),
		)
	},
)

it("reports a saved checkout's gaps when a task reuses it and on later turns", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "task-copy-"))
	roots.push(cwd)
	await git(cwd, "init", "-q", "-b", "checkfu/sess_first")
	await git(cwd, "commit", "--allow-empty", "-qm", "base")
	const gaps = "submodules\nlfs\n"
	const marker = join(cwd, ".git/checkfu-lacks")
	await writeFile(marker, gaps)
	const branch = "checkfu/sess_next"
	const reuse = async (source: string) => {
		const [file, ...args] = reuseTaskCommand(branch, source)
		return (await run(file, args, { cwd })).stdout
	}
	await expect(reuse("sess_missing")).rejects.toThrow()
	expect(await reuse("sess_first")).toBe(gaps)
	expect(await reuse("sess_first")).toBe(gaps)
	expect(await git(cwd, "branch", "--show-current")).toBe(branch)
	await rm(marker)
	expect(await reuse("sess_first")).toBe("")
})

it("checks out a pull request whose branch the repository does not have", async () => {
	const root = await mkdtemp(join(tmpdir(), "pull-"))
	roots.push(root)
	const source = join(root, "source")
	await git(root, "init", "-q", source)
	await git(source, "commit", "--allow-empty", "-m", "base")
	await git(source, "checkout", "-q", "--detach")
	await writeFile(join(source, "proposed.txt"), "from a fork\n")
	await git(source, "add", "proposed.txt")
	await git(source, "commit", "-m", "proposed")
	await git(source, "update-ref", "refs/pull/12/head", "HEAD")
	const proposed = await git(source, "rev-parse", "HEAD")
	await git(source, "checkout", "-q", "-")
	for (const depth of ["1", "full"]) {
		const dir = join(root, depth)
		const [shell, ...args] = cloneCommand(
			{
				id: SessionResourceId.make("sesrsc_api"),
				url: source,
				mount_path: dir,
				access: "read_write",
				checkout: { type: "pull_request", number: 12 },
			},
			{ depth: depth === "full" ? "full" : 1 },
		)
		await run(shell ?? "sh", args)
		expect(await git(dir, "rev-parse", "HEAD")).toBe(proposed)
		expect(await git(dir, "branch", "--show-current")).toBe("pull/12")
		expect(await readFile(join(dir, "proposed.txt"), "utf8")).toBe("from a fork\n")
	}
})

it("checks out only the folders a sparse mount names, on every kind of checkout", async () => {
	const root = await mkdtemp(join(tmpdir(), "sparse-"))
	roots.push(root)
	const source = join(root, "source")
	await git(root, "init", "-q", "-b", "main", source)
	for (const folder of ["packages/api/src", "packages/web", "docs"]) {
		await mkdir(join(source, folder), { recursive: true })
		await writeFile(join(source, folder, "file.txt"), folder)
	}
	await writeFile(join(source, "README.md"), "root")
	await git(source, "add", ".")
	await git(source, "commit", "-m", "base")
	const sha = await git(source, "rev-parse", "HEAD")
	await git(source, "update-ref", "refs/pull/3/head", sha)
	const checkouts = [
		null,
		{ type: "branch", name: "main" },
		{ type: "commit", sha },
		{ type: "pull_request", number: 3 },
	] as const
	for (const [index, checkout] of checkouts.entries()) {
		const dir = join(root, String(index))
		const branch = "checkfu/sesn_sparse"
		const [shell, ...args] = cloneCommand({
			id: SessionResourceId.make("sesrsc_api"),
			url: source,
			mount_path: dir,
			access: "read_write",
			checkout,
			sparse_paths: ["packages/api"],
			...(checkout === null ? { coding_task: { mode: "patch" as const, branch } } : {}),
		})
		await run(shell ?? "sh", args)
		expect((await readdir(dir)).toSorted()).toEqual([".git", "README.md", "packages"])
		expect(await readdir(join(dir, "packages"))).toEqual(["api"])
		expect(await readFile(join(dir, "packages/api/src/file.txt"), "utf8")).toBe("packages/api/src")
		await writeFile(join(dir, "packages/api/new.txt"), "new")
		await git(dir, "add", "-A")
		expect(await git(dir, "status", "--porcelain")).toBe("A  packages/api/new.txt")
		if (checkout === null) {
			expect(await git(dir, "branch", "--show-current")).toBe(branch)
		}
	}
})

it("says what a clone lacked, the same in every turn and in a copy", async () => {
	const root = await mkdtemp(join(tmpdir(), "lacks-"))
	roots.push(root)
	const source = join(root, "source")
	await git(root, "init", "-q", source)
	await mkdir(join(source, "packages/api"), { recursive: true })
	await writeFile(join(source, "packages/api/file.txt"), "api")
	await writeFile(join(source, ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n")
	await writeFile(
		join(source, ".gitmodules"),
		'[submodule "lib"]\n\tpath = lib\n\turl = https://github.com/acme/lib\n',
	)
	await git(source, "add", ".")
	await git(source, "commit", "-m", "base")
	const repository = {
		id: SessionResourceId.make("sesrsc_api"),
		url: `file://${source}`,
		mount_path: join(root, "work"),
		access: "read_write" as const,
		checkout: null,
		sparse_paths: ["packages/api", "packages/wbe"],
	}
	const bin = join(root, "bin")
	await mkdir(bin)
	await run("sh", [
		"-c",
		'for name in sh git dirname mktemp rm chmod grep id mv cat head; do ln -s "$(command -v "$name")" "$1/$name" || exit 1; done',
		"sh",
		bin,
	])
	const machine = {
		command: async ([file = "", ...args]: ReadonlyArray<string>) => {
			const { stdout } = await run(file, args, {
				env: { PATH: bin },
			})
			return { content: [{ type: "text" as const, text: stdout || "(no output)" }], isError: false }
		},
	}
	const lacks = async () =>
		cloneNotes(repository, await cloneRepository(machine, repository, undefined))
	const said = [
		"cloned without its submodules: git submodule update --init brings them, a private one only when its repository is mounted here too",
		"its Git LFS files were cloned as pointers, without git-lfs: do not commit a new or changed one",
		"it had no folder packages/wbe when it was cloned",
	]
	expect(await lacks()).toEqual(said)
	expect(await lacks()).toEqual(said)
	await mkdir(join(root, "work/packages/wbe"))
	await writeFile(join(root, "work/.gitattributes"), "")
	expect(await lacks()).toEqual(said)
	expect(cloneNotes(repository, await keepClone(machine, repository, undefined))).toEqual(said)
	expect(await git(repository.mount_path, "status", "--porcelain")).toBe("M .gitattributes")
	const whole = { ...repository, mount_path: join(root, "whole") }
	await symlink(process.execPath, join(bin, "git-lfs"))
	expect(cloneNotes(whole, await cloneRepository(machine, whole, undefined))).toEqual([
		said[0],
		said[2],
	])
	await rm(join(source, ".gitattributes"))
	await rm(join(source, ".gitmodules"))
	await git(source, "commit", "-am", "plain")
	expect(
		cloneNotes(
			{},
			await cloneRepository(
				machine,
				{ ...whole, mount_path: join(root, "plain"), sparse_paths: ["packages/api"] },
				undefined,
			),
		),
	).toEqual([])
})

it("still clones a repository that has no commit yet", async () => {
	const root = await mkdtemp(join(tmpdir(), "empty-"))
	roots.push(root)
	await run("git", ["init", "-q", join(root, "source")])
	const dir = join(root, "work")
	await run("sh", ["-c", CLONE, "sh", join(root, "source"), dir, "default", "", "1"])
	expect(await readdir(dir)).toEqual([".git"])
})
