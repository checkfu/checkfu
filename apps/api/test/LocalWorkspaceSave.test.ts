import { describe, expect, it } from "vitest"
import * as Effect from "effect/Effect"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import {
	afterLocalWrite,
	checkpointLocalWorkspace,
	localAhead,
	localIsWorkspace,
	saveLocalWorkspace,
} from "../src/Workspace/LocalWorkspaceSave.ts"
import { checkpointSave, finishPendingSave } from "../src/Workspace/WorkspaceSave.ts"
import type { LocalSave } from "../src/Workspace/LocalWorkspaceSave.ts"
import type { WorkspaceSave } from "../src/Workspace/WorkspaceSave.ts"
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
	for (const known of [false, true]) {
		it.each(["unchanged", "edited", "foreign", "unrelated"])(
			`retries a lost reply with ${known ? "a known" : "no"} parent and %s files`,
			async (scenario) => {
				const memory = makeRepoClientMemory()
				try {
					const { stub, port } = repoOf(memory)
					await Effect.runPromise(stub.init("ten_local", "lin_local"))
					const input = {
						sessionId: "ses_local",
						roots: ["/workspace", "/mnt/session/outputs"],
						repo: port,
						refName: REF,
						maxBytes: 1 << 20,
						files: filesOf({
							"/workspace": { kind: "dir", mode: 0o755 },
							"/workspace/a": { kind: "file", text: "new", mode: 0o755 },
							"/workspace/link": { kind: "link", target: "a" },
							"/workspace/empty": { kind: "dir", mode: 0o700 },
							"/mnt/session/outputs": { kind: "dir", mode: 0o755 },
							"/mnt/session/outputs/b": { kind: "file", text: "output", mode: 0o644 },
						}),
					}
					const base = known
						? await saveLocalWorkspace({ ...input, parentCommitId: null, turn: 1 })
						: undefined
					const parentCommitId = base?.committed ? base.commit.commitId : null
					const save = { ...input, parentCommitId, turn: 2 }
					const outer = new AbortController().signal
					let state: WorkspaceSave | undefined
					const store = {
						get: () => state,
						put: (value: WorkspaceSave) => {
							state = value
						},
					}
					let local: LocalSave = { _tag: "Unsaved", base: parentCommitId }
					let acknowledged = parentCommitId
					const markers = {
						get: () => structuredClone(local),
						put: (next: LocalSave) => {
							local = structuredClone(next)
						},
						advance: (commit: string) => {
							acknowledged = commit
						},
						head: async () => (await Effect.runPromise(stub.listCommitHistory(REF, 1)))[0],
					}
					const ended = await checkpointSave(
						store,
						2,
						(signal) =>
							checkpointLocalWorkspace(
								{
									...save,
									repo: {
										...port,
										commitChanges: async (request, body) => {
											const sent =
												scenario === "unrelated"
													? await saveLocalWorkspace({ ...save, sessionId: "ses_other" })
													: await port.commitChanges(request, body)
											expect(sent.committed).toBe(true)
											if (!signal.aborted) {
												await new Promise<void>((resolve) => {
													signal.addEventListener("abort", () => resolve(), { once: true })
												})
											}
											throw new Error("reply lost")
										},
									},
								},
								markers,
							),
						outer,
						20,
					)
					expect(ended._tag).toBe("TimedOut")
					expect(store.get()).toEqual({ _tag: "Pending", turn: 2, attempts: 0 })
					expect(acknowledged).toBe(parentCommitId)
					expect(local).toMatchObject({ _tag: "Unsaved", base: parentCommitId })
					const lost = await markers.head()
					if (!lost) {
						throw new Error("Missing committed snapshot")
					}
					expect(lost.parentId).toBe(parentCommitId)
					const read = async (path: string) =>
						new TextDecoder().decode(
							(await Effect.runPromise(stub.readFileAtRef(REF, path)))?.bytes,
						)
					expect(await read("workspace/a")).toBe("new")
					expect(await read("workspace/link")).toBe("a")
					expect(await read("mnt/session/outputs/b")).toBe("output")
					expect(
						(await Effect.runPromise(stub.entriesOfRef(REF))).map(({ path, mode }) => [path, mode]),
					).toContainEqual(["workspace/empty", 0o4_0700])
					if (scenario === "unrelated") {
						await finishPendingSave(store, () => checkpointLocalWorkspace(save, markers), outer)
						expect(store.get()).toEqual({ _tag: "Pending", turn: 2, attempts: 1 })
						expect(acknowledged).toBe(parentCommitId)
						expect((await markers.head())?.commitId).toBe(lost.commitId)
						return
					}
					if (scenario === "foreign") {
						const other = await Effect.runPromise(
							stub.commitRef({
								refName: REF,
								treeId: lost.treeId,
								author: lost.author,
								message: lost.message,
								expectedParentId: lost.commitId,
							}),
						)
						if (!other.committed) {
							throw new Error(other.refused)
						}
						for (let attempt = 0; attempt < 3; attempt++) {
							await finishPendingSave(store, () => checkpointLocalWorkspace(save, markers), outer)
						}
						expect(store.get()).toMatchObject({
							_tag: "Failed",
							message: expect.stringContaining("parent_conflict"),
						})
						expect((await markers.head())?.commitId).toBe(other.commit.commitId)
						expect(acknowledged).toBe(parentCommitId)
						return
					}
					if (scenario === "edited") {
						save.files = filesOf({
							"/workspace": { kind: "dir", mode: 0o755 },
							"/workspace/a": { kind: "file", text: "newer", mode: 0o755 },
							"/mnt/session/outputs": { kind: "dir", mode: 0o755 },
						})
						local = afterLocalWrite(local)
					}
					await finishPendingSave(store, () => checkpointLocalWorkspace(save, markers), outer)
					expect(store.get()).toEqual({ _tag: "Saved" })
					expect(acknowledged).toBe(lost.commitId)
					expect(await Effect.runPromise(stub.listCommitHistory(REF))).toHaveLength(known ? 2 : 1)
					expect(await read("workspace/a")).toBe("new")
					if (scenario === "edited") {
						expect(local).toEqual({ _tag: "Unsaved", base: lost.commitId })
						await checkpointLocalWorkspace(
							{ ...save, parentCommitId: lost.commitId, turn: 3 },
							markers,
						)
						expect(await read("workspace/a")).toBe("newer")
						expect((await markers.head())?.parentId).toBe(lost.commitId)
					}
					expect(local).toEqual({ _tag: "Saved", commit: acknowledged })
				} finally {
					memory.close()
				}
			},
		)
	}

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
				sessionId: "ses_local",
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
				sessionId: "ses_local",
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
				sessionId: "ses_local",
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
		expect(afterLocalWrite(again)).toMatchObject(again)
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
