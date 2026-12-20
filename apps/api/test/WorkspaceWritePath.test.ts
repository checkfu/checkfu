import { describe, expect, it } from "vitest"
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
