import { describe, expect, it } from "vitest"
import { buildNativeMcpConfigs, makeMcpProxy } from "../src/Connection/McpProxy.ts"
import type { McpProxyUpstream } from "../src/Connection/McpProxy.ts"
import {
	makeVersionedMemoryStore,
	resolveZeroCopyOutputs,
} from "../src/Memory/VersionedMemoryStore.ts"
import { makeRepoStore } from "../src/Repo/RepoStore.ts"
import {
	SESSION_TOKEN_PREFIX,
	mintSessionToken,
	verifySessionToken,
} from "../src/Session/SessionToken.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

describe("Phase 3 & 4 foundations (Native MCP Proxy, Versioned Memory, Zero-Copy Outputs, Session Tokens)", () => {
	it("coalesces 20 concurrent expired OAuth MCP requests into exactly 1 refresh and enforces tool policy", async () => {
		let refreshCalls = 0
		let currentToken = { accessToken: "expired-tok", expiresAtMs: 1000 }
		const seenUpstreamAuth: Array<string | null> = []
		const seenCallerHeaders: Array<string | null> = []

		const upstreams = new Map<string, McpProxyUpstream>([
			[
				"github",
				{
					serverName: "github",
					upstreamUrl: "https://mcp.example.test/github",
					defaultPolicy: "always_allow",
					policyByTool: {
						delete_repo: "never",
						merge_pr: "always_ask",
					},
				},
			],
		])

		const proxy = makeMcpProxy(
			{ tenantId: "t_acme", sessionId: "sess_1", upstreams },
			{
				now: () => 2000,
				getToken: async () => currentToken,
				refreshToken: async () => {
					refreshCalls += 1
					await new Promise<void>((resolve) => {
						setTimeout(resolve, 15)
					})
					currentToken = { accessToken: "fresh-tok-v2", expiresAtMs: 999_999 }
					return currentToken
				},
				isToolApproved: async (_server, _tool, callKey) => callKey === "approved-1",
				signCallerJwt: async ({ sessionId }) => `signed:${sessionId}`,
				fetchUpstream: async (_input, init) => {
					const headers = new Headers(init?.headers)
					seenUpstreamAuth.push(headers.get("authorization"))
					seenCallerHeaders.push(headers.get("x-checkfu-caller"))
					return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }), {
						status: 200,
						headers: { "content-type": "application/json" },
					})
				},
			},
		)

		// 20 concurrent requests hit the expired OAuth token -> exactly 1 refresh!
		const responses = await Promise.all(
			Array.from({ length: 20 }, (_, i) =>
				proxy.forward(
					"github",
					new Request("http://proxy.local/mcp/github", {
						method: "POST",
						headers: {
							"content-type": "application/json",
							authorization: "Bearer container-proxy-token-should-be-stripped",
						},
						body: JSON.stringify({
							jsonrpc: "2.0",
							id: i,
							method: "tools/call",
							params: { name: "list_issues" },
						}),
					}),
				),
			),
		)
		expect(responses.every((r) => r.status === 200)).toBe(true)
		expect(refreshCalls).toBe(1)
		expect(seenUpstreamAuth.every((h) => h === "Bearer fresh-tok-v2")).toBe(true)
		expect(seenCallerHeaders.every((h) => h === "signed:sess_1")).toBe(true)

		// Policy enforcement: `never` -> 403, unapproved `always_ask` -> 409, approved -> 200.
		const denied = await proxy.forward(
			"github",
			new Request("http://proxy.local/mcp/github", {
				method: "POST",
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: "d1",
					method: "tools/call",
					params: { name: "delete_repo" },
				}),
			}),
		)
		expect(denied.status).toBe(403)

		const needsApproval = await proxy.forward(
			"github",
			new Request("http://proxy.local/mcp/github", {
				method: "POST",
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: "unapproved-1",
					method: "tools/call",
					params: { name: "merge_pr" },
				}),
			}),
		)
		expect(needsApproval.status).toBe(409)

		const approved = await proxy.forward(
			"github",
			new Request("http://proxy.local/mcp/github", {
				method: "POST",
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: "approved-1",
					method: "tools/call",
					params: { name: "merge_pr" },
				}),
			}),
		)
		expect(approved.status).toBe(200)

		// Native config generator emits proxy URLs with zero upstream tokens.
		const configs = buildNativeMcpConfigs([
			{
				serverName: "github",
				proxyUrl: "https://api.checkfu.com/mcp-proxy/sess_1/github",
				proxyBearerToken: "proxy_ephemeral_1",
			},
		])
		expect(configs.claudeJson).toContain("https://api.checkfu.com/mcp-proxy/sess_1/github")
		expect(configs.claudeJson).not.toContain("fresh-tok-v2")
		expect(configs.codexToml).toContain('[mcp_servers."github"]')
		expect(configs.opencodeJson).toContain('"type": "remote"')
	})

	it("tracks versioned memory commits with redaction and resolves zero-copy reference outputs", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = new Map<string, Uint8Array>()
		let clock = 10_000
		try {
			const repo = makeRepoStore(
				sql,
				{
					put: async (key, bytes) => {
						r2.set(key, Uint8Array.from(bytes))
					},
					get: async (key) => r2.get(key) ?? null,
					deleteMany: async (keys) => {
						for (const key of keys) {
							r2.delete(key)
						}
					},
				},
				{
					now: () => {
						clock += 10
						return clock
					},
				},
			)
			repo.ensureLineage("t_acme", "mem_1")
			const memory = makeVersionedMemoryStore(repo)

			const c1 = await memory.writeMemory({
				path: "notes/prefs.md",
				content: "secret-v1",
				author: "sess_1",
				message: "initial prefs",
			})
			const c2 = await memory.writeMemory({
				path: "notes/prefs.md",
				content: "clean-v2",
				author: "sess_2",
				message: "updated prefs",
			})
			await memory.redactVersion({
				commitId: c1.commitId,
				reason: "PII removed",
				author: "admin",
			})

			const versions = await memory.listVersions()
			expect(versions.find((v) => v.commitId === c1.commitId)).toMatchObject({
				redacted: true,
				message: "[REDACTED]",
				redactionReason: "PII removed",
			})
			expect(await memory.readAtVersion(c1.commitId, "notes/prefs.md")).toEqual({
				content: "[REDACTED]",
				redacted: true,
			})
			expect(await memory.readAtVersion(c2.commitId, "notes/prefs.md")).toEqual({
				content: "clean-v2",
				redacted: false,
			})

			// Zero-copy reference outputs point straight at committed RepoLineageDO blobs.
			await repo.applyFileChanges({
				refName: "refs/heads/sess_out",
				author: "agent",
				message: "emit outputs",
				writes: [
					{
						path: "mnt/session/outputs/report.pdf",
						bytes: new TextEncoder().encode("PDF-BYTES"),
					},
				],
			})
			const refs = resolveZeroCopyOutputs(repo, "mem_1", "refs/heads/sess_out")
			expect(refs).toHaveLength(1)
			expect(refs[0]).toMatchObject({
				lineageId: "mem_1",
				path: "report.pdf",
				size: 9,
			})
		} finally {
			close()
		}
	})

	it("mints and verifies browser-safe ses_tok_ session-scoped tokens and rejects tampering or expiry", async () => {
		const secret = "test-signing-secret-32-bytes-long!"
		const token = await mintSessionToken(
			{
				tenantId: "t_acme",
				sessionId: "sess_browser",
				scopes: ["events:read", "actions:respond"],
				iat: 1000,
				exp: 2000,
			},
			secret,
		)
		expect(token.startsWith(SESSION_TOKEN_PREFIX)).toBe(true)
		expect(await verifySessionToken(token, secret, 1500)).toEqual({
			tenantId: "t_acme",
			sessionId: "sess_browser",
			scopes: ["events:read", "actions:respond"],
			iat: 1000,
			exp: 2000,
		})
		// Expired
		expect(await verifySessionToken(token, secret, 2001)).toBeNull()
		// Wrong secret
		expect(await verifySessionToken(token, "wrong-secret", 1500)).toBeNull()
		// Tampered signature
		expect(await verifySessionToken(`${token.slice(0, -2)}AA`, secret, 1500)).toBeNull()
	})
})
