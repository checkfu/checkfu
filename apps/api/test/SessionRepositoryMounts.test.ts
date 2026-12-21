import { execFile } from "node:child_process"
import { writeFile, readFile, readdir, mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { CLONE, codingArtifacts } from "../src/Workspace/Repositories.ts"

const run = promisify(execFile)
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
	const git = (dir: string, ...args: Array<string>) =>
		run("git", ["-C", dir, "-c", "user.email=test@example.com", "-c", "user.name=Test", ...args])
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
	expect((await git(dir, "branch", "--show-current")).stdout.trim()).toBe(branch)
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
