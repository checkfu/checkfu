import { execFile, spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { once } from "node:events"
import { createServer, request as httpRequest } from "node:http"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { makeMemoryR2 } from "../src/Repo/RepoClientMemory.ts"
import { MAX_CACHED_BLOB_BYTES, makeRepoStore } from "../src/Repo/RepoStore.ts"
import { makeSessionStore } from "../src/Session/SessionStore.ts"
import {
	commitWorkspaceBeforeStep,
	makeToolCallPrewarmer,
	makeWorkspaceAgentClient,
} from "../src/Workspace/WorkspaceAgentBridge.ts"
import type { WorkspaceAgentTransport } from "../src/Workspace/WorkspaceAgentBridge.ts"
import { resolveWorkspaceStorageScope } from "../src/Workspace/SessionWorkspace.do.ts"
import {
	MAX_BLOBS_CHECK_BODY_BYTES,
	MAX_BLOBS_CHECK_COUNT,
	MAX_COMMIT_BODY_BYTES,
	MAX_DEP_CACHE_UPLOAD_BYTES,
	MAX_REPO_BLOB_UPLOAD_BYTES,
	makeRepoStoragePortFromStore,
	makeWorkspaceStorageProxy,
	sessionDepCacheKey,
} from "../src/Workspace/WorkspaceStorageProxy.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"
import { memoryArchives } from "./helpers/MemoryArchives.ts"

const makeUnixSocketTransport = (socketPath: string): WorkspaceAgentTransport => ({
	request: ({ method, path, body }) =>
		new Promise((resolve, reject) => {
			const req = httpRequest(
				{
					socketPath,
					path,
					method,
					headers:
						body === undefined
							? {}
							: {
									"content-type": "application/json",
									"content-length": String(Buffer.byteLength(body)),
								},
				},
				(res) => {
					const chunks: Array<Buffer> = []
					res.on("data", (chunk: Buffer) => chunks.push(chunk))
					res.on("end", () => {
						resolve({
							status: res.statusCode ?? 500,
							body: Buffer.concat(chunks).toString("utf8"),
						})
					})
				},
			)
			req.on("error", reject)
			if (body !== undefined) {
				req.write(body)
			}
			req.end()
		}),
})

describe("RepoLineageDO + real Go workspace-agent end-to-end integration", () => {
	it("hydrates, commits before step journaling, saves/restores per-session dep cache, and enforces seed trust boundary without credentials", async () => {
		const tempRoot = mkdtempSync(join(tmpdir(), "checkfu-ws-agent-e2e-"))
		const controlDir = join(tempRoot, "control")
		const socketPath = join(controlDir, "control.sock")
		const workspaceDir = join(tempRoot, "workspace")
		const binPath = join(tempRoot, "checkfu-workspace-agent")
		mkdirSync(controlDir, { mode: 0o700 })
		mkdirSync(workspaceDir, { mode: 0o755 })

		const repoSql = makeTestDoSql()
		const sessionSql = makeTestDoSql()
		const r2Blobs = new Map<string, Uint8Array>()
		const depCacheObjects = new Map<string, Uint8Array>()

		const r2 = makeMemoryR2(r2Blobs)
		const repo = makeRepoStore(repoSql.sql, r2)
		repo.ensureLineage("ten_e2e", "lin_e2e")
		const initial = await repo.applyFileChanges({
			refName: "refs/heads/main",
			author: "seed",
			message: "initial seed",
			writes: [
				{ path: "README.txt", bytes: new TextEncoder().encode("hello checkfu\n") },
				{ path: "src/app.ts", bytes: new TextEncoder().encode("export const v = 1\n") },
			],
		})

		const session = makeSessionStore(sessionSql.sql)
		session.initSession({
			sessionId: "sess_e2e",
			tenantId: "ten_e2e",
			agentId: "agent_1",
			agentVersion: 1,
			environmentId: "env_1",
			harness: "pi",
			model: "claude-sonnet-4-6",
			lineageId: "lin_e2e",
			refName: "refs/heads/main",
		})

		const seedKey = "dep-cache/ten_e2e/seeds/env_1/seed.tar.gz"
		const storageProxy = makeWorkspaceStorageProxy({
			resolveScope: () => ({
				tenantId: "ten_e2e",
				sessionId: "sess_e2e",
				lineageId: "lin_e2e",
				refName: "refs/heads/main",
				seedKey,
			}),
			resolveRepo: () => makeRepoStoragePortFromStore(repo, r2.get),
			depCache: {
				get: async (key) => depCacheObjects.get(key) ?? null,
				putSession: memoryArchives(depCacheObjects),
			},
		})
		const httpServer = createServer((req, res) => {
			void (async () => {
				const chunks: Array<Buffer> = []
				for await (const chunk of req) {
					chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
				}
				const bodyBytes = Buffer.concat(chunks)
				const headers = new Headers()
				for (const [key, value] of Object.entries(req.headers)) {
					if (typeof value === "string") {
						headers.set(key, value)
					}
				}
				const webReq = new Request(`http://checkfu-storage.internal${req.url ?? "/"}`, {
					method: req.method ?? "GET",
					headers,
					...(req.method === "GET" || req.method === "HEAD" ? {} : { body: bodyBytes }),
				})
				const webRes = await storageProxy(webReq)
				res.writeHead(webRes.status, Object.fromEntries(webRes.headers))
				res.end(Buffer.from(await webRes.arrayBuffer()))
			})()
		})

		const goPackageDir = fileURLToPath(
			new URL("../../../packages/pi/container/workspace-agent", import.meta.url),
		)
		const execFileAsync = promisify(execFile)
		let agentProc: ReturnType<typeof spawn> | undefined
		try {
			await execFileAsync("go", ["build", "-o", binPath, "./cmd/workspace-agent"], {
				cwd: goPackageDir,
				env: { ...process.env, CGO_ENABLED: "0", GOMAXPROCS: "2" },
				timeout: 90_000,
			})

			httpServer.listen(0, "127.0.0.1")
			await once(httpServer, "listening")
			const address = httpServer.address()
			if (address === null || typeof address === "string") {
				throw new Error("Expected TCP server address")
			}
			const baseUrl = `http://127.0.0.1:${address.port}`

			agentProc = spawn(
				binPath,
				[
					"--control-dir",
					controlDir,
					"--socket",
					socketPath,
					"--workspace",
					workspaceDir,
					"--storage-url",
					baseUrl,
				],
				{ stdio: "pipe" },
			)
			const agent = makeWorkspaceAgentClient(makeUnixSocketTransport(socketPath))

			let healthy = false
			for (let attempt = 0; attempt < 50; attempt += 1) {
				try {
					const health = await agent.health()
					if (health.ok) {
						healthy = true
						break
					}
				} catch {
					await new Promise<void>((resolve) => {
						setTimeout(resolve, 40)
					})
				}
			}
			expect(healthy).toBe(true)

			// 1. Hydrate from host-proxied RepoLineageDO (zero credentials in request)
			const hydrated = await agent.hydrate({
				ref: "refs/heads/main",
			})
			expect(hydrated.commit_id).toBe(initial.commit.commitId)
			expect(hydrated.total_files).toBe(2)
			expect(readFileSync(join(workspaceDir, "src/app.ts"), "utf8")).toBe("export const v = 1\n")

			// 2. Mutate workspace + install dependency inside node_modules (excluded from repo tree)
			writeFileSync(join(workspaceDir, "src/app.ts"), "export const v = 2\n")
			writeFileSync(join(workspaceDir, "src/new.ts"), "export const added = true\n")
			mkdirSync(join(workspaceDir, "node_modules/fake-pkg"), { recursive: true })
			writeFileSync(join(workspaceDir, "node_modules/fake-pkg/index.js"), "module.exports = 42\n")
			// A file larger than one buffered upload, and dependencies larger than one stored part.
			const largeFile = randomBytes(17 * 1024 * 1024)
			const largeDependency = randomBytes(33 * 1024 * 1024)
			mkdirSync(join(workspaceDir, "data"))
			writeFileSync(join(workspaceDir, "data/model.bin"), largeFile)
			writeFileSync(join(workspaceDir, "node_modules/fake-pkg/native.node"), largeDependency)

			// 3. Enforce Commit-Before-Step ordering
			const eventsOrder: Array<string> = []
			const committed = await commitWorkspaceBeforeStep({
				agent,
				ref: "refs/heads/main",
				parentCommitId: initial.commit.commitId,
				message: "turn 1 edits",
				recordStep: (commitId) => {
					expect(repo.getCommit(commitId)).not.toBeNull()
					eventsOrder.push(`step:${commitId}`)
					return session.recordStep({
						runId: "run_1",
						turn: 1,
						kind: "tool_result",
						commitId,
						payload: { ok: true },
					})
				},
			})
			expect(committed.commit.commit_id).not.toBe(initial.commit.commitId)
			expect(committed.step.commitId).toBe(committed.commit.commit_id)
			expect(eventsOrder).toEqual([`step:${committed.commit.commit_id}`])

			const repoEntries = repo.entriesOfRef("refs/heads/main")
			expect(repoEntries.map((entry) => entry.path).toSorted()).toEqual([
				"README.txt",
				"data/model.bin",
				"src/app.ts",
				"src/new.ts",
			])
			expect(repoEntries.find((entry) => entry.path === "data/model.bin")?.size).toBe(
				largeFile.byteLength,
			)

			// 4. Shared seed write via storage proxy is strictly refused (403); per-session save succeeds
			const seedPut = await fetch(`${baseUrl}/dep-cache/seed`, {
				method: "PUT",
				body: new Uint8Array([1, 2, 3]),
			})
			expect(seedPut.status).toBe(403)
			expect(depCacheObjects.has(seedKey)).toBe(false)

			const savedDep = await agent.saveDepCache()
			expect(savedDep.saved).toBe(true)
			expect(
				depCacheObjects.get(sessionDepCacheKey("ten_e2e", "sess_e2e"))?.byteLength,
			).toBeGreaterThan(largeDependency.byteLength)

			// 5. Wipe workspace completely (simulate cold container restart) and restore both repo + dep cache
			rmSync(workspaceDir, { recursive: true, force: true })
			mkdirSync(workspaceDir, { mode: 0o755 })

			const rehydrated = await agent.hydrate({
				ref: "refs/heads/main",
			})
			expect(rehydrated.commit_id).toBe(committed.commit.commit_id)
			expect(readFileSync(join(workspaceDir, "src/app.ts"), "utf8")).toBe("export const v = 2\n")
			expect(readFileSync(join(workspaceDir, "src/new.ts"), "utf8")).toBe(
				"export const added = true\n",
			)
			expect(readFileSync(join(workspaceDir, "data/model.bin")).equals(largeFile)).toBe(true)

			const restoredDep = await agent.restoreDepCache()
			expect(restoredDep.restored).toBe(true)
			expect(restoredDep.source).toBe("session")
			expect(readFileSync(join(workspaceDir, "node_modules/fake-pkg/index.js"), "utf8")).toBe(
				"module.exports = 42\n",
			)
			expect(
				readFileSync(join(workspaceDir, "node_modules/fake-pkg/native.node")).equals(
					largeDependency,
				),
			).toBe(true)
		} finally {
			agentProc?.kill("SIGTERM")
			await new Promise<void>((resolve) => {
				httpServer.close(() => resolve())
			})
			repoSql.close()
			sessionSql.close()
			rmSync(tempRoot, { recursive: true, force: true })
		}
	}, 120_000)

	it("coalesces toolcall_start container prewarms only for shell/container tools", async () => {
		let wakeCalls = 0
		const prewarmer = makeToolCallPrewarmer(async () => {
			wakeCalls += 1
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 20)
			})
		})

		expect(await prewarmer.onToolCallStart("sess_1", "read_file")).toBe(false)
		expect(await prewarmer.onToolCallStart("sess_1", "grep")).toBe(false)
		expect(wakeCalls).toBe(0)

		const [first, second] = await Promise.all([
			prewarmer.onToolCallStart("sess_1", "bash"),
			prewarmer.onToolCallStart("sess_1", "exec"),
		])
		expect(first).toBe(true)
		expect(second).toBe(true)
		expect(wakeCalls).toBe(1)
		expect(prewarmer.pendingCount()).toBe(0)
	})

	it("blocks cross-ref blob oracle/exfiltration, validates tree sizes, streams dep-cache, bounds bodies, and fails closed when unconfigured", async () => {
		const { createHash } = await import("node:crypto")
		const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
		const enc = (s: string) => new TextEncoder().encode(s)
		const repoSql = makeTestDoSql()
		try {
			const r2 = makeMemoryR2(new Map<string, Uint8Array>())
			const repo = makeRepoStore(repoSql.sql, r2)
			repo.ensureLineage("t1", "lin1")
			const bytesA = enc("own-file")
			const bytesB = enc("sibling-secret")
			const bytesNew = enc("new-upload")
			const [shaA, shaB, shaNew] = [sha(bytesA), sha(bytesB), sha(bytesNew)]
			const init = await repo.applyFileChanges({
				refName: "refs/heads/main",
				author: "seed",
				message: "init",
				writes: [{ path: "a.txt", bytes: bytesA }],
			})
			repo.forkRef({ sourceCommitId: init.commit.commitId, newRefName: "refs/heads/sibling" })
			await repo.applyFileChanges({
				refName: "refs/heads/sibling",
				author: "sib",
				message: "sib",
				writes: [{ path: "secret.txt", bytes: bytesB }],
			})
			const dep = new Map<string, Uint8Array>([
				["dep-cache/t1/sessions/s1.tar.gz", enc("tgz")],
				["dep-cache/t1/seeds/e1/seed.tar.gz", enc("seed-tgz")],
			])
			const makeProxy = (limits?: Parameters<typeof makeWorkspaceStorageProxy>[0]["limits"]) =>
				makeWorkspaceStorageProxy({
					resolveScope: () => ({
						tenantId: "t1",
						sessionId: "s1",
						lineageId: "lin1",
						refName: "refs/heads/main",
						seedKey: "dep-cache/t1/seeds/e1/seed.tar.gz",
					}),
					resolveRepo: () => makeRepoStoragePortFromStore(repo, r2.get),
					...(limits === undefined ? {} : { limits }),
					depCache: {
						get: async (k) => {
							const v = dep.get(k)
							return v === undefined
								? null
								: new ReadableStream<Uint8Array>({
										start(c) {
											c.enqueue(v)
											c.close()
										},
									})
						},
						putSession: memoryArchives(dep, 16),
					},
				})
			const proxy = makeProxy()
			const req = (path: string, initReq?: RequestInit) =>
				proxy(new Request(`http://checkfu-storage.internal${path}`, initReq))
			const commitRequest = (
				changes: ReadonlyArray<{
					readonly path: string
					readonly sha256?: string
					readonly size?: number
					readonly deleted?: true
				}>,
				query: Record<string, string> = { replace: "true" },
			) =>
				new Request(`http://checkfu-storage.internal/repo/commits?${new URLSearchParams(query)}`, {
					method: "POST",
					body: changes.map((change) => JSON.stringify(change)).join("\n"),
				})

			// Cross-ref check oracle & commit exfiltration must be blocked; GET stays 404.
			const check = await req("/repo/blobs/check", {
				method: "POST",
				body: JSON.stringify({ sha256s: [shaA, shaB] }),
			})
			expect(await check.json()).toEqual({ missing: [shaB] })
			const steal = await proxy(
				commitRequest([{ path: "steal.txt", sha256: shaB, size: bytesB.byteLength }]),
			)
			expect(steal.status).toBe(403)
			expect((await req(`/repo/blobs/${shaB}`)).status).toBe(404)
			expect((await req(`/repo/blobs/${shaB}`, { method: "PUT", body: bytesB })).status).toBe(201)

			// A blob sent for the ref is granted to it in the lineage, so a recreated proxy commits it at
			// exactly its size, and the commit ends the grant.
			expect((await req(`/repo/blobs/${shaNew}`, { method: "PUT", body: bytesNew })).status).toBe(
				201,
			)
			const recreated = makeProxy()
			for (const badSize of [-1, 1.5, bytesNew.byteLength + 1, bytesNew.byteLength - 1]) {
				const bad = await recreated(
					commitRequest([{ path: "n.txt", sha256: shaNew, size: badSize }]),
				)
				expect(bad.status, `size=${badSize}`).toBe(400)
			}
			expect(
				(
					await recreated(
						commitRequest([{ path: "n.txt", sha256: shaNew, size: bytesNew.byteLength }]),
					)
				).status,
			).toBe(201)
			expect(repoSql.sql.exec("SELECT sha256 FROM blob_grants")).toEqual([])

			// A blob too large to cache arrives as a stream, is refused unless it is the bytes its name
			// and length say, and is read back from storage once a commit holds it.
			const large = new Uint8Array(MAX_CACHED_BLOB_BYTES + 1).fill(7)
			const shaLarge = sha(large)
			const putLarge = (body: Uint8Array, length = body.byteLength) =>
				req(`/repo/blobs/${shaLarge}`, {
					method: "PUT",
					headers: { "content-length": String(length) },
					body: Uint8Array.from(body),
				})
			expect((await putLarge(large.slice().fill(8))).status).toBe(400)
			expect((await putLarge(large.subarray(1), large.byteLength)).status).toBe(400)
			expect(repo.hasBlobs([shaLarge])).toEqual([shaLarge])
			expect((await putLarge(large)).status).toBe(201)
			expect((await req(`/repo/blobs/${shaLarge}`)).status).toBe(404)
			expect(
				(
					await proxy(
						commitRequest([
							{ path: "large.bin", sha256: shaLarge, size: large.byteLength },
							{ path: "n.txt", sha256: shaNew, size: bytesNew.byteLength },
						]),
					)
				).status,
			).toBe(201)
			const readLarge = await req(`/repo/blobs/${shaLarge}`)
			expect(readLarge.status).toBe(200)
			expect(sha(new Uint8Array(await readLarge.arrayBuffer()))).toBe(shaLarge)
			expect(repoSql.sql.exec("SELECT sha256 FROM blobs_cache WHERE sha256 = ?", shaLarge)).toEqual(
				[],
			)

			// A commit on another parent than the ref's head is a conflict that names the head; any
			// other refusal is not, whatever its wording.
			const head = repo.getRef("refs/heads/main")?.commitId ?? ""
			const stale = await proxy(
				commitRequest([{ path: "a.txt", sha256: shaNew, size: bytesNew.byteLength }], {
					parent_commit_id: init.commit.commitId,
				}),
			)
			expect([stale.status, await stale.json()]).toEqual([
				409,
				{ error: "the ref's head is not the expected parent commit", head_commit_id: head },
			])
			expect(repo.getRef("refs/heads/main")?.commitId).toBe(head)
			for (const unordered of [
				[
					{ path: "expected/parent.txt", sha256: shaNew, size: bytesNew.byteLength },
					{ path: "expected/parent.txt", sha256: shaNew, size: bytesNew.byteLength },
				],
				[
					{ path: "z.txt", sha256: shaNew, size: bytesNew.byteLength },
					{ path: "a.txt", deleted: true } as const,
				],
			]) {
				expect((await proxy(commitRequest(unordered, { parent_commit_id: head }))).status).toBe(400)
			}
			expect(repo.getRef("refs/heads/main")?.commitId).toBe(head)

			// Changes apply to the tree of the head they name: the rest of the tree stays as it was.
			const changed = await proxy(
				commitRequest(
					[
						{ path: "copy.txt", sha256: shaNew, size: bytesNew.byteLength },
						{ path: "n.txt", deleted: true },
					],
					{ parent_commit_id: head, message: "copy" },
				),
			)
			expect(changed.status).toBe(201)
			const changedHead = repo.getRef("refs/heads/main")?.commitId ?? ""
			const changedTree = repo.getCommit(changedHead)
			expect(changedTree?.message).toBe("copy")
			expect(repo.getTree(changedTree?.treeId ?? "")?.map((entry) => entry.path)).toEqual([
				"copy.txt",
				"large.bin",
			])
			const overLimit = await makeProxy({ maxCommitBodyBytes: 64 })(
				commitRequest(
					[
						{ path: "big-a.txt", sha256: shaNew, size: bytesNew.byteLength },
						{ path: "big-b.txt", sha256: shaNew, size: bytesNew.byteLength },
					],
					{ parent_commit_id: changedHead },
				),
			)
			expect([overLimit.status, repo.getRef("refs/heads/main")?.commitId]).toEqual([
				413,
				changedHead,
			])
			const readNew = await recreated(
				new Request(`http://checkfu-storage.internal/repo/blobs/${shaNew}`),
			)
			expect((await req(`/repo/blobs/${shaB}`)).status).toBe(404)
			expect([readNew.status, await readNew.text()]).toEqual([200, "new-upload"])

			// Streamed dep-cache reads + Content-Length / streaming 413 caps + digest count cap + unconfigured 503.
			for (const [path, expected] of [
				["/dep-cache/session", "tgz"],
				["/dep-cache/seed", "seed-tgz"],
			] as const) {
				const res = await req(path)
				expect([res.status, await res.text()]).toEqual([200, expected])
			}
			const tooManyShas = await req("/repo/blobs/check", {
				method: "POST",
				body: JSON.stringify({
					sha256s: Array.from({ length: MAX_BLOBS_CHECK_COUNT + 1 }, () => shaA),
				}),
			})
			expect(tooManyShas.status).toBe(400)
			for (const [path, method, len] of [
				["/dep-cache/session", "PUT", MAX_DEP_CACHE_UPLOAD_BYTES + 1],
				[`/repo/blobs/${shaNew}`, "PUT", MAX_REPO_BLOB_UPLOAD_BYTES + 1],
				["/repo/blobs/check", "POST", MAX_BLOBS_CHECK_BODY_BYTES + 1],
				["/repo/commits", "POST", MAX_COMMIT_BODY_BYTES + 1],
			] as const) {
				const res = await req(path, {
					method,
					headers: { "content-length": String(len) },
					body: "x",
				})
				expect(res.status, `${method} ${path}`).toBe(413)
			}
			let cancelled = false
			let pulled = 0
			let left = 10
			const capped = makeProxy({ maxDepCacheUploadBytes: 32 })
			const streamed413 = await capped(
				new Request("http://checkfu-storage.internal/dep-cache/session", {
					method: "PUT",
					body: new ReadableStream<Uint8Array>({
						pull(c) {
							if (left-- <= 0) {
								c.close()
								return
							}
							pulled += 16
							c.enqueue(new Uint8Array(16))
						},
						cancel() {
							cancelled = true
						},
					}),
					duplex: "half",
				} as RequestInit),
			)
			expect([streamed413.status, cancelled]).toEqual([413, true])
			expect(pulled).toBeLessThanOrEqual(64)
			expect(resolveWorkspaceStorageScope({ get: () => undefined }, "s1")).toBeNull()
			const unconfigured = makeWorkspaceStorageProxy({
				resolveScope: () => resolveWorkspaceStorageScope({ get: () => undefined }, "s1"),
				resolveRepo: () => makeRepoStoragePortFromStore(repo, r2.get),
				depCache: { get: async () => null, putSession: async () => 0 },
			})
			expect(
				(await unconfigured(new Request("http://checkfu-storage.internal/dep-cache/session")))
					.status,
			).toBe(503)
		} finally {
			repoSql.close()
		}
	})
})
