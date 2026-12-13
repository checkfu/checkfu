import { execFile, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { request as httpRequest } from "node:http"
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { gzipSync } from "node:zlib"
import { promisify } from "node:util"
import { createTarPacker } from "modern-tar"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { makeWorkspaceAgentClient } from "../../src/Workspace/WorkspaceAgentBridge.ts"
import type { WorkspaceAgentTransport } from "../../src/Workspace/WorkspaceAgentBridge.ts"
import {
	MAX_BLOBS_CHECK_BODY_BYTES,
	MAX_BLOBS_CHECK_COUNT,
	MAX_COMMIT_BODY_BYTES,
	sessionDepCacheKey,
} from "../../src/Workspace/WorkspaceStorageProxy.ts"
import { machineToken } from "./ContainerStorageProxyToken.ts"
import { parseResponseJson, startAlchemyDev } from "./WorkerdStack.ts"

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex")

// Each fixture machine booted with `machineToken(session)`; its workspace agent presents it.
const egressFetch = (url: string, init: RequestInit = {}) => {
	const session = /\/egress\/([^/?]+)/u.exec(url)?.[1] ?? ""
	const headers = new Headers(init.headers)
	headers.set("authorization", `Bearer ${machineToken(session)}`)
	return fetch(url, { ...init, headers })
}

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

const packTarGz = async (
	files: ReadonlyArray<{ readonly name: string; readonly content: string }>,
) => {
	const { readable, controller } = createTarPacker()
	const chunks: Array<Uint8Array> = []
	const reading = (async () => {
		const reader = readable.getReader()
		try {
			for (;;) {
				const next = await reader.read()
				if (next.done) {
					break
				}
				chunks.push(next.value)
			}
		} finally {
			reader.releaseLock()
		}
	})()
	for (const file of files) {
		const bytes = new TextEncoder().encode(file.content)
		const entry = controller.add({
			name: file.name,
			type: "file",
			size: bytes.byteLength,
			mode: 0o644,
		})
		const writer = entry.getWriter()
		await writer.write(bytes)
		await writer.close()
	}
	controller.finalize()
	await reading
	return new Uint8Array(gzipSync(Buffer.concat(chunks)))
}

describe("container outbound storage proxy under workerd", () => {
	let baseUrl: string
	let stopWorker: (() => Promise<void>) | undefined
	let tempRoot: string
	let binPath: string

	beforeAll(async () => {
		tempRoot = mkdtempSync(join("/tmp", "cf-csp-"))
		binPath = join(tempRoot, "checkfu-workspace-agent")
		const goPackageDir = fileURLToPath(
			new URL("../../../../packages/pi/container/workspace-agent", import.meta.url),
		)
		const execFileAsync = promisify(execFile)
		const [, worker] = await Promise.all([
			execFileAsync("go", ["build", "-o", binPath, "./cmd/workspace-agent"], {
				cwd: goPackageDir,
				env: { ...process.env, CGO_ENABLED: "0", GOMAXPROCS: "2" },
				timeout: 90_000,
			}),
			startAlchemyDev("http://127.0.0.1:1", "http://127.0.0.1:1", undefined, {
				startupTimeoutMs: 90_000,
				waitForApply: true,
				fixture: {
					config: "apps/api/test/workerd/ContainerStorageProxyFixture.stack.ts",
					stack: "ContainerStorageProxyFixture",
					worker: "PiHarnessWorker",
				},
			}),
		])
		baseUrl = worker.baseUrl
		stopWorker = worker.stop
	}, 120_000)

	afterAll(async () => {
		try {
			await stopWorker?.()
		} finally {
			rmSync(tempRoot, { recursive: true, force: true })
		}
	}, 60_000)

	const postAdmin = async <A>(path: string, body: unknown): Promise<A> => {
		const res = await fetch(`${baseUrl}${path}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		})
		const raw = await res.text()
		expect(res.status, raw).toBe(200)
		return parseResponseJson<A>("POST", path, res.status, raw)
	}

	const getAdmin = async <A>(path: string): Promise<A> => {
		const res = await fetch(`${baseUrl}${path}`)
		const raw = await res.text()
		expect(res.status, raw).toBe(200)
		return parseResponseJson<A>("GET", path, res.status, raw)
	}

	const startWorkspaceAgent = async (
		sessionId: string,
		workspaceDir: string,
		options: { readonly token?: string | null } = {},
	) => {
		const controlDir = mkdtempSync(join(tempRoot, `c-${sessionId}-`))
		chmodSync(controlDir, 0o700)
		if (options.token !== null) {
			writeFileSync(
				join(controlDir, "storage-token"),
				`${options.token ?? machineToken(sessionId)}\n`,
				{
					mode: 0o400,
				},
			)
		}
		const socketPath = join(controlDir, "c.sock")
		const proc = spawn(
			binPath,
			[
				"--control-dir",
				controlDir,
				"--socket",
				socketPath,
				"--workspace",
				workspaceDir,
				"--storage-url",
				`${baseUrl}/egress/${sessionId}`,
			],
			{ stdio: "pipe" },
		)
		let stderr = ""
		proc.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8")
		})
		const client = makeWorkspaceAgentClient(makeUnixSocketTransport(socketPath))
		let ready = false
		for (let attempt = 0; attempt < 50; attempt += 1) {
			try {
				if ((await client.health()).ok) {
					ready = true
					break
				}
			} catch {
				await new Promise<void>((resolve) => {
					setTimeout(resolve, 40)
				})
			}
		}
		expect(ready, `workspace-agent failed to start: ${stderr}`).toBe(true)
		return {
			client,
			stop: () => {
				proc.kill("SIGTERM")
			},
		}
	}

	it("returns 404 for cross-lineage and cross-ref blob reads and rejects cross-ref commits", async () => {
		const contentA = "lineage-a-file\n"
		const contentB = "lineage-b-secret-file\n"
		const contentSibling = "sibling-branch-secret\n"
		const shaA = sha256Hex(contentA)
		const shaB = sha256Hex(contentB)
		const shaSibling = sha256Hex(contentSibling)

		const seededA = await postAdmin<{ readonly commitId: string }>("/admin/seed-lineage", {
			tenantId: "ten_a",
			lineageId: "lin_a",
			refName: "refs/heads/main",
			writes: [{ path: "a.txt", text: contentA }],
		})
		await postAdmin("/admin/seed-lineage", {
			tenantId: "ten_b",
			lineageId: "lin_b",
			refName: "refs/heads/main",
			writes: [{ path: "secret.txt", text: contentB }],
		})
		await postAdmin("/admin/fork-ref", {
			lineageId: "lin_a",
			sourceCommitId: seededA.commitId,
			newRefName: "refs/heads/sibling",
			writes: [{ path: "sibling.txt", text: contentSibling }],
		})

		await postAdmin("/admin/configure-storage", {
			sessionId: "sess_a",
			tenantId: "ten_a",
			lineageId: "lin_a",
			refName: "refs/heads/main",
		})
		await postAdmin("/admin/configure-storage", {
			sessionId: "sess_b",
			tenantId: "ten_b",
			lineageId: "lin_b",
			refName: "refs/heads/main",
		})

		// Container A can read its own blob on its own ref through platform-set sandboxEgress.
		const ownRead = await egressFetch(`${baseUrl}/egress/sess_a/repo/blobs/${shaA}`)
		expect(ownRead.status).toBe(200)
		expect(await ownRead.text()).toBe(contentA)

		// Container A asking for a blob of lineage B gets 404, even with forged headers.
		const crossLineage = await egressFetch(`${baseUrl}/egress/sess_a/repo/blobs/${shaB}`, {
			headers: {
				authorization: "Bearer forged-token",
				"x-checkfu-session": "sess_b",
				"x-checkfu-lineage": "lin_b",
			},
		})
		expect(crossLineage.status).toBe(404)

		// Container A asking for a blob only on a sibling ref inside lineage A also gets 404.
		const crossRefBlob = await egressFetch(`${baseUrl}/egress/sess_a/repo/blobs/${shaSibling}`)
		expect(crossRefBlob.status).toBe(404)

		// Container A asking for another ref's tree or attempting to commit to another ref gets 403.
		const crossRefTree = await egressFetch(
			`${baseUrl}/egress/sess_a/repo/tree?ref=${encodeURIComponent("refs/heads/sibling")}`,
		)
		expect(crossRefTree.status).toBe(403)

		const crossRefCommit = await egressFetch(`${baseUrl}/egress/sess_a/repo/commits`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				ref: "refs/heads/sibling",
				entries: [],
			}),
		})
		expect(crossRefCommit.status).toBe(403)
	}, 60_000)

	it("refuses storage requests without the machine's boot token", async () => {
		const seeded = await postAdmin<{ readonly commitId: string }>("/admin/seed-lineage", {
			tenantId: "ten_token",
			lineageId: "lin_token",
			refName: "refs/heads/main",
			writes: [{ path: "kept.txt", text: "kept\n" }],
		})
		await postAdmin("/admin/configure-storage", {
			sessionId: "sess_token",
			tenantId: "ten_token",
			lineageId: "lin_token",
			refName: "refs/heads/main",
		})
		for (const authorization of [undefined, "Bearer boot-sess_other", "Basic boot-sess_token"]) {
			for (const path of ["/repo/tree", "/dep-cache/session"]) {
				const refused = await fetch(`${baseUrl}/egress/sess_token${path}`, {
					headers: authorization === undefined ? {} : { authorization },
				})
				expect(refused.status, `${authorization ?? "no token"} ${path}`).toBe(401)
			}
		}
		expect((await egressFetch(`${baseUrl}/egress/sess_token/repo/tree`)).status).toBe(200)

		const bareDir = join(tempRoot, "ws-token-none")
		mkdirSync(bareDir, { mode: 0o755 })
		const withoutToken = await startWorkspaceAgent("sess_token", bareDir, { token: null })
		try {
			await expect(withoutToken.client.hydrate({ ref: "refs/heads/main" })).rejects.toThrow(/401/u)
		} finally {
			withoutToken.stop()
		}
		const wsDir = join(tempRoot, "ws-token")
		mkdirSync(wsDir, { mode: 0o755 })
		const agent = await startWorkspaceAgent("sess_token", wsDir)
		try {
			const hydrated = await agent.client.hydrate({ ref: "refs/heads/main" })
			expect(hydrated.commit_id).toBe(seeded.commitId)
			expect(readFileSync(join(wsDir, "kept.txt"), "utf8")).toBe("kept\n")
		} finally {
			agent.stop()
		}
	}, 60_000)

	it("does not follow a symlink to /etc/passwd on commit or hydrate and re-collects failed commits", async () => {
		const initialText = "safe-initial\n"
		const seeded = await postAdmin<{ readonly commitId: string }>("/admin/seed-lineage", {
			tenantId: "ten_sym",
			lineageId: "lin_sym",
			refName: "refs/heads/main",
			writes: [{ path: "safe.txt", text: initialText }],
		})
		await postAdmin("/admin/configure-storage", {
			sessionId: "sess_sym",
			tenantId: "ten_sym",
			lineageId: "lin_sym",
			refName: "refs/heads/main",
		})

		const wsDir = join(tempRoot, "ws-sym")
		mkdirSync(wsDir, { mode: 0o755 })
		const agent = await startWorkspaceAgent("sess_sym", wsDir)
		try {
			const hydrated = await agent.client.hydrate({ ref: "refs/heads/main" })
			expect(hydrated.commit_id).toBe(seeded.commitId)
			expect(readFileSync(join(wsDir, "safe.txt"), "utf8")).toBe(initialText)

			// Plant a symlink pointing at /etc/passwd alongside a regular edit and commit: the link is
			// saved as its target, never as the file it points at.
			symlinkSync("/etc/passwd", join(wsDir, "passwd-link.txt"))
			writeFileSync(join(wsDir, "safe.txt"), "safe-updated\n")
			const firstCommit = await agent.client.commit({
				ref: "refs/heads/main",
				message: "commit with symlink present",
			})
			expect(firstCommit.changed_files).toBe(2)

			const afterSymlink = await getAdmin<{
				readonly entries: ReadonlyArray<{ readonly path: string; readonly mode: number }>
				readonly files: Readonly<Record<string, string>>
			}>("/admin/entries?lineageId=lin_sym&ref=refs/heads/main")
			expect(afterSymlink.entries.map((entry) => [entry.path, entry.mode])).toEqual([
				["passwd-link.txt", 0o12_0000],
				["safe.txt", 0o10_0644],
			])
			expect(afterSymlink.files["safe.txt"]).toBe("safe-updated\n")
			expect(afterSymlink.files["passwd-link.txt"]).toBe("/etc/passwd")

			// Replace safe.txt with a symlink to /etc/passwd and hydrate: symlink is replaced, never followed.
			unlinkSync(join(wsDir, "safe.txt"))
			symlinkSync("/etc/passwd", join(wsDir, "safe.txt"))
			await agent.client.hydrate({ ref: "refs/heads/main" })
			expect(lstatSync(join(wsDir, "safe.txt")).isSymbolicLink()).toBe(false)
			expect(readFileSync(join(wsDir, "safe.txt"), "utf8")).toBe("safe-updated\n")

			// Failed commit (wrong parent_commit_id -> 409 from RepoLineageDO) must NOT advance baseline;
			// the next commit collects the file again without touching disk.
			writeFileSync(join(wsDir, "retry.txt"), "must-survive-failed-commit\n")
			await expect(
				agent.client.commit({
					ref: "refs/heads/main",
					parentCommitId: "commit_wrong_parent",
					message: "forced conflict",
				}),
			).rejects.toThrow(/409|parent|conflict/iu)

			const beforeRetry = await getAdmin<{
				readonly files: Readonly<Record<string, string>>
			}>("/admin/entries?lineageId=lin_sym&ref=refs/heads/main")
			expect(beforeRetry.files["retry.txt"]).toBeUndefined()

			const retried = await agent.client.commit({
				ref: "refs/heads/main",
				message: "next command collects file",
			})
			expect(retried.changed_files).toBe(1)
			const afterRetry = await getAdmin<{
				readonly files: Readonly<Record<string, string>>
			}>("/admin/entries?lineageId=lin_sym&ref=refs/heads/main")
			expect(afterRetry.files["retry.txt"]).toBe("must-survive-failed-commit\n")
		} finally {
			agent.stop()
		}
	}, 60_000)

	it("serves read-only environment seeds and refuses shared dependency-cache writes from a session", async () => {
		const seedKey = "dep-cache/ten_dep/seeds/env_1/seed.tar.gz"
		const seedArchive = await packTarGz([
			{ name: "node_modules/seeded-pkg/index.js", content: "module.exports = 'from-seed'\n" },
		])
		const putSeed = await fetch(`${baseUrl}/admin/r2/${encodeURIComponent(seedKey)}`, {
			method: "PUT",
			body: seedArchive,
		})
		expect(putSeed.status).toBe(200)

		await postAdmin("/admin/configure-storage", {
			sessionId: "sess_dep_a",
			tenantId: "ten_dep",
			lineageId: "lin_dep_a",
			refName: "refs/heads/main",
			seedKey,
		})
		await postAdmin("/admin/configure-storage", {
			sessionId: "sess_dep_b",
			tenantId: "ten_dep",
			lineageId: "lin_dep_b",
			refName: "refs/heads/main",
			seedKey,
		})

		const wsDir = join(tempRoot, "ws-dep")
		mkdirSync(wsDir, { mode: 0o755 })
		const agent = await startWorkspaceAgent("sess_dep_a", wsDir)
		try {
			// Session restores cleanly from read-only environment seed through R2 binding proxy.
			const restored = await agent.client.restoreDepCache()
			expect(restored.restored).toBe(true)
			expect(restored.source).toBe("seed")
			expect(readFileSync(join(wsDir, "node_modules/seeded-pkg/index.js"), "utf8")).toBe(
				"module.exports = 'from-seed'\n",
			)

			// Direct session writes to shared seed endpoints or other sessions are strictly refused (403).
			const seedPut = await egressFetch(`${baseUrl}/egress/sess_dep_a/dep-cache/seed`, {
				method: "PUT",
				body: new TextEncoder().encode("poisoned-seed"),
			})
			expect(seedPut.status).toBe(403)

			const seedPathPut = await egressFetch(
				`${baseUrl}/egress/sess_dep_a/dep-cache/seeds/env_1/seed.tar.gz`,
				{
					method: "PUT",
					body: new TextEncoder().encode("poisoned-seed"),
				},
			)
			expect(seedPathPut.status).toBe(403)

			const seedDelete = await egressFetch(`${baseUrl}/egress/sess_dep_a/dep-cache/seed`, {
				method: "DELETE",
			})
			expect(seedDelete.status).toBe(403)

			const otherSessionPut = await egressFetch(
				`${baseUrl}/egress/sess_dep_a/dep-cache/sessions/sess_dep_b.tar.gz`,
				{
					method: "PUT",
					body: new TextEncoder().encode("poisoned-other-session"),
				},
			)
			expect(otherSessionPut.status).toBe(403)

			// Verify shared seed bytes in R2 are completely unchanged.
			const verifySeed = await fetch(`${baseUrl}/admin/r2/${encodeURIComponent(seedKey)}`)
			expect(verifySeed.status).toBe(200)
			expect(new Uint8Array(await verifySeed.arrayBuffer())).toEqual(seedArchive)

			// Session's own per-session save writes strictly to its own key, invisible to sess_dep_b.
			writeFileSync(
				join(wsDir, "node_modules/seeded-pkg/index.js"),
				"module.exports = 'from-session-a'\n",
			)
			const saved = await agent.client.saveDepCache()
			expect(saved.saved).toBe(true)

			const ownKey = sessionDepCacheKey("ten_dep", "sess_dep_a")
			const ownStored = await fetch(`${baseUrl}/admin/r2/${encodeURIComponent(ownKey)}`)
			expect(ownStored.status).toBe(200)

			const otherSessionRead = await egressFetch(`${baseUrl}/egress/sess_dep_b/dep-cache/session`)
			expect(otherSessionRead.status).toBe(404)
		} finally {
			agent.stop()
		}
	}, 60_000)

	it("blocks cross-ref blob existence oracles and exfiltration commits, validates tree sizes, and commits session-uploaded blobs", async () => {
		const ownText = "oracle-own-file\n"
		const siblingText = "oracle-sibling-secret\n"
		const absentText = "oracle-absent-file\n"
		const uploadedText = "oracle-session-uploaded-file\n"
		const shaOwn = sha256Hex(ownText)
		const shaSibling = sha256Hex(siblingText)
		const shaAbsent = sha256Hex(absentText)
		const shaUploaded = sha256Hex(uploadedText)
		const uploadedBytes = new TextEncoder().encode(uploadedText)
		const siblingBytes = new TextEncoder().encode(siblingText)

		const seeded = await postAdmin<{ readonly commitId: string }>("/admin/seed-lineage", {
			tenantId: "ten_oracle",
			lineageId: "lin_oracle",
			refName: "refs/heads/main",
			writes: [{ path: "own.txt", text: ownText }],
		})
		await postAdmin("/admin/fork-ref", {
			lineageId: "lin_oracle",
			sourceCommitId: seeded.commitId,
			newRefName: "refs/heads/sibling",
			writes: [{ path: "secret.txt", text: siblingText }],
		})
		await postAdmin("/admin/configure-storage", {
			sessionId: "sess_oracle",
			tenantId: "ten_oracle",
			lineageId: "lin_oracle",
			refName: "refs/heads/main",
		})

		// POST /repo/blobs/check must report sibling-only blobs as missing (no existence oracle).
		const checkRes = await egressFetch(`${baseUrl}/egress/sess_oracle/repo/blobs/check`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sha256s: [shaOwn, shaSibling, shaAbsent] }),
		})
		expect(checkRes.status).toBe(200)
		expect(await checkRes.json()).toEqual({ missing: [shaSibling, shaAbsent] })

		// POST /repo/commits must reject referencing a sibling ref's blob, keeping GET 404.
		const stealCommit = await egressFetch(`${baseUrl}/egress/sess_oracle/repo/commits`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				ref: "refs/heads/main",
				entries: [
					{ path: "own.txt", sha256: shaOwn, size: ownText.length },
					{ path: "stolen.txt", sha256: shaSibling, size: siblingBytes.byteLength },
				],
			}),
		})
		expect(stealCommit.status).toBe(403)
		const stillHidden = await egressFetch(`${baseUrl}/egress/sess_oracle/repo/blobs/${shaSibling}`)
		expect(stillHidden.status).toBe(404)

		// Uploading known-preimage sibling bytes must return 201 (not 409) so PUT cannot probe sibling dedup.
		const putSiblingPreimage = await egressFetch(
			`${baseUrl}/egress/sess_oracle/repo/blobs/${shaSibling}`,
			{
				method: "PUT",
				body: siblingBytes,
			},
		)
		expect(putSiblingPreimage.status).toBe(201)

		// Session uploads a new blob, checks it as present, and gets 409 only on its own duplicate upload.
		const putNew = await egressFetch(`${baseUrl}/egress/sess_oracle/repo/blobs/${shaUploaded}`, {
			method: "PUT",
			body: uploadedBytes,
		})
		expect(putNew.status).toBe(201)
		const putNewAgain = await egressFetch(
			`${baseUrl}/egress/sess_oracle/repo/blobs/${shaUploaded}`,
			{
				method: "PUT",
				body: uploadedBytes,
			},
		)
		expect(putNewAgain.status).toBe(409)

		const checkAfterPut = await egressFetch(`${baseUrl}/egress/sess_oracle/repo/blobs/check`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sha256s: [shaOwn, shaUploaded] }),
		})
		expect(checkAfterPut.status).toBe(200)
		expect(await checkAfterPut.json()).toEqual({ missing: [] })

		// Uncommitted uploaded blob is still not served by GET /repo/blobs/:sha256.
		const beforeCommitRead = await egressFetch(
			`${baseUrl}/egress/sess_oracle/repo/blobs/${shaUploaded}`,
		)
		expect(beforeCommitRead.status).toBe(404)

		// Forged, negative, float, and mismatched tree entry sizes are rejected with 400.
		for (const badSize of [-1, 1.5, uploadedBytes.byteLength + 1, uploadedBytes.byteLength - 1]) {
			const forgedCommit = await egressFetch(`${baseUrl}/egress/sess_oracle/repo/commits`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					ref: "refs/heads/main",
					entries: [{ path: "uploaded.txt", sha256: shaUploaded, size: badSize }],
				}),
			})
			expect(forgedCommit.status, `badSize=${badSize}`).toBe(400)
		}

		// Valid commit with exact verified size succeeds and makes the blob readable on the session ref.
		const validCommit = await egressFetch(`${baseUrl}/egress/sess_oracle/repo/commits`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				ref: "refs/heads/main",
				entries: [
					{ path: "own.txt", sha256: shaOwn, size: ownText.length },
					{ path: "uploaded.txt", sha256: shaUploaded, size: uploadedBytes.byteLength },
				],
			}),
		})
		expect(validCommit.status).toBe(201)

		const afterCommitRead = await egressFetch(
			`${baseUrl}/egress/sess_oracle/repo/blobs/${shaUploaded}`,
		)
		expect(afterCommitRead.status).toBe(200)
		expect(await afterCommitRead.text()).toBe(uploadedText)
	}, 60_000)

	it("fails closed for unconfigured storage scopes, enforces proxy body caps, and streams R2 dep-cache archives", async () => {
		// Unconfigured sessions must fail closed (503) and never fall back to tenantId "default".
		const unconfiguredPaths: ReadonlyArray<{
			readonly method: string
			readonly path: string
			readonly body?: string
		}> = [
			{ method: "GET", path: "/egress/sess_unconfigured/dep-cache/session" },
			{ method: "PUT", path: "/egress/sess_unconfigured/dep-cache/session", body: "blocked" },
			{ method: "GET", path: "/egress/sess_unconfigured/repo/tree" },
			{
				method: "POST",
				path: "/egress/sess_unconfigured/repo/blobs/check",
				body: JSON.stringify({ sha256s: [] }),
			},
		]
		for (const item of unconfiguredPaths) {
			const res = await egressFetch(`${baseUrl}${item.path}`, {
				method: item.method,
				...(item.body === undefined ? {} : { body: item.body }),
			})
			expect(res.status, `${item.method} ${item.path}`).toBe(503)
		}
		const defaultTenantKey = sessionDepCacheKey("default", "sess_unconfigured")
		const defaultLeakCheck = await fetch(
			`${baseUrl}/admin/r2/${encodeURIComponent(defaultTenantKey)}`,
		)
		expect(defaultLeakCheck.status).toBe(404)

		// Configure a session with a multi-chunk gzipped seed and verify streamed R2 reads + body caps.
		const seedKey = "dep-cache/ten_bounds/seeds/env_bounds/seed.tar.gz"
		const largePayload = Array.from({ length: 4096 }, (_, i) => `pkg-line-${i}-${i % 97}\n`).join(
			"",
		)
		const seedArchive = await packTarGz([
			{ name: "node_modules/big/data.txt", content: largePayload },
		])
		const putSeed = await fetch(`${baseUrl}/admin/r2/${encodeURIComponent(seedKey)}`, {
			method: "PUT",
			body: seedArchive,
		})
		expect(putSeed.status).toBe(200)

		await postAdmin("/admin/seed-lineage", {
			tenantId: "ten_bounds",
			lineageId: "lin_bounds",
			refName: "refs/heads/main",
			writes: [{ path: "init.txt", text: "bounds\n" }],
		})
		await postAdmin("/admin/configure-storage", {
			sessionId: "sess_bounds",
			tenantId: "ten_bounds",
			lineageId: "lin_bounds",
			refName: "refs/heads/main",
			seedKey,
		})

		const streamedSeed = await egressFetch(`${baseUrl}/egress/sess_bounds/dep-cache/seed`)
		expect(streamedSeed.status).toBe(200)
		expect(new Uint8Array(await streamedSeed.arrayBuffer())).toEqual(seedArchive)

		const sessionPut = await egressFetch(`${baseUrl}/egress/sess_bounds/dep-cache/session`, {
			method: "PUT",
			body: seedArchive,
		})
		expect(sessionPut.status).toBe(200)
		const streamedSession = await egressFetch(`${baseUrl}/egress/sess_bounds/dep-cache/session`)
		expect(streamedSession.status).toBe(200)
		expect(new Uint8Array(await streamedSession.arrayBuffer())).toEqual(seedArchive)

		// Digest count cap (400) and body byte caps (413) on blobs/check and commits.
		const dummySha = sha256Hex("bounds\n")
		const tooManyDigests = await egressFetch(`${baseUrl}/egress/sess_bounds/repo/blobs/check`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({
				sha256s: Array.from({ length: MAX_BLOBS_CHECK_COUNT + 1 }, () => dummySha),
			}),
		})
		expect(tooManyDigests.status).toBe(400)

		const oversizedCheck = await egressFetch(`${baseUrl}/egress/sess_bounds/repo/blobs/check`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: " ".repeat(MAX_BLOBS_CHECK_BODY_BYTES + 16),
		})
		expect(oversizedCheck.status).toBe(413)

		const oversizedCommit = await egressFetch(`${baseUrl}/egress/sess_bounds/repo/commits`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: " ".repeat(MAX_COMMIT_BODY_BYTES + 16),
		})
		expect(oversizedCommit.status).toBe(413)
	}, 60_000)
})
