import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { createServer, request as httpRequest } from "node:http"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"
import { makeRepoHttpHandler } from "../src/Repo/RepoHttpHandler.ts"
import { makeRepoStore } from "../src/Repo/RepoStore.ts"
import { makeSessionStore } from "../src/Session/SessionStore.ts"
import {
	commitWorkspaceBeforeStep,
	makeToolCallPrewarmer,
	makeWorkspaceAgentClient,
} from "../src/Workspace/WorkspaceAgentBridge.ts"
import type { WorkspaceAgentTransport } from "../src/Workspace/WorkspaceAgentBridge.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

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
	it("hydrates, commits before step journaling, saves/restores per-session dep cache, and enforces seed trust boundary", async () => {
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

		const repo = makeRepoStore(repoSql.sql, {
			put: async (key, bytes) => {
				r2Blobs.set(key, new Uint8Array(bytes))
			},
			get: async (key) => r2Blobs.get(key) ?? null,
			deleteMany: async (keys) => {
				for (const key of keys) {
					r2Blobs.delete(key)
				}
			},
		})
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
			harness: "claude-code",
			model: "claude-sonnet-4-6",
			lineageId: "lin_e2e",
			refName: "refs/heads/main",
		})

		const repoToken = "repo_tok_e2e_secret"
		const repoHandler = makeRepoHttpHandler(repo, { authToken: repoToken })
		const httpServer = createServer((req, res) => {
			void (async () => {
				const url = new URL(req.url ?? "/", "http://127.0.0.1")
				const chunks: Array<Buffer> = []
				for await (const chunk of req) {
					chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
				}
				const bodyBytes = Buffer.concat(chunks)

				// Simulated presigned R2 dep-cache endpoint
				if (url.pathname.startsWith("/r2/")) {
					const key = url.pathname.slice(4)
					if (req.method === "PUT") {
						depCacheObjects.set(key, new Uint8Array(bodyBytes))
						res.writeHead(200).end()
						return
					}
					if (req.method === "GET") {
						const stored = depCacheObjects.get(key)
						if (stored === undefined) {
							res.writeHead(404).end()
							return
						}
						res.writeHead(200, { "content-type": "application/gzip" }).end(Buffer.from(stored))
						return
					}
				}

				const headers = new Headers()
				for (const [key, value] of Object.entries(req.headers)) {
					if (typeof value === "string") {
						headers.set(key, value)
					}
				}
				const webReq = new Request(`http://127.0.0.1${req.url ?? "/"}`, {
					method: req.method ?? "GET",
					headers,
					...(req.method === "GET" || req.method === "HEAD" ? {} : { body: bodyBytes }),
				})
				const webRes = await repoHandler(webReq)
				res.writeHead(webRes.status, Object.fromEntries(webRes.headers))
				res.end(Buffer.from(await webRes.arrayBuffer()))
			})()
		})

		const goPackageDir = fileURLToPath(
			new URL("../../../packages/workspace-agent", import.meta.url),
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
				["--control-dir", controlDir, "--socket", socketPath, "--workspace", workspaceDir],
				{ stdio: "pipe" },
			)
			const agent = makeWorkspaceAgentClient(makeUnixSocketTransport(socketPath))

			// Wait for Unix socket health check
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

			// 1. Hydrate from RepoLineageDO
			const hydrated = await agent.hydrate({
				repoEndpoint: baseUrl,
				ref: "refs/heads/main",
				authToken: repoToken,
			})
			expect(hydrated.commit_id).toBe(initial.commit.commitId)
			expect(hydrated.total_files).toBe(2)
			expect(readFileSync(join(workspaceDir, "src/app.ts"), "utf8")).toBe("export const v = 1\n")

			// 2. Mutate workspace + install dependency inside node_modules (excluded from repo tree)
			writeFileSync(join(workspaceDir, "src/app.ts"), "export const v = 2\n")
			writeFileSync(join(workspaceDir, "src/new.ts"), "export const added = true\n")
			mkdirSync(join(workspaceDir, "node_modules/fake-pkg"), { recursive: true })
			writeFileSync(join(workspaceDir, "node_modules/fake-pkg/index.js"), "module.exports = 42\n")

			// 3. Enforce Commit-Before-Step ordering
			const eventsOrder: Array<string> = []
			const committed = await commitWorkspaceBeforeStep({
				agent,
				repoEndpoint: baseUrl,
				ref: "refs/heads/main",
				parentCommitId: initial.commit.commitId,
				authToken: repoToken,
				message: "turn 1 edits",
				recordStep: (commitId) => {
					// Commit MUST already exist in RepoLineageDO when recordStep runs!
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

			// Verify node_modules was NOT committed to RepoLineageDO
			const repoEntries = repo.entriesOfRef("refs/heads/main")
			expect(repoEntries.map((entry) => entry.path).toSorted()).toEqual([
				"README.txt",
				"src/app.ts",
				"src/new.ts",
			])

			// 4. Save per-session dependency cache (and verify shared seed write is strictly refused)
			const sessionDepUrl = `${baseUrl}/r2/dep-cache/ten_e2e/sessions/sess_e2e.tar.gz`
			const seedDepUrl = `${baseUrl}/r2/dep-cache/ten_e2e/seeds/env_1/sha/amd64/lock.tar.gz`
			await expect(agent.saveDepCache({ sessionArchiveUrl: seedDepUrl })).rejects.toThrow(
				/Trust boundary violation/,
			)
			const savedDep = await agent.saveDepCache({ sessionArchiveUrl: sessionDepUrl })
			expect(savedDep.saved).toBe(true)
			expect(depCacheObjects.has("dep-cache/ten_e2e/sessions/sess_e2e.tar.gz")).toBe(true)

			// 5. Wipe workspace completely (simulate cold container restart) and restore both repo + dep cache
			rmSync(workspaceDir, { recursive: true, force: true })
			mkdirSync(workspaceDir, { mode: 0o755 })

			const rehydrated = await agent.hydrate({
				repoEndpoint: baseUrl,
				ref: "refs/heads/main",
				authToken: repoToken,
			})
			expect(rehydrated.commit_id).toBe(committed.commit.commit_id)
			expect(readFileSync(join(workspaceDir, "src/app.ts"), "utf8")).toBe("export const v = 2\n")
			expect(readFileSync(join(workspaceDir, "src/new.ts"), "utf8")).toBe(
				"export const added = true\n",
			)

			const restoredDep = await agent.restoreDepCache({
				sessionArchiveUrl: sessionDepUrl,
				seedArchiveUrl: seedDepUrl,
			})
			expect(restoredDep.restored).toBe(true)
			expect(restoredDep.source).toBe("session")
			expect(readFileSync(join(workspaceDir, "node_modules/fake-pkg/index.js"), "utf8")).toBe(
				"module.exports = 42\n",
			)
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
})
