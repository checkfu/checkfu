import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import {
	existsSync,
	readFileSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as Effect from "effect/Effect"
import { describe, expect, it } from "vitest"
import type { Sandbox } from "../src/Sandbox/Sandboxes.ts"
import { lstatInSandbox } from "../src/Workspace/SandboxMount.ts"
import {
	applyEdit,
	editRefusal,
	machineWriteRefusal,
	writePathRefusal,
} from "../src/Workspace/WorkspaceEdit.ts"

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

describe("an edit of the workspace's files as they are now", () => {
	it("is made only of the file the caller last read, and never over another", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "checkfu-edit-")))
		const at = (path: string) => join(root, path)
		const files = {
			lstat: async (path: string) => {
				const stat = await lstat(path)
				return { isDirectory: stat.isDirectory(), isSymbolicLink: stat.isSymbolicLink() }
			},
			fs: {
				readFile: async (path: string) => new Response(new Uint8Array(await readFile(path))).body,
				mkdir: async (path: string) => void (await mkdir(path, { recursive: true })),
				writeFile,
				rm,
				rename,
			} as never,
		}
		const edit = async (change: Parameters<typeof applyEdit>[1]) => {
			const refused = await editRefusal(files, change)
			if (refused === undefined) {
				await applyEdit(files.fs, change)
			}
			return refused?.replaceAll(root, "")
		}
		const sha256 = (text: string) => createHash("sha256").update(text).digest("hex")
		const write = (path: string, text: string, expectedSha256?: string | null) =>
			edit({
				type: "write",
				path: at(path),
				content: new TextEncoder().encode(text),
				...(expectedSha256 === undefined ? {} : { expectedSha256 }),
			})
		try {
			expect(await write("a.txt", "one", null)).toBeUndefined()
			expect(await write("a.txt", "two", null)).toBe(
				`/a.txt has changed: its sha256 is ${sha256("one")}.`,
			)
			expect(await write("a.txt", "two", sha256("one"))).toBeUndefined()
			expect(await write("missing.txt", "x", sha256("one"))).toBe(
				"/missing.txt does not exist, so it is not the file you last read.",
			)
			expect(await write("b.txt", "bee")).toBeUndefined()
			expect(await edit({ type: "move", path: at("a.txt"), to: at("b.txt") })).toBe(
				"/b.txt already exists. Delete it first to move a file there.",
			)
			expect(await edit({ type: "move", path: at("a.txt"), to: at("deep/er/a.txt") })).toBe(
				undefined,
			)
			expect(readFileSync(at("deep/er/a.txt"), "utf8")).toBe("two")
			expect(await edit({ type: "delete", path: at("deep") })).toContain("is a directory")
			expect(
				await edit({ type: "delete", path: at("b.txt"), expectedSha256: sha256("old") }),
			).toContain("has changed")
			expect(await edit({ type: "delete", path: at("b.txt") })).toBeUndefined()
			expect(existsSync(at("b.txt"))).toBe(false)
			expect(await edit({ type: "delete", path: at("b.txt") })).toBe("/b.txt does not exist.")
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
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
