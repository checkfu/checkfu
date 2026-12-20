import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Workspace } from "@cloudflare/computer"
import * as Effect from "effect/Effect"
import { afterEach, describe, expect, it } from "vitest"
import type { Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { withMachineGrep } from "../src/Workspace/SandboxGrep.ts"

type Files = Workspace["fs"]
type GrepMatch = Awaited<ReturnType<Workspace["fs"]["grep"]>>[number]

const roots: Array<string> = []
afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true })
	}
})

const machineFolder = (files: Record<string, string>) => {
	const root = mkdtempSync(join(tmpdir(), "checkfu-grep-"))
	roots.push(root)
	for (const [name, text] of Object.entries(files)) {
		mkdirSync(join(root, name, ".."), { recursive: true })
		writeFileSync(join(root, name), text)
	}
	const names = Object.keys(files).sort()
	const fileReads: Array<string> = []
	const commands: Array<ReadonlyArray<string>> = []
	const grepFile = (pattern: string, path: string, limit: number): Array<GrepMatch> => {
		fileReads.push(path)
		return readFileSync(path, "utf8")
			.split("\n")
			.flatMap((text, index) => (text.includes(pattern) ? [{ path, line: index + 1, text }] : []))
			.slice(0, limit)
	}
	const unused = () => Promise.reject(new Error("Not used by grep"))
	const fs = {
		readFile: unused,
		writeFile: unused,
		mkdir: unused,
		rm: unused,
		readdir: unused,
		stat: (path: string) => Promise.resolve({ isDirectory: path === root, isFile: path !== root }),
		find: () =>
			Promise.resolve(names.map((name) => ({ path: join(root, name), type: "file" as const }))),
		grep: (pattern: string, path: string, options?: { readonly limit?: number }) =>
			Promise.resolve(
				!path.startsWith(root)
					? []
					: path === root
						? names.flatMap((name) => grepFile(pattern, join(root, name), Number.MAX_SAFE_INTEGER))
						: grepFile(pattern, path, options?.limit ?? Number.MAX_SAFE_INTEGER),
			),
	} as unknown as Files
	const sandbox = {
		exec: (args: ReadonlyArray<string>, options?: { readonly stdin?: Uint8Array }) =>
			Effect.sync(() => {
				commands.push(args)
				const [file = "", ...rest] = args
				const ran = spawnSync(file, rest, { input: options?.stdin, encoding: "utf8" })
				return { exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr }
			}),
	} as unknown as Sandbox
	const grep = withMachineGrep(fs, [root], (call) => Effect.runPromise(call(sandbox)))
	return { root, grep, fileReads, commands }
}

describe("grep over the machine's files", () => {
	it("searches a folder of many files in one machine command and reads only the files that match", async () => {
		const files: Record<string, string> = {}
		for (let index = 0; index < 300; index += 1) {
			files[`src/file${String(index).padStart(3, "0")}.ts`] =
				`export const value${index} = ${index}\n`
		}
		files["src/file120.ts"] = "const a = 1\nconst needle = 2\n"
		files["src/file250.ts"] = "needle\nnone\nneedle again\n"
		const { root, grep, fileReads, commands } = machineFolder(files)

		const found = await grep.grep("needle", root, { limit: 10 })

		expect(found.map(({ path, line }) => [path.slice(root.length + 1), line])).toEqual([
			["src/file120.ts", 2],
			["src/file250.ts", 1],
			["src/file250.ts", 3],
		])
		expect(commands).toHaveLength(1)
		expect(fileReads).toEqual([join(root, "src/file120.ts"), join(root, "src/file250.ts")])
	})

	it("pages past the matches an offset skips without reading their files", async () => {
		const { root, grep, fileReads } = machineFolder({
			"a.txt": "hit\nhit\n",
			"b.txt": "hit\n",
			"c.txt": "miss\nhit\nhit\n",
		})

		const page = await grep.grep("hit", root, { offset: 3, limit: 1 })

		expect(page.map(({ path, line }) => [path.slice(root.length + 1), line])).toEqual([
			["c.txt", 2],
		])
		expect(fileReads).toEqual([join(root, "c.txt")])
	})

	it("matches a query as written, or as a regular expression, as the workspace's grep does", async () => {
		const { root, grep, fileReads } = machineFolder({
			"a.txt": "A.B(\n",
			"b.txt": "axb(\n",
			"c.txt": "nodule\n",
			"d.txt": "a nodule\n",
		})

		await grep.grep("a.b(", root, { ignoreCase: true })
		await grep.grep("^n.+e$", root, { regex: true })

		expect(fileReads).toEqual([join(root, "a.txt"), join(root, "c.txt")])
	})

	it("leaves a path outside the machine's folders to the workspace's grep", async () => {
		const { grep, commands } = machineFolder({ "a.txt": "hit\n" })

		await grep.grep("hit", "/mnt/skills")

		expect(commands).toEqual([])
	})
})
