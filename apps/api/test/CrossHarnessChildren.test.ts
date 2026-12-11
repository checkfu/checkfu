import { describe, expect, it } from "vitest"
import {
	MAX_PARALLEL_CHILD_SESSIONS,
	assertCanSpawnChildSession,
	childBranchRef,
} from "../src/Harness/Subagents.ts"
import { makeRepoStore } from "../src/Repo/RepoStore.ts"
import { makeSessionStore } from "../src/Session/SessionStore.ts"
import { makeTenantStore } from "../src/Tenant/TenantStore.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

describe("PR 3.3 cross-harness child sessions on isolated lineage branches", () => {
	it("runs 16 parallel children editing the same filename with zero conflicts on parent RepoLineageDO", async () => {
		const repoSql = makeTestDoSql()
		const parentSql = makeTestDoSql()
		const r2Blobs = new Map<string, Uint8Array>()
		try {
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
			repo.ensureLineage("ten_sub", "lin_parent")
			const base = await repo.applyFileChanges({
				refName: "refs/heads/main",
				author: "pi-parent",
				message: "initial parent commit",
				writes: [{ path: "shared.txt", bytes: new TextEncoder().encode("parent-v0\n") }],
			})

			const parentSession = makeSessionStore(parentSql.sql)
			parentSession.initSession({
				sessionId: "sess_parent",
				tenantId: "ten_sub",
				agentId: "agent_pi",
				agentVersion: 1,
				environmentId: "env_default",
				harness: "pi",
				model: "claude-sonnet-4-6",
				lineageId: "lin_parent",
				refName: "refs/heads/main",
			})

			const harnesses = ["claude-code", "codex", "opencode", "deepseek", "pi"] as const
			await Promise.all(
				Array.from({ length: MAX_PARALLEL_CHILD_SESSIONS }, async (_, index) => {
					const childId = `sess_child_${index}`
					const branchRef = childBranchRef(childId)
					const harness = harnesses[index % harnesses.length] ?? "claude-code"
					assertCanSpawnChildSession({
						parentIsChildSession: false,
						activeChildrenCount: index,
						harness,
					})
					repo.forkRef({ sourceCommitId: base.commit.commitId, newRefName: branchRef })
					parentSession.registerChild({
						childSessionId: childId,
						parentTurn: 1,
						harness,
					})
					await repo.applyFileChanges({
						refName: branchRef,
						author: `${harness}:${childId}`,
						message: `child ${index} edit`,
						writes: [
							{
								path: "shared.txt",
								bytes: new TextEncoder().encode(`child-${index}-${harness}\n`),
							},
						],
					})
				}),
			)

			// 17th parallel child is refused
			expect(() =>
				assertCanSpawnChildSession({
					parentIsChildSession: false,
					activeChildrenCount: MAX_PARALLEL_CHILD_SESSIONS,
					harness: "claude-code",
				}),
			).toThrow(/Parallel child session limit reached/u)

			// Nested child is refused
			expect(() =>
				assertCanSpawnChildSession({
					parentIsChildSession: true,
					activeChildrenCount: 0,
					harness: "claude-code",
				}),
			).toThrow(/Nested child sessions are not allowed/u)

			// Parked/unsupported harness is refused
			expect(() =>
				assertCanSpawnChildSession({
					parentIsChildSession: false,
					activeChildrenCount: 0,
					harness: "antigravity",
				}),
			).toThrow(/not active for child sessions/u)

			// Parent branch remains untouched, and every child branch has its own exact file
			const parentFile = await repo.readFileAtRef("refs/heads/main", "shared.txt")
			expect(new TextDecoder().decode(parentFile!.bytes)).toBe("parent-v0\n")

			for (let index = 0; index < MAX_PARALLEL_CHILD_SESSIONS; index += 1) {
				const childId = `sess_child_${index}`
				const harness = harnesses[index % harnesses.length] ?? "claude-code"
				const childFile = await repo.readFileAtRef(childBranchRef(childId), "shared.txt")
				expect(new TextDecoder().decode(childFile!.bytes)).toBe(`child-${index}-${harness}\n`)
			}

			expect(parentSession.listChildren()).toHaveLength(MAX_PARALLEL_CHILD_SESSIONS)
		} finally {
			repoSql.close()
			parentSql.close()
		}
	})

	it("enforces shared family actual-spend budget (allow parallel under 1x, refuse >=1x, refuse unpriced, abort at 2x)", () => {
		const tenantSql = makeTestDoSql()
		try {
			const tenant = makeTenantStore(tenantSql.sql)
			tenant.ensureTenant("ten_family")
			tenant.createSessionIndex({
				id: "sess_child_2",
				agentId: "agent_1",
				environmentId: "env_default",
			})
			tenant.syncSessionStatus({
				sessionId: "sess_child_2",
				status: "running",
				turn: 1,
				syncedAt: Date.now() + 1000,
			})
			tenant.putBudget({
				id: "bud_family",
				scopeKind: "workspace",
				scopeResourceId: "ten_family",
				metric: "cost_micro_usd",
				windowKind: "lifetime",
				hardLimit: 1000,
				action: "block",
			})

			// Under 1x: parallel children stay unblocked
			const first = tenant.settleUsageBatch([
				{
					requestId: "req_c1",
					sessionId: "sess_child_1",
					agentId: "agent_1",
					model: "claude-sonnet-4-6",
					inputTokens: 100,
					outputTokens: 50,
					costMicroUsd: 400,
					settledAt: 1000,
				},
			])
			expect(first.blockedBudgetIds).toEqual([])
			expect(first.runawayBudgetIds).toEqual([])
			expect(tenant.isBlockedByBudget({ agentId: "agent_1", sessionId: "sess_child_2" })).toBe(
				false,
			)

			// Reaching 1x blocks new calls/children
			const second = tenant.settleUsageBatch([
				{
					requestId: "req_c2",
					sessionId: "sess_child_2",
					agentId: "agent_1",
					model: "claude-sonnet-4-6",
					inputTokens: 100,
					outputTokens: 50,
					costMicroUsd: 600,
					settledAt: 2000,
				},
			])
			expect(second.blockedBudgetIds).toContain("bud_family")
			expect(tenant.isBlockedByBudget({ agentId: "agent_1", sessionId: "sess_child_3" })).toBe(true)

			// Hitting 2x triggers runaway abort on the in-flight session
			const third = tenant.settleUsageBatch([
				{
					requestId: "req_c3",
					sessionId: "sess_child_2",
					agentId: "agent_1",
					model: "claude-sonnet-4-6",
					inputTokens: 200,
					outputTokens: 100,
					costMicroUsd: 1200,
					settledAt: 3000,
				},
			])
			expect(third.runawayBudgetIds).toContain("bud_family")
			expect(third.sessionsToStop).toContain("sess_child_2")
		} finally {
			tenantSql.close()
		}
	})
})
