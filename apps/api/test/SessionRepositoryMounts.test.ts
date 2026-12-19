import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it } from "vitest"
import { CLONE } from "../src/Workspace/Repositories.ts"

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
