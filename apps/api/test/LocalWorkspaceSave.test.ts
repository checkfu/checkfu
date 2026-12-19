import { describe, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import {
	afterLocalWrite,
	localAhead,
	localIsWorkspace,
	saveLocalWorkspace,
} from "../src/Workspace/LocalWorkspaceSave.ts"
import type { StoredFiles } from "../src/Workspace/WorkspaceMachine.ts"

const REF = "refs/heads/main"

type Node =
	| { readonly kind: "file"; readonly text: string; readonly mode: number }
	| { readonly kind: "link"; readonly target: string }
	| { readonly kind: "dir"; readonly mode: number }

const filesOf = (nodes: Record<string, Node>): StoredFiles => {
	const at = (path: string) => {
		const node = nodes[path]
		if (node === undefined) {
			throw Object.assign(new Error(`ENOENT ${path}`), { code: "ENOENT" })
		}
		return node
	}
	const children = (path: string) =>
		Object.keys(nodes)
			.filter((name) => name.startsWith(`${path}/`) && !name.slice(path.length + 1).includes("/"))
			.map((name) => name.slice(path.length + 1))
	return {
		readdir: async (path) =>
			children(path).map((name) => {
				const node = at(`${path}/${name}`)
				return { name, isDirectory: node.kind === "dir", isSymbolicLink: node.kind === "link" }
			}),
		lstat: async (path) => {
			const node = at(path)
			return {
				mode: node.kind === "link" ? 0o777 : node.mode,
				size: node.kind === "file" ? node.text.length : 0,
				mtime: 0,
				isDirectory: node.kind === "dir",
				isSymbolicLink: node.kind === "link",
			}
		},
		readlink: async (path) => {
			const node = at(path)
			return node.kind === "link" ? node.target : ""
		},
		readFile: async (path) => {
			const node = at(path)
			return new Blob([node.kind === "file" ? node.text : ""]).stream()
		},
	}
}

const repoOf = (memory: ReturnType<typeof makeRepoClientMemory>) => {
	const stub = memory.service.forLineage("lin_local")
	return {
		stub,
		port: {
			unsentBlobs: (refName: string, shas: ReadonlyArray<string>) =>
				Effect.runPromise(stub.unsentBlobs(refName, shas)),
			uploadBlob: (refName: string, sha256: string, size: number, body: Uint8Array) =>
				Effect.runPromise(Effect.asVoid(stub.uploadBlob(refName, sha256, size, body))),
			commitChanges: (
				input: Parameters<typeof stub.commitChanges>[0],
				changes: ReadableStream<Uint8Array>,
			) => Effect.runPromise(stub.commitChanges(input, changes)),
		},
	}
}

describe("saving the files written before a machine starts", () => {
	it("commits the working directory and outputs as the whole tree, with the agent's modes", async () => {
		const memory = makeRepoClientMemory()
		try {
			const { stub, port } = repoOf(memory)
			await Effect.runPromise(stub.init("ten_local", "lin_local"))
			const files = filesOf({
				"/workspace": { kind: "dir", mode: 0o755 },
				"/workspace/a.txt": { kind: "file", text: "hello\nworld\n", mode: 0o644 },
				"/workspace/bin": { kind: "dir", mode: 0o755 },
				"/workspace/bin/run": { kind: "file", text: "#!/bin/sh\n", mode: 0o755 },
				"/workspace/empty": { kind: "dir", mode: 0o700 },
				"/workspace/link": { kind: "link", target: "a.txt" },
			})
			const first = await saveLocalWorkspace({
				files,
				roots: ["/workspace", "/mnt/session/outputs"],
				repo: port,
				refName: REF,
				parentCommitId: null,
				turn: 1,
				maxBytes: 1 << 20,
			})
			expect(first.committed).toBe(true)
			const entries = await Effect.runPromise(stub.entriesOfRef(REF))
			expect(entries.map(({ path, mode, size }) => ({ path, mode, size }))).toEqual([
				{ path: "mnt/session/outputs", mode: 0o4_0755, size: 0 },
				{ path: "workspace", mode: 0o4_0755, size: 0 },
				{ path: "workspace/a.txt", mode: 0o10_0644, size: 12 },
				{ path: "workspace/bin/run", mode: 0o10_0755, size: 10 },
				{ path: "workspace/empty", mode: 0o4_0700, size: 0 },
				{ path: "workspace/link", mode: 0o12_0000, size: 5 },
			])
			const read = await Effect.runPromise(stub.readFileAtRef(REF, "workspace/a.txt"))
			expect(new TextDecoder().decode(read?.bytes)).toBe("hello\nworld\n")

			const parent = first.committed ? first.commit.commitId : null
			const second = await saveLocalWorkspace({
				files: filesOf({
					"/workspace": { kind: "dir", mode: 0o755 },
					"/workspace/a.txt": { kind: "file", text: "hello\nthere\n", mode: 0o644 },
				}),
				roots: ["/workspace"],
				repo: port,
				refName: REF,
				parentCommitId: parent,
				turn: 2,
				maxBytes: 1 << 20,
			})
			expect(second.committed && second.commit.parentId).toBe(parent)
			expect((await Effect.runPromise(stub.entriesOfRef(REF))).map(({ path }) => path)).toEqual([
				"workspace",
				"workspace/a.txt",
			])

			const stale = await saveLocalWorkspace({
				files,
				roots: ["/workspace"],
				repo: port,
				refName: REF,
				parentCommitId: parent,
				turn: 3,
				maxBytes: 1 << 20,
			})
			expect(stale).toMatchObject({ committed: false, refused: "parent_conflict" })
		} finally {
			memory.close()
		}
	})

	it("is ahead of the ref only while the ref holds nothing but earlier local saves", () => {
		const first = afterLocalWrite(undefined)
		expect(first).toEqual({ _tag: "Unsaved", base: null })
		expect(localAhead(undefined, undefined)).toBe(false)
		expect(localAhead(first, undefined)).toBe(true)
		expect(localAhead(first, "commit_forked")).toBe(false)
		const saved = { _tag: "Saved", commit: "commit_1" } as const
		expect(localAhead(saved, "commit_1")).toBe(false)
		const again = afterLocalWrite(saved)
		expect(again).toEqual({ _tag: "Unsaved", base: "commit_1" })
		expect(afterLocalWrite(again)).toBe(again)
		expect(localAhead(again, "commit_1")).toBe(true)
		expect(localAhead(again, "commit_from_machine")).toBe(false)
	})

	it("is the whole workspace until a fork, a restore or a machine gives the ref another commit", () => {
		expect(localIsWorkspace(undefined, undefined)).toBe(true)
		expect(localIsWorkspace(afterLocalWrite(undefined), undefined)).toBe(true)
		expect(localIsWorkspace(undefined, "commit_forked")).toBe(false)
		expect(localIsWorkspace(afterLocalWrite(undefined), "commit_forked")).toBe(false)
		const saved = { _tag: "Saved", commit: "commit_1" } as const
		expect(localIsWorkspace(saved, "commit_1")).toBe(true)
		expect(localIsWorkspace(afterLocalWrite(saved), "commit_1")).toBe(true)
		expect(localIsWorkspace(saved, "commit_restored")).toBe(false)
		expect(localIsWorkspace(afterLocalWrite(saved), "commit_from_machine")).toBe(false)
	})
})
