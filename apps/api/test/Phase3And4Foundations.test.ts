import { describe, expect, it } from "vitest"
import {
	makeVersionedMemoryStore,
	resolveZeroCopyOutputs,
} from "../src/Memory/VersionedMemoryStore.ts"
import { makeMemoryR2 } from "../src/Repo/RepoClientMemory.ts"
import { makeRepoStore } from "../src/Repo/RepoStore.ts"
import {
	SESSION_TOKEN_PREFIX,
	mintSessionToken,
	verifySessionToken,
} from "../src/Session/SessionToken.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

describe("Phase 3 & 4 foundations (Versioned Memory, Zero-Copy Outputs, Session Tokens)", () => {
	it("tracks versioned memory commits with redaction and resolves zero-copy reference outputs", async () => {
		const { sql, close } = makeTestDoSql()
		const r2 = new Map<string, Uint8Array>()
		let clock = 10_000
		try {
			const repo = makeRepoStore(sql, makeMemoryR2(r2), {
				now: () => {
					clock += 10
					return clock
				},
			})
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
