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

const relative = (root: string, found: ReadonlyArray<GrepMatch>) =>
	found.map(({ path, line, text }) => [path.slice(root.length + 1), line, text])

describe("grep over the machine's files", () => {
	it("searches a folder of many files in one machine command and reads none of them on its own", async () => {
		const files: Record<string, string> = {}
		for (let index = 0; index < 300; index += 1) {
			files[`src/file${String(index).padStart(3, "0")}.ts`] =
				`export const value${index} = ${index}\n`
		}
		files["src/file120.ts"] = "const a = 1\nconst needle = 2\n"
		files["src/file250.ts"] = "needle\nnone\nneedle again"
		const { root, grep, fileReads, commands } = machineFolder(files)

		const found = await grep.grep("needle", root, { limit: 10 })

		expect(relative(root, found)).toEqual([
			["src/file120.ts", 2, "const needle = 2"],
			["src/file250.ts", 1, "needle"],
			["src/file250.ts", 3, "needle again"],
		])
		expect(commands).toHaveLength(1)
		expect(fileReads).toEqual([])
	})

	it("answers a page of matches that spans 200 files with one machine command", async () => {
		const files: Record<string, string> = {}
		for (let index = 0; index < 6000; index += 1) {
			files[`g/${String(index).padStart(4, "0")}.txt`] = `line ${index} needle\n`
		}
		const { root, grep, fileReads, commands } = machineFolder(files)

		const first = await grep.grep("needle", root, { limit: 200 })
		const second = await grep.grep("needle", root, { offset: 200, limit: 200 })

		expect(first).toHaveLength(200)
		expect(relative(root, first).at(-1)).toEqual(["g/0199.txt", 1, "line 199 needle"])
		expect(relative(root, second)[0]).toEqual(["g/0200.txt", 1, "line 200 needle"])
		expect(commands).toHaveLength(2)
		expect(fileReads).toEqual([])
	}, 60_000)

	it("pages past the matches an offset skips", async () => {
		const { root, grep } = machineFolder({
			"a.txt": "hit\nhit\n",
			"b.txt": "hit\n",
			"c.txt": "miss\nhit\nhit\n",
		})

		const page = await grep.grep("hit", root, { offset: 3, limit: 1 })

		expect(relative(root, page)).toEqual([["c.txt", 2, "hit"]])
	})

	it("gives the lines around each match as the workspace's grep does", async () => {
		const { root, grep } = machineFolder({ "a.txt": "one\nhit\nthree\nhit\nfive\n" })

		const [first, second] = await grep.grep("hit", root, { context: 1 })

		expect(first?.context).toEqual([
			{ line: 1, text: "one", isMatch: false },
			{ line: 2, text: "hit", isMatch: true },
			{ line: 3, text: "three", isMatch: false },
		])
		expect(second?.context).toEqual([
			{ line: 3, text: "three", isMatch: false },
			{ line: 4, text: "hit", isMatch: true },
			{ line: 5, text: "five", isMatch: false },
		])
	})

	it("matches a query as written, or as a regular expression, as the workspace's grep does", async () => {
		const { root, grep } = machineFolder({
			"a.txt": "A.B(\n",
			"b.txt": "axb(\n",
			"c.txt": "nodule\n",
			"d.txt": "a nodule\n",
		})

		const literal = await grep.grep("a.b(", root, { ignoreCase: true })
		const pattern = await grep.grep("^n.+e$", root, { regex: true })

		expect(relative(root, literal)).toEqual([["a.txt", 1, "A.B("]])
		expect(relative(root, pattern)).toEqual([["c.txt", 1, "nodule"]])
	})

	it("leaves a path outside the machine's folders to the workspace's grep", async () => {
		const { grep, commands } = machineFolder({ "a.txt": "hit\n" })

		await grep.grep("hit", "/mnt/skills")

		expect(commands).toEqual([])
	})
})
