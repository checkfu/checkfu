import { expect, it, vi } from "vitest"
import { copyMountedFile } from "../src/Workspace/WorkspaceInput.ts"

it("cancels a held mounted read without creating a destination", async () => {
	const started = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const cancelled = vi.fn()
	const body = new ReadableStream<Uint8Array>({
		pull: () => {
			started.resolve()
			return release.promise
		},
		cancel: cancelled,
	})
	const fs = {
		lstat: async () => ({
			name: "input.txt",
			inode: 1,
			mode: 0o444,
			mtime: 0,
			size: 3,
			isFile: true,
			isDirectory: false,
			isSymbolicLink: false,
		}),
		readFile: vi.fn(async () => body),
		mkdir: vi.fn(async () => {}),
		writeFile: vi.fn(async () => {}),
	}
	const controller = new AbortController()
	const copy = copyMountedFile(
		fs,
		{ source: "/mnt/session/uploads/input.txt", path: "/workspace/copied.txt" },
		controller.signal,
	)
	try {
		await started.promise
		const interrupted = new Error("Turn interrupted")
		controller.abort(interrupted)
		await expect(copy).rejects.toBe(interrupted)
		expect(cancelled).toHaveBeenCalledWith(interrupted)
		expect(fs.readFile).toHaveBeenCalledWith("/mnt/session/uploads/input.txt", { byteLength: 4 })
		expect(fs.mkdir).not.toHaveBeenCalled()
		expect(fs.writeFile).not.toHaveBeenCalled()
	} finally {
		release.resolve()
	}
})
