import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import type { Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { lstatInSandbox } from "../src/Workspace/SandboxMount.ts"
import { machineWriteRefusal, writePathRefusal } from "../src/Workspace/SessionWorkspace.do.ts"

type Entry = "file" | "directory" | "link"

const filesOf = (entries: Readonly<Record<string, Entry>>) => ({
	lstat: (path: string) => {
		const entry = entries[path]
		return entry === undefined
			? Promise.reject(Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }))
			: Promise.resolve({
					mode: 0o644,
					size: 0,
					mtime: 0,
					isFile: entry === "file",
					isDirectory: entry === "directory",
					isSymbolicLink: entry === "link",
				})
	},
})

describe("a file written into the workspace by path", () => {
	const fs = filesOf({
		"/workspace": "directory",
		"/workspace/outlink": "link",
		"/workspace/dirlink": "link",
		"/workspace/notes.txt": "file",
		"/workspace/src": "directory",
	})

	it("is refused through a symbolic link to a file or a folder, naming the link", async () => {
		expect(await writePathRefusal(fs, "/workspace/outlink")).toBe(
			"/workspace/outlink is a symbolic link, so nothing can be written through it.",
		)
		expect(await writePathRefusal(fs, "/workspace/dirlink/new.txt")).toBe(
			"/workspace/dirlink is a symbolic link, so nothing can be written through it.",
		)
	})

	it("is written over a file, into a folder, or at a new path", async () => {
		expect(await writePathRefusal(fs, "/workspace/notes.txt")).toBeUndefined()
		expect(await writePathRefusal(fs, "/workspace/src/new.ts")).toBeUndefined()
		expect(await writePathRefusal(fs, "/workspace/new/deeper.ts")).toBeUndefined()
	})

	it("reads a permission refusal from the machine as a refusal, and leaves other errors to be retried", () => {
		const refused = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
		expect(machineWriteRefusal(refused, "/workspace/ro")).toBe(
			"/workspace/ro cannot be written: the machine refused it (EACCES).",
		)
		expect(
			machineWriteRefusal(Object.assign(new Error("gone"), { code: "ECONNRESET" }), "/workspace/x"),
		).toBeUndefined()
		expect(machineWriteRefusal(new Error("no code"), "/workspace/x")).toBeUndefined()
	})
})

describe("a file written by path into a running machine", () => {
	it("is refused through a symbolic link the machine holds, which the mount's stat follows", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "checkfu-write-path-")))
		try {
			mkdirSync(join(root, "workspace/real"), { recursive: true })
			writeFileSync(join(root, "workspace/notes.txt"), "hi")
			symlinkSync(join(root, "workspace/real"), join(root, "workspace/inlink"))
			symlinkSync("/etc", join(root, "workspace/etclink"))
			const machine: Sandbox = {
				incarnation: "local-shell",
				exec: (argv) =>
					Effect.sync(() => {
						const [program = "", ...args] = typeof argv === "string" ? ["sh", "-c", argv] : argv
						const ran = spawnSync(program, args, { encoding: "utf8" })
						return { exitCode: ran.status ?? 1, stdout: ran.stdout, stderr: ran.stderr }
					}),
				readFile: () => Effect.die("not read"),
				readTextFile: () => Effect.die("not read"),
				writeFile: () => Effect.die("not written"),
			}
			const files = {
				lstat: (path: string) => lstatInSandbox((call) => Effect.runPromise(call(machine)), path),
			}
			const refusal = async (path: string) =>
				(await writePathRefusal(files, `${root}${path}`))?.replace(root, "")

			expect(await refusal("/workspace/inlink/y.txt")).toBe(
				"/workspace/inlink is a symbolic link, so nothing can be written through it.",
			)
			expect(await refusal("/workspace/etclink/x.txt")).toBe(
				"/workspace/etclink is a symbolic link, so nothing can be written through it.",
			)
			expect(await refusal("/workspace/real")).toBe(
				"/workspace/real is a directory, so a file cannot be written over it.",
			)
			expect(await refusal("/workspace/notes.txt/x")).toBe(
				"/workspace/notes.txt is a file, so nothing can be written under it.",
			)
			expect(await refusal("/workspace/notes.txt")).toBeUndefined()
			expect(await refusal("/workspace/new/deeper.ts")).toBeUndefined()
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})
})
