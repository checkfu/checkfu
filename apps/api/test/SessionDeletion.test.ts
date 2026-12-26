import { makeAutomationClientMemory } from "../src/Workflow/AutomationClientMemory.ts"
import { makeAutomationListingRow } from "../src/Workflow/AutomationArchive.ts"
import { DatabaseSync } from "node:sqlite"
import { Harness, SessionId } from "@checkfu/domain/Session"
import type { HarnessReply, HarnessTurnInput } from "@checkfu/domain/Session"
import { CONTEXT_CHANGE_REQUEST_PREFIX } from "@checkfu/pi/session-protocol"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import { describe, expect, it } from "vitest"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import type { RepoClientService } from "../src/Repo/RepoClient.ts"
import {
	DELETION_CLEANUP_JOB_ID,
	DELETION_CLEANUP_JOB_KIND,
	makeSessionObjectController,
} from "../src/Session/Session.do.ts"
import type { SessionTeardownService } from "../src/Session/Session.do.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import type { SessionClientService } from "../src/Session/SessionClient.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { SessionEventBusRemoteLive } from "../src/Session/SessionEventBus.ts"
import { SESSION_MIGRATIONS } from "../src/Session/SessionMigrations.ts"
import { SessionRunner, SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import { sessionDepCacheArchiveKey, sessionDepCachePrefix } from "../src/Session/SessionDepCache.ts"
import {
	MAX_INLINE_TOOL_RESULT_BYTES,
	SESSION_SCHEMA_VERSION,
	makeSessionStore,
	sessionSpilloverPrefix,
} from "../src/Session/SessionStore.ts"
import type { SessionSpilloverR2Port } from "../src/Session/SessionStore.ts"
import { applyMigrations, assertMonotonicMigrations } from "../src/Sqlite/Migrations.ts"
import { makeNodeDoSql } from "../src/Sqlite/NodeSqlStorage.ts"
import type { TenantClientService } from "../src/Tenant/TenantClient.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"

const WORKSPACE_ID = WorkspaceId.make("ws_deletion")

const countRows = (db: DatabaseSync, table: string): number => {
	const row = db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { readonly c: number }
	return row.c
}

const encodeUtf8 = (text: string): Uint8Array => new TextEncoder().encode(text)

const makeFakeR2Port = (options?: {
	readonly pageSize?: number
	readonly failDeleteOnCall?: (callIndex: number, keys: ReadonlyArray<string>) => string | null
}) => {
	const objects = new Map<string, Uint8Array>()
	const pageSize = options?.pageSize ?? 2
	let listCalls = 0
	let deleteCalls = 0
	let inFlight = 0
	let maxInFlight = 0

	const track = async <A>(fn: () => Promise<A>): Promise<A> => {
		inFlight += 1
		maxInFlight = Math.max(maxInFlight, inFlight)
		try {
			return await fn()
		} finally {
			inFlight -= 1
		}
	}

	const port: SessionSpilloverR2Port = {
		put: (key, bytes) =>
			track(async () => {
				objects.set(key, new Uint8Array(bytes))
			}),
		get: (key) =>
			track(async () => {
				const found = objects.get(key)
				return found === undefined ? null : new Uint8Array(found)
			}),
		list: ({ prefix, cursor, limit }) =>
			track(async () => {
				listCalls += 1
				const effectiveLimit = Math.min(pageSize, Math.max(1, limit ?? pageSize))
				const matching = Array.from(objects.keys())
					.filter((key) => key.startsWith(prefix) && (cursor === undefined || key > cursor))
					.toSorted()
				const keys = matching.slice(0, effectiveLimit)
				const truncated = matching.length > effectiveLimit
				const lastKey = keys.at(-1)
				return truncated && lastKey !== undefined
					? { keys, truncated: true, cursor: lastKey }
					: { keys, truncated: false }
			}),
		deleteMany: (keys) =>
			track(async () => {
				deleteCalls += 1
				const failure = options?.failDeleteOnCall?.(deleteCalls, keys) ?? null
				if (failure !== null) {
					throw new Error(failure)
				}
				for (const key of keys) {
					objects.delete(key)
				}
			}),
	}

	return {
		port,
		objects,
		get listCalls() {
			return listCalls
		},
		get deleteCalls() {
			return deleteCalls
		},
		get maxInFlight() {
			return maxInFlight
		},
	}
}

const makeStubHarness = (onDiscardWorkspace?: (sessionId: string) => void): Harness["Service"] => ({
	runTurn: (_args: HarnessTurnInput): Effect.Effect<HarnessReply> =>
		Effect.succeed({
			thinking: null,
			text: "ok",
			input_tokens: 1,
			output_tokens: 1,
			stop_reason: { type: "end_turn" },
		}),
	interrupt: () => Effect.void,
	storeRepositoryToken: () => Effect.void,
	discardWorkspace: ({ session_id }) =>
		Effect.sync(() => {
			onDiscardWorkspace?.(session_id)
		}),
	eraseSession: () => Effect.void,
})

describe("Durable session deletion", () => {
	it("upgrades v2 SQLite databases through the newest version with durable deletion marker helpers", () => {
		expect(() => assertMonotonicMigrations(SESSION_MIGRATIONS)).not.toThrow()
		expect(SESSION_SCHEMA_VERSION).toBe(29)
		expect(SESSION_MIGRATIONS).toHaveLength(SESSION_SCHEMA_VERSION)

		const db = new DatabaseSync(":memory:")
		const sql = makeNodeDoSql(db)
		try {
			const v2Only = SESSION_MIGRATIONS.slice(0, 2)
			const initial = applyMigrations(sql, v2Only, 1_700_000_000_000)
			expect(initial.currentVersion).toBe(2)

			const store = makeSessionStore(sql, { now: () => 1_700_000_001_000 })
			expect(store.migrationReport.previousVersion).toBe(2)
			expect(store.migrationReport.currentVersion).toBe(29)
			expect(store.migrationReport.applied).toEqual(
				SESSION_MIGRATIONS.slice(2).map(({ version }) => version),
			)
			expect(
				db
					.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'children'")
					.all(),
			).toEqual([])
			expect(store.getDeletionMarker()).toBeNull()

			const marker = store.recordDeletionMarker({
				session_id: "sesn_mig_01",
				workspace_id: WORKSPACE_ID,
				created_at: 1_700_000_000_123,
				lineage_id: "lin_mig_01",
				ref_name: "refs/heads/main",
				harness_home_ref: "refs/harness-home/sesn_mig_01",
				spillover_prefix: sessionSpilloverPrefix(WORKSPACE_ID, "sesn_mig_01"),
				dep_cache_key: sessionDepCacheArchiveKey(WORKSPACE_ID, "sesn_mig_01"),
				dep_cache_prefix: sessionDepCachePrefix(WORKSPACE_ID, "sesn_mig_01"),
				requested_at: 1_700_000_001_000,
				runtime_json: null,
				stop_turn: null,
				terminated_webhook: null,
			})
			expect(store.getDeletionMarker()).toEqual(marker)

			store.eraseSessionData()
			expect(store.getDeletionMarker()).toEqual(marker)

			store.clearDeletionMarker()
			expect(store.getDeletionMarker()).toBeNull()
		} finally {
			db.close()
		}
	})

	it("survives Worker crash right after beginDeletion erase and completes all downstream cleanup from alarm", async () => {
		const db = new DatabaseSync(":memory:")
		const sql = makeNodeDoSql(db)
		let clockMs = 1_700_100_000_000
		let scheduledAlarmAt: number | null = null
		let deleteAlarmCalls = 0
		const discardedWorkspaces: Array<string> = []
		const repoDeleteCalls: Array<{
			readonly lineageId: string
			readonly refs: ReadonlyArray<string>
		}> = []

		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const r2 = makeFakeR2Port({ pageSize: 2 })

		const recordingRepos: RepoClientService = {
			forLineage: (lineageId) => {
				const inner = repoMem.service.forLineage(lineageId)
				return {
					...inner,
					deleteRefsAndGc: (refs) =>
						Effect.suspend(() => {
							repoDeleteCalls.push({ lineageId, refs: [...refs] })
							return inner.deleteRefsAndGc(refs)
						}),
				}
			},
		}

		// Erasing a session's runtime discards its workspace too.
		const teardown: SessionTeardownService = {
			interrupt: () => Effect.void,
			eraseSession: ({ session_id }) =>
				Effect.sync(() => {
					discardedWorkspaces.push(session_id)
				}),
			discardWorkspace: ({ session_id }) =>
				Effect.sync(() => {
					discardedWorkspaces.push(session_id)
				}),
		}

		const restart = () =>
			makeSessionObjectController({
				sql,
				alarmPlatform: {
					setAlarm: (atMs) => {
						scheduledAlarmAt = atMs
					},
					deleteAlarm: () => {
						deleteAlarmCalls += 1
						scheduledAlarmAt = null
					},
				},
				now: () => clockMs,
				spillover: r2.port,
				tenants: tenantMem.service,
				repos: recordingRepos,
				teardown,
			})

		let controller = restart()
		const sessionId = "sesn_crash_1"
		const siblingSessionId = "sesn_crash_12"
		const lineageId = "lin_crash_shared"
		const refName = "refs/heads/main"
		const harnessHomeRef = `refs/harness-home/${sessionId}`
		const siblingRef = `refs/heads/fork/${siblingSessionId}`

		try {
			// Seed SessionDO live tables across all tables + active outbox + recovery alarm.
			await Effect.runPromise(
				controller.init({
					sessionId,
					tenantId: WORKSPACE_ID,
					agentId: "agnt_1",
					agentVersion: 1,
					environmentId: "env_1",
					harness: "pi",
					model: "openai/gpt-4o-mini",
					lineageId,
					refName,
					harnessHomeRef,
				}),
			)
			const createdAt = controller.store.getMeta().createdAt

			await Effect.runPromise(controller.patchDetails({ title: "Crash Delete Target" }))
			await Effect.runPromise(controller.applyAction({ type: "start_turn", runId: "run_1" }))
			await Effect.runPromise(
				controller.putToolConfirmation({
					id: "tc_1",
					turn: 1,
					tool_use_id: "tu_1",
					tool_name: "bash",
					input_json: "{}",
					kind: "confirmation",
				}),
			)
			await Effect.runPromise(
				controller.putSessionOutputs({ turn: 1, saved_json: "[]", skipped_json: "[]" }),
			)
			await Effect.runPromise(
				controller.admitModelRequest({
					request_id: "req_1",
					turn: 1,
					provider: "openai",
					model: "gpt-4o-mini",
				}),
			)
			await Effect.runPromise(
				controller.claimIdempotency({
					key_hash: "kh_1",
					fingerprint: "fp_1",
					result_json: "{}",
				}),
			)
			await Effect.runPromise(
				controller.appendEvent({
					eventId: "evt_big_1",
					turn: 1,
					type: "agent.tool_result",
					payload: { output: "x".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 2048) },
				}),
			)
			await Effect.runPromise(
				controller.recordStep({
					runId: "run_1",
					turn: 1,
					kind: "model_step",
					payload: { ok: true },
				}),
			)
			await Effect.runPromise(
				controller.submitUserInput({
					runId: "run_2",
					inputId: "evt_queued_1",
					text: "queued while running",
					images: [],
					maxPending: 8,
				}),
			)

			// Seed TenantDO listing + directory row.
			await Effect.runPromise(
				tenantMem.service.forTenant(WORKSPACE_ID).recordListingRows(
					[
						{
							kind: "session",
							id: sessionId,
							workspace_id: WORKSPACE_ID,
							created_at: createdAt,
							agent_id: "agnt_1",
							status: 0,
							resource_created_at: null,
							resource_name_search: null,
							resource_name_version: null,
							session_agent_version: 1,
							session_title_search: "crash delete target",
							file_name_search: null,
							file_session_id: null,
							deployment_id: null,
							run_trigger: null,
							run_has_error: null,
							run_status: null,
							session_status: "running",
							session_status_seq: createdAt,
							session_requires_action: 0,
						},
					],
					[],
				),
			)
			await Effect.runPromise(
				tenantMem.service.directory.registerSessionDirectory({
					session_id: sessionId,
					workspace_id: WORKSPACE_ID,
					agent_id: "agnt_1",
					environment_id: "env_1",
				}),
			)

			// Seed RepoLineageDO with target refs + a sibling forked ref sharing the same lineage.
			const repoStub = repoMem.service.forLineage(lineageId)
			await Effect.runPromise(repoStub.init(WORKSPACE_ID, lineageId))
			await Effect.runPromise(
				repoStub.applyFileChanges({
					refName,
					author: "agent",
					message: "target file",
					writes: [{ path: "target.txt", bytes: encodeUtf8("target-only") }],
				}),
			)
			await Effect.runPromise(
				repoStub.applyFileChanges({
					refName: harnessHomeRef,
					author: "agent",
					message: "home state",
					writes: [{ path: "home.json", bytes: encodeUtf8("{}") }],
				}),
			)
			await Effect.runPromise(
				repoStub.applyFileChanges({
					refName: siblingRef,
					author: "agent",
					message: "sibling file",
					writes: [{ path: "keep.txt", bytes: encodeUtf8("keep-me") }],
				}),
			)

			// Seed multi-page spillover objects (>1 page with pageSize=2) + dep-cache + sibling keys.
			const spilloverPrefix = sessionSpilloverPrefix(WORKSPACE_ID, sessionId)
			const depCacheKey = sessionDepCacheArchiveKey(WORKSPACE_ID, sessionId)
			const depCachePrefix = sessionDepCachePrefix(WORKSPACE_ID, sessionId)
			for (let i = 2; i <= 5; i += 1) {
				r2.objects.set(`${spilloverPrefix}evt_big_${i}.json`, encodeUtf8(`payload-${i}`))
			}
			r2.objects.set(depCacheKey, encodeUtf8("tar-gz-target"))
			r2.objects.set(`${depCachePrefix}extra`, encodeUtf8("dep-extra-1"))
			r2.objects.set(`${depCachePrefix}chunk-2`, encodeUtf8("dep-extra-2"))

			// Sibling keys that MUST survive deletion untouched.
			const siblingDepKey = sessionDepCacheArchiveKey(WORKSPACE_ID, siblingSessionId)
			const siblingDepExtra = `${sessionDepCachePrefix(WORKSPACE_ID, siblingSessionId)}extra`
			const siblingSpillover = `${sessionSpilloverPrefix(WORKSPACE_ID, siblingSessionId)}evt.json`
			const otherDepCacheKey = `dep-cache/${WORKSPACE_ID}/other/env_1.tar.gz`
			r2.objects.set(siblingDepKey, encodeUtf8("sibling-tar-gz"))
			r2.objects.set(siblingDepExtra, encodeUtf8("sibling-extra"))
			r2.objects.set(siblingSpillover, encodeUtf8("sibling-spillover"))
			r2.objects.set(otherDepCacheKey, encodeUtf8("other-archive"))

			expect(await Effect.runPromise(controller.pendingOutboxCount())).toBeGreaterThan(0)

			// Simulate Worker calling beginDeletion and IMMEDIATELY CRASHING before driveDeletionCleanup!
			clockMs += 5000
			const begun = await Effect.runPromise(controller.beginDeletion({ workspaceId: WORKSPACE_ID }))
			expect(begun.status).toBe("started")
			if (begun.status !== "started") {
				throw new Error("Expected deletion to start")
			}

			// Verify durable marker fields.
			expect(begun.marker).toEqual({
				session_id: sessionId,
				workspace_id: WORKSPACE_ID,
				created_at: createdAt,
				lineage_id: lineageId,
				ref_name: refName,
				harness_home_ref: harnessHomeRef,
				spillover_prefix: spilloverPrefix,
				dep_cache_key: depCacheKey,
				dep_cache_prefix: depCachePrefix,
				requested_at: clockMs,
				runtime_json: null,
				stop_turn: 1,
				terminated_webhook: null,
			})
			expect(controller.store.getDeletionMarker()).toEqual(begun.marker)

			// Immediately after erase: snapshot is null, ALL live tables are empty, and the outbox holds only
			// the debit of the model call that was running.
			expect(await Effect.runPromise(controller.getSnapshot())).toBeNull()
			expect(
				db
					.prepare(
						"SELECT kind, json_extract(payload_json, '$.requestId') AS request_id FROM tenant_outbox",
					)
					.all(),
			).toEqual([{ kind: "usage_settlement", request_id: "req_1" }])
			for (const table of [
				"session_meta",
				"events",
				"runs",
				"steps",
				"pending_inputs",
				"session_details",
				"tool_confirmations",
				"session_outputs",
				"session_model_requests",
				"session_idempotency",
			]) {
				expect(countRows(db, table), `table ${table} must be empty`).toBe(0)
			}

			// Cleanup alarm MUST be armed, and outbox/recovery alarms MUST be cancelled.
			expect(scheduledAlarmAt).toBe(clockMs)
			const alarmRows = db.prepare("SELECT job_id, kind, max_attempts FROM alarm_jobs").all()
			expect(alarmRows).toEqual([
				{
					job_id: DELETION_CLEANUP_JOB_ID,
					kind: DELETION_CLEANUP_JOB_KIND,
					max_attempts: 0,
				},
			])

			// Nothing downstream has run yet (simulating crash before driveDeletionCleanup).
			expect(repoDeleteCalls).toEqual([])
			expect(discardedWorkspaces).toEqual([])
			expect(
				(await Effect.runPromise(tenantMem.service.directory.lookupSessionDirectory(sessionId)))
					?.workspace_id,
			).toBe(WORKSPACE_ID)
			expect(r2.objects.has(depCacheKey)).toBe(true)

			// Fire SessionDO alarm with ZERO incoming HTTP requests.
			await controller.fireAlarm(clockMs)
			expect(r2.listCalls).toBe(1)
			expect(controller.store.getDeletionMarker()).not.toBeNull()
			for (let i = 0; i < 10 && scheduledAlarmAt !== null; i++) {
				expect(countRows(db, "alarm_jobs")).toBe(1)
				const before = r2.listCalls
				controller = restart()
				clockMs = scheduledAlarmAt
				await controller.fireAlarm(clockMs)
				expect(r2.listCalls - before).toBeLessThanOrEqual(2)
			}

			// 1. TenantDO listing marked DELETED and directory removed.
			const listed = await Effect.runPromise(
				tenantMem.service.forTenant(WORKSPACE_ID).pageListingRows(
					{
						kind: "session",
						workspace_id: WORKSPACE_ID,
						agent_id: null,
						order: "asc",
						include_archived: true,
					},
					undefined,
					100,
				),
			)
			expect(listed.map((row) => row.id)).toEqual([])
			expect(
				await Effect.runPromise(tenantMem.service.directory.lookupSessionDirectory(sessionId)),
			).toBeNull()

			// 2. RepoLineageDO deleted both target refs and GC'd unreachable data while keeping sibling ref.
			expect(repoDeleteCalls).toEqual([{ lineageId, refs: [refName, harnessHomeRef] }])
			expect(await Effect.runPromise(repoStub.getRef(refName))).toBeNull()
			expect(await Effect.runPromise(repoStub.getRef(harnessHomeRef))).toBeNull()
			expect(await Effect.runPromise(repoStub.getRef(siblingRef))).not.toBeNull()

			// 3. Optional workspace teardown invoked.
			expect(discardedWorkspaces).toEqual([sessionId])

			// 4. All multi-page spillover keys + exact dep-cache key + dep-cache prefix deleted.
			expect(r2.listCalls).toBeGreaterThanOrEqual(3)
			expect(r2.maxInFlight).toBeLessThanOrEqual(6)
			for (const key of r2.objects.keys()) {
				expect(key.startsWith(spilloverPrefix)).toBe(false)
				expect(key).not.toBe(depCacheKey)
				expect(key.startsWith(depCachePrefix)).toBe(false)
			}

			// 5. Sibling session and other dependency-cache R2 objects MUST remain intact.
			expect(r2.objects.has(siblingDepKey)).toBe(true)
			expect(r2.objects.has(siblingDepExtra)).toBe(true)
			expect(r2.objects.has(siblingSpillover)).toBe(true)
			expect(r2.objects.has(otherDepCacheKey)).toBe(true)

			// 6. Final wipe cleared marker, alarm_jobs, and platform alarm.
			expect(controller.store.getDeletionMarker()).toBeNull()
			expect(countRows(db, "session_deletion")).toBe(0)
			expect(countRows(db, "alarm_jobs")).toBe(0)
			expect(scheduledAlarmAt).toBeNull()
			expect(deleteAlarmCalls).toBeGreaterThanOrEqual(1)
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	})

	it("retries durably across transient TenantDO, RepoLineageDO, and R2 failures until all steps succeed", async () => {
		const db = new DatabaseSync(":memory:")
		const sql = makeNodeDoSql(db)
		let clockMs = 1_700_200_000_000
		let scheduledAlarmAt: number | null = null

		let failTenant = true
		let failRepo = true
		let failR2 = true

		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)

		const flakyTenants: TenantClientService = {
			...tenantMem.service,
			forTenant: (tenantId) => {
				const inner = tenantMem.service.forTenant(tenantId)
				return {
					...inner,
					recordListingRows: (rows, mounts) =>
						Effect.suspend(() => {
							if (failTenant) {
								return Effect.die(new Error("TenantDO transient failure"))
							}
							return inner.recordListingRows(rows, mounts)
						}),
				}
			},
		}

		const flakyRepos: RepoClientService = {
			forLineage: (lineageId) => {
				const inner = repoMem.service.forLineage(lineageId)
				return {
					...inner,
					deleteRefsAndGc: (refs) =>
						Effect.suspend(() => {
							if (failRepo) {
								return Effect.die(new Error("RepoLineageDO transient failure"))
							}
							return inner.deleteRefsAndGc(refs)
						}),
				}
			},
		}

		const r2 = makeFakeR2Port({
			pageSize: 2,
			failDeleteOnCall: () => (failR2 ? "R2 delete transient failure" : null),
		})

		const controller = makeSessionObjectController({
			sql,
			alarmPlatform: {
				setAlarm: (atMs) => {
					scheduledAlarmAt = atMs
				},
				deleteAlarm: () => {
					scheduledAlarmAt = null
				},
			},
			now: () => clockMs,
			spillover: r2.port,
			tenants: flakyTenants,
			repos: flakyRepos,
		})

		const sessionId = "sesn_retry_01"
		const lineageId = "lin_retry_01"
		const refName = "refs/heads/main"
		const harnessHomeRef = `refs/harness-home/${sessionId}`

		try {
			await Effect.runPromise(
				controller.init({
					sessionId,
					tenantId: WORKSPACE_ID,
					agentId: "agnt_1",
					agentVersion: 1,
					environmentId: "env_1",
					harness: "pi",
					model: "openai/gpt-4o-mini",
					lineageId,
					refName,
					harnessHomeRef,
				}),
			)
			const createdAt = controller.store.getMeta().createdAt
			await Effect.runPromise(
				tenantMem.service.forTenant(WORKSPACE_ID).recordListingRows(
					[
						{
							kind: "session",
							id: sessionId,
							workspace_id: WORKSPACE_ID,
							created_at: createdAt,
							agent_id: "agnt_1",
							status: 0,
							resource_created_at: null,
							resource_name_search: null,
							resource_name_version: null,
							session_agent_version: 1,
							session_title_search: null,
							file_name_search: null,
							file_session_id: null,
							deployment_id: null,
							run_trigger: null,
							run_has_error: null,
							run_status: null,
							session_status: "idle",
							session_status_seq: createdAt,
							session_requires_action: 0,
						},
					],
					[],
				),
			)
			await Effect.runPromise(
				tenantMem.service.directory.registerSessionDirectory({
					session_id: sessionId,
					workspace_id: WORKSPACE_ID,
					agent_id: "agnt_1",
					environment_id: "env_1",
				}),
			)

			const repoStub = repoMem.service.forLineage(lineageId)
			await Effect.runPromise(repoStub.init(WORKSPACE_ID, lineageId))
			await Effect.runPromise(
				repoStub.applyFileChanges({
					refName,
					author: "agent",
					message: "init",
					writes: [{ path: "a.txt", bytes: encodeUtf8("hello") }],
				}),
			)

			const spillKey = `${sessionSpilloverPrefix(WORKSPACE_ID, sessionId)}evt_1.json`
			const depKey = sessionDepCacheArchiveKey(WORKSPACE_ID, sessionId)
			r2.objects.set(spillKey, encodeUtf8("spill"))
			r2.objects.set(depKey, encodeUtf8("dep"))

			await Effect.runPromise(controller.beginDeletion({ workspaceId: WORKSPACE_ID }))
			expect(scheduledAlarmAt).toBe(clockMs)

			// Attempt 1: TenantDO fails -> marker and retry alarm stay persisted.
			await controller.fireAlarm(clockMs)
			expect(controller.store.getDeletionMarker()).not.toBeNull()
			expect(scheduledAlarmAt).not.toBeNull()
			expect(scheduledAlarmAt!).toBeGreaterThan(clockMs)
			expect(r2.objects.has(spillKey)).toBe(true)

			// Attempt 2: TenantDO recovers, RepoLineageDO fails -> marker and retry alarm stay persisted.
			failTenant = false
			clockMs = scheduledAlarmAt!
			await controller.fireAlarm(clockMs)
			expect(controller.store.getDeletionMarker()).not.toBeNull()
			expect(scheduledAlarmAt).not.toBeNull()
			expect(scheduledAlarmAt!).toBeGreaterThan(clockMs)
			expect(r2.objects.has(spillKey)).toBe(true)

			// Attempt 3: RepoLineageDO recovers, R2 delete fails -> marker and retry alarm stay persisted.
			failRepo = false
			clockMs = scheduledAlarmAt!
			await controller.fireAlarm(clockMs)
			expect(controller.store.getDeletionMarker()).not.toBeNull()
			expect(scheduledAlarmAt).not.toBeNull()
			expect(scheduledAlarmAt!).toBeGreaterThan(clockMs)
			expect(r2.objects.has(spillKey)).toBe(true)

			// Attempt 4: R2 recovers -> all remaining cleanup completes, marker + alarm are wiped.
			failR2 = false
			clockMs = scheduledAlarmAt!
			await controller.fireAlarm(clockMs)

			expect(controller.store.getDeletionMarker()).toBeNull()
			expect(countRows(db, "session_deletion")).toBe(0)
			expect(countRows(db, "alarm_jobs")).toBe(0)
			expect(scheduledAlarmAt).toBeNull()
			expect(r2.objects.has(spillKey)).toBe(false)
			expect(r2.objects.has(depKey)).toBe(false)
			expect(await Effect.runPromise(repoStub.getRef(refName))).toBeNull()
			expect(
				await Effect.runPromise(tenantMem.service.directory.lookupSessionDirectory(sessionId)),
			).toBeNull()
			const remainingListed = await Effect.runPromise(
				tenantMem.service.forTenant(WORKSPACE_ID).pageListingRows(
					{
						kind: "session",
						workspace_id: WORKSPACE_ID,
						agent_id: null,
						order: "asc",
						include_archived: true,
					},
					undefined,
					100,
				),
			)
			expect(remainingListed).toEqual([])
		} finally {
			db.close()
			tenantMem.close()
			repoMem.close()
		}
	})

	it("SessionRunner.deleteSession records durable marker before cleanup, deletes spillover/dep-cache/refs/tenant, and leaves no dangling session_details row", async () => {
		const clockMs = 1_700_300_000_000
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const discarded: Array<string> = []
		const sessionMem = makeSessionClientMemory(() => clockMs, {
			tenants: tenantMem.service,
			repos: repoMem.service,
			teardown: {
				interrupt: () => Effect.void,
				eraseSession: ({ session_id }) =>
					Effect.sync(() => {
						discarded.push(session_id)
					}),
				discardWorkspace: ({ session_id }) =>
					Effect.sync(() => {
						discarded.push(session_id)
					}),
			},
		})

		const observedOrder: Array<string> = []
		const spySessionClient: SessionClientService = {
			forSession: (sessionId) => {
				const inner = sessionMem.service.forSession(sessionId)
				return {
					...inner,
					beginDeletion: (input) =>
						inner.beginDeletion(input).pipe(
							Effect.tap((res) =>
								Effect.sync(() => {
									observedOrder.push(`beginDeletion:${res.status}`)
									const marker = sessionMem.storeFor(sessionId).getDeletionMarker()
									expect(marker).not.toBeNull()
								}),
							),
						),
					driveDeletionCleanup: () =>
						Effect.suspend(() => {
							observedOrder.push("driveDeletionCleanup:before")
							expect(sessionMem.storeFor(sessionId).getDeletionMarker()).not.toBeNull()
							return inner.driveDeletionCleanup().pipe(
								Effect.tap((cleaned) =>
									Effect.sync(() => {
										observedOrder.push(`driveDeletionCleanup:${cleaned}`)
									}),
								),
							)
						}),
				}
			},
		}

		const sessionId = SessionId.make("sesn_e2e_1")
		const siblingSessionId = "sesn_e2e_12"
		const harness = makeStubHarness()

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const scope = yield* Scope.make()
					const layer = SessionRunnerLive.pipe(
						Layer.provide([
							Layer.succeed(SessionClient, spySessionClient),
							tenantMem.layer,
							repoMem.layer,
							SessionEventBusRemoteLive.pipe(
								Layer.provide(Layer.succeed(SessionClient, spySessionClient)),
							),
							Layer.succeed(Harness, harness),
						]),
					)
					const services = yield* Layer.buildWithScope(layer, scope)
					const runner = yield* SessionRunner.pipe(Effect.provide(services))
					try {
						yield* runner.openSession({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							agent_id: "agnt_1",
							agent_version: 1,
							environment_id: "env_1",
							harness: "pi",
							agent_default_model_spend_limit_micro_usd: null,
							model: "openai/gpt-4o-mini",
							title: "Delete E2E",
							metadata_json: "{}",
							resources: [],
							mcp_server_credentials: [],
							machine_credentials: [],
							vault_ids: [],
						})

						const meta = sessionMem.storeFor(sessionId).getMeta()
						// Spill an oversized event into R2.
						const spilled = yield* sessionMem.service.forSession(sessionId).appendEvent({
							eventId: "evt_e2e_big",
							turn: 1,
							type: "agent.tool_result",
							payload: { output: "z".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 1024) },
						})
						expect(spilled.spilloverR2Key).not.toBeNull()
						expect(sessionMem.spilloverObjects.has(spilled.spilloverR2Key!)).toBe(true)

						// Seed dep-cache + sibling keys in R2.
						const depKey = sessionDepCacheArchiveKey(WORKSPACE_ID, sessionId)
						const depExtra = `${sessionDepCachePrefix(WORKSPACE_ID, sessionId)}part`
						const siblingDepKey = sessionDepCacheArchiveKey(WORKSPACE_ID, siblingSessionId)
						sessionMem.spilloverObjects.set(depKey, encodeUtf8("dep-archive"))
						sessionMem.spilloverObjects.set(depExtra, encodeUtf8("dep-part"))
						sessionMem.spilloverObjects.set(siblingDepKey, encodeUtf8("sibling-keep"))

						// Seed repo refs in RepoLineageDO.
						const repoStub = repoMem.service.forLineage(meta.lineageId)
						yield* repoStub.init(WORKSPACE_ID, meta.lineageId)
						yield* repoStub.applyFileChanges({
							refName: meta.refName,
							author: "agent",
							message: "work",
							writes: [{ path: "file.txt", bytes: encodeUtf8("content") }],
						})
						yield* repoStub.applyFileChanges({
							refName: meta.harnessHomeRef,
							author: "agent",
							message: "home",
							writes: [{ path: "state.json", bytes: encodeUtf8("{}") }],
						})

						// Delete via SessionRunner.
						const deleted = yield* runner.deleteSession(sessionId, WORKSPACE_ID)
						expect(deleted).toBe(true)

						// Marker was persisted BEFORE driveDeletionCleanup ran.
						expect(observedOrder).toEqual([
							"beginDeletion:started",
							"driveDeletionCleanup:before",
							"driveDeletionCleanup:true",
						])

						// Snapshot is null and NO dangling session_details row exists.
						expect(yield* runner.getSession(sessionId, WORKSPACE_ID)).toBeNull()
						expect(sessionMem.storeFor(sessionId).getDeletionMarker()).toBeNull()
						expect(sessionMem.storeFor(sessionId).getDetails().deleted).toBe(false)
						const detailsCount = sessionMem
							.dbFor(sessionId)
							.prepare("SELECT COUNT(*) AS c FROM session_details")
							.get() as { readonly c: number }
						expect(detailsCount.c).toBe(0)

						// Spillover + dep-cache cleaned; sibling dep-cache intact.
						expect(sessionMem.spilloverObjects.has(spilled.spilloverR2Key!)).toBe(false)
						expect(sessionMem.spilloverObjects.has(depKey)).toBe(false)
						expect(sessionMem.spilloverObjects.has(depExtra)).toBe(false)
						expect(sessionMem.spilloverObjects.has(siblingDepKey)).toBe(true)

						// Repo refs deleted.
						expect(yield* repoStub.getRef(meta.refName)).toBeNull()
						expect(yield* repoStub.getRef(meta.harnessHomeRef)).toBeNull()

						// Tenant listing & directory cleaned.
						expect(yield* tenantMem.service.directory.lookupSessionDirectory(sessionId)).toBeNull()
						const listed = yield* tenantMem.service.forTenant(WORKSPACE_ID).pageListingRows(
							{
								kind: "session",
								workspace_id: WORKSPACE_ID,
								agent_id: null,
								order: "asc",
								include_archived: true,
							},
							undefined,
							100,
						)
						expect(listed).toEqual([])
						expect(discarded).toContain(sessionId)

						// Repeating deleteSession is cleanly idempotent (returns false).
						expect(yield* runner.deleteSession(sessionId, WORKSPACE_ID)).toBe(false)
					} finally {
						yield* Scope.close(scope, Exit.void)
					}
				}),
			)
		} finally {
			sessionMem.close()
			tenantMem.close()
			repoMem.close()
		}
	})

	it.each([
		"machine_usage",
		"time_usage",
		"run_summary",
		"from_the_next_release",
		"usage_settlement",
	])("keeps %s after the stuck alert alongside an exhausted export", (kind) => {
		const memory = makeSessionClientMemory()
		try {
			const store = memory.storeFor("sesn_pending")
			const sql = makeNodeDoSql(memory.dbFor("sesn_pending"))
			const queue = (name: string) => {
				sql.exec(
					"INSERT INTO tenant_outbox (kind,payload_json,queued_at,attempts,next_attempt_at) VALUES (?, '{}',0,12,0)",
					name,
				)
			}
			queue("trace_export")
			expect(store.blocksErasure()).toBe(false)
			expect(store.deletionComplete()).toBe(true)
			queue(kind)
			expect(store.blocksErasure()).toBe(true)
			expect(store.deletionComplete()).toBe(false)
		} finally {
			memory.close()
		}
	})

	it("lets a session go once its eval settlement was tried, and not before", () => {
		const memory = makeSessionClientMemory()
		try {
			const store = memory.storeFor("sesn_eval")
			const sql = makeNodeDoSql(memory.dbFor("sesn_eval"))
			sql.exec(
				"INSERT INTO tenant_outbox (kind,payload_json,queued_at,attempts,next_attempt_at) VALUES ('eval_settlement','{}',0,0,0)",
			)
			expect(store.blocksErasure()).toBe(true)
			sql.exec("UPDATE tenant_outbox SET attempts = 1")
			expect(store.blocksErasure()).toBe(false)
		} finally {
			memory.close()
		}
	})

	it.each([1, 11, 12, 13])(
		"retains settlement through %i refusals, restart and a lost acknowledgement",
		async (refused) => {
			let clockMs = 1_700_400_000_000
			const tenantMem = makeTenantClientMemory(() => clockMs)
			const repoMem = makeRepoClientMemory(() => clockMs)
			const ids: Array<string> = []
			const unstable: TenantClientService = {
				...tenantMem.service,
				forTenant: (workspaceId) => {
					const inner = tenantMem.service.forTenant(workspaceId)
					return {
						...inner,
						recordUsageSettlement: (entry) => {
							ids.push(entry.id)
							if (ids.length <= refused) {
								return Effect.die(new Error("The workspace is unavailable."))
							}
							const write = inner.recordUsageSettlement(entry)
							return ids.length === refused + 1
								? Effect.andThen(write, Effect.die(new Error("Lost acknowledgement")))
								: write
						},
					}
				},
			}
			const sessionMem = makeSessionClientMemory(() => clockMs, {
				tenants: unstable,
				repos: repoMem.service,
				teardown: {
					interrupt: () => Effect.void,
					eraseSession: () => Effect.void,
					discardWorkspace: () => Effect.void,
				},
			})
			const sessionId = SessionId.make("sesn_usage_1")
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const scope = yield* Scope.make()
						const services = yield* Layer.buildWithScope(
							SessionRunnerLive.pipe(
								Layer.provide([
									sessionMem.layer,
									tenantMem.layer,
									repoMem.layer,
									SessionEventBusRemoteLive.pipe(Layer.provide(sessionMem.layer)),
									Layer.succeed(Harness, makeStubHarness()),
								]),
							),
							scope,
						)
						const runner = yield* SessionRunner.pipe(Effect.provide(services))
						try {
							yield* runner.openSession({
								session_id: sessionId,
								workspace_id: WORKSPACE_ID,
								agent_id: "agnt_1",
								agent_version: 1,
								environment_id: "env_1",
								harness: "pi",
								agent_default_model_spend_limit_micro_usd: null,
								model: "openai/gpt-4o-mini",
								title: "Usage before delete",
								metadata_json: "{}",
								resources: [],
								mcp_server_credentials: [],
								machine_credentials: [],
								vault_ids: [],
							})
							sessionMem.storeFor(sessionId).enqueueUsageSettlement({
								requestId: "req_last",
								model: "openai/gpt-4o-mini",
								inputTokens: 10,
								outputTokens: 5,
								costMicroUsd: 42,
								settledAt: clockMs,
							})
							expect(yield* runner.deleteSession(sessionId, WORKSPACE_ID)).toBe(true)
							const sql = makeNodeDoSql(sessionMem.dbFor(sessionId))
							const restart = () =>
								makeSessionObjectController({
									sql,
									alarmPlatform: { setAlarm: () => {} },
									now: () => clockMs,
									tenants: unstable,
									repos: repoMem.service,
								})
							for (let attempt = 1; attempt <= refused + 1; attempt += 1) {
								const fresh = restart()
								expect(fresh.store.getDeletionMarker()).not.toBeNull()
								expect(fresh.store.countPendingOutbox()).toBe(1)
								expect(ids).toHaveLength(attempt)
								clockMs += 3_600_001
								if (attempt === refused + 1) {
									sql.exec(
										"INSERT INTO tenant_outbox (kind,payload_json,queued_at,attempts,next_attempt_at) VALUES ('trace_export','{}',?,12,?)",
										clockMs,
										clockMs + 1000,
									)
								}
								const result = yield* Effect.exit(fresh.driveDeletionCleanup())
								expect(Exit.isSuccess(result)).toBe(attempt === refused + 1)
							}
							expect(new Set(ids)).toEqual(new Set(["req_last"]))
							expect(ids).toHaveLength(refused + 2)
							const ledger = yield* tenantMem.service
								.forTenant(WORKSPACE_ID)
								.listUsageLedgerRows({ workspace_id: WORKSPACE_ID, session_id: sessionId })
							expect(ledger.totals).toMatchObject({
								requests: 1,
								input_tokens: 10,
								output_tokens: 5,
								cost_micro_usd: 42,
							})
							expect(sessionMem.storeFor(sessionId).getDeletionMarker()).toBeNull()
						} finally {
							yield* Scope.close(scope, Exit.void)
						}
					}),
				)
			} finally {
				sessionMem.close()
				tenantMem.close()
				repoMem.close()
			}
		},
	)

	const SUMMARY = `${CONTEXT_CHANGE_REQUEST_PREFIX}cut`
	it.each([
		{ cost: "its price", arrives: true, status: "settled", priced: true },
		{ cost: "no price", arrives: true, status: "settled", priced: false, most: 70 },
		{ cost: "nothing sent", arrives: true, status: "failed", priced: true },
		{ cost: "no answer", arrives: false, status: "settled", priced: false },
		{
			cost: "its price, for a compact",
			arrives: true,
			status: "settled",
			priced: true,
			cut: SUMMARY,
		},
		{
			cost: "no answer for an hour",
			arrives: false,
			status: "settled",
			priced: false,
			openFor: 3_600_000,
		},
	] as const)(
		"records a model call that was running when its session was deleted: $cost",
		async ({ arrives, status, priced, cut = "req_cut", openFor = 0, most = 0 }) => {
			let clockMs = 1_700_400_000_000
			const tenantMem = makeTenantClientMemory(() => clockMs)
			const reports: Array<readonly [string, unknown]> = []
			const automations = makeAutomationClientMemory(() => clockMs)
			const db = new DatabaseSync(":memory:")
			const sql = makeNodeDoSql(db)
			const controller = () =>
				makeSessionObjectController({
					sql,
					alarmPlatform: { setAlarm: () => {} },
					now: () => clockMs,
					tenants: tenantMem.service,
					automations: {
						...automations.service,
						forRun: (runId) => ({
							...automations.service.forRun(runId),
							reportBudgetSpend: (report) =>
								Effect.sync(() => {
									reports.push([runId, report])
									return { standing: "within" as const }
								}),
						}),
					},
				})
			const id = SessionId.make("sesn_cut_call")
			const settle = (from: ReturnType<typeof controller>) =>
				from.settleModelUsage({
					session_id: id,
					request_id: cut,
					cost: priced
						? { type: "catalog_estimate", micro_usd: 42 }
						: { type: "unknown", micro_usd: null },
					usage_known: priced,
					input_tokens: 10,
					output_tokens: 5,
					cache_creation_input_tokens: 0,
					cache_creation_5m_input_tokens: 0,
					cache_creation_1h_input_tokens: 0,
					cache_read_input_tokens: 0,
					...(status === "failed" ? { close_unadmitted: true } : {}),
				})
			try {
				await Effect.runPromise(
					Effect.gen(function* () {
						const session = controller()
						session.store.initSession({
							sessionId: id,
							tenantId: WORKSPACE_ID,
							agentId: "agnt_1",
							agentVersion: 1,
							environmentId: "env_1",
							harness: "pi",
							model: "openai/gpt-4o-mini",
						})
						session.store.patchDetails({ system_context_json: '{"budget_run_id":"wrun_payer"}' })
						const request =
							"INSERT INTO session_model_requests (request_id,turn,provider,model,status,cost_micro_usd,started_at,reserved_micro_usd) VALUES (?,1,'openai','gpt-4o-mini',?,?,?,?)"
						sql.exec(request, "req_done", "settled", 100, clockMs, 0)
						sql.exec(request, cut, "started", 0, clockMs - openFor, most)

						yield* session.beginDeletion({ workspaceId: WORKSPACE_ID })
						expect(session.store.getSnapshot()).toBeNull()
						expect(countRows(db, "events")).toBe(0)
						expect(countRows(db, "session_model_requests")).toBe(0)
						expect(yield* session.driveDeletionCleanup()).toBe(false)

						const ledger = Effect.map(
							tenantMem.service
								.forTenant(WORKSPACE_ID)
								.listUsageLedgerRows({ workspace_id: WORKSPACE_ID, session_id: id }),
							({ totals }) => totals,
						)
						const restarted = controller()
						if (arrives) {
							clockMs += 60_000
							expect(yield* settle(restarted)).toMatchObject({ ok: true })
							if (status === "settled") {
								expect(yield* settle(restarted)).toMatchObject({ ok: true })
							}
						} else {
							clockMs += 14 * 60_000
							expect(yield* restarted.driveDeletionCleanup()).toBe(false)
							expect(yield* ledger).toMatchObject({ requests: 0 })
							clockMs += 60_000
						}
						yield* Effect.promise(() => restarted.fireAlarm(clockMs))
						expect(yield* restarted.driveDeletionCleanup()).toBe(true)
						expect(restarted.store.getDeletionMarker()).toBeNull()
						expect(yield* ledger).toMatchObject({
							requests: status === "failed" ? 0 : 1,
							cost_micro_usd: priced && status === "settled" ? 42 : 0,
						})
						expect(reports).toEqual(
							status === "failed"
								? []
								: [
										[
											"wrun_payer",
											{
												payer_id: `${id}/${cut === SUMMARY ? "context" : 1}`,
												turn: cut === SUMMARY ? 2 : 1,
												spent_micro_usd: (cut === SUMMARY ? 0 : 100) + (priced ? 42 : 0),
												unpriced_requests: priced ? 0 : 1,
												unpriced_micro_usd: priced ? 0 : most === 0 ? null : most,
											},
										],
									],
						)
					}),
				)
			} finally {
				db.close()
				tenantMem.close()
				automations.close()
			}
		},
	)

	it("SessionRunner.deleteSession succeeds when immediate cleanup hits a transient RepoLineageDO failure and alarm completes cleanup", async () => {
		let clockMs = 1_700_400_000_000
		let failRepo = true
		const tenantMem = makeTenantClientMemory(() => clockMs)
		const repoMem = makeRepoClientMemory(() => clockMs)
		const flakyRepos: RepoClientService = {
			forLineage: (lineageId) => {
				const inner = repoMem.service.forLineage(lineageId)
				return {
					...inner,
					deleteRefsAndGc: (refs) =>
						Effect.suspend(() =>
							failRepo
								? Effect.die(new Error("RepoLineageDO temporarily unavailable"))
								: inner.deleteRefsAndGc(refs),
						),
				}
			},
		}
		const sessionMem = makeSessionClientMemory(() => clockMs, {
			tenants: tenantMem.service,
			repos: flakyRepos,
		})
		const sessionId = SessionId.make("sesn_e2e_retry_1")
		const harness = makeStubHarness()

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const scope = yield* Scope.make()
					const layer = SessionRunnerLive.pipe(
						Layer.provide([
							sessionMem.layer,
							tenantMem.layer,
							Layer.succeed(RepoClient, flakyRepos),
							SessionEventBusRemoteLive.pipe(Layer.provide(sessionMem.layer)),
							Layer.succeed(Harness, harness),
						]),
					)
					const services = yield* Layer.buildWithScope(layer, scope)
					const runner = yield* SessionRunner.pipe(Effect.provide(services))
					try {
						yield* runner.openSession({
							session_id: sessionId,
							workspace_id: WORKSPACE_ID,
							agent_id: "agnt_1",
							agent_version: 1,
							environment_id: "env_1",
							harness: "pi",
							agent_default_model_spend_limit_micro_usd: null,
							model: "openai/gpt-4o-mini",
							title: "Retry E2E",
							metadata_json: "{}",
							resources: [],
							mcp_server_credentials: [],
							machine_credentials: [],
							vault_ids: [],
						})
						const meta = sessionMem.storeFor(sessionId).getMeta()
						const depKey = sessionDepCacheArchiveKey(WORKSPACE_ID, sessionId)
						sessionMem.spilloverObjects.set(depKey, encodeUtf8("dep-archive"))
						const repoStub = repoMem.service.forLineage(meta.lineageId)
						yield* repoStub.init(WORKSPACE_ID, meta.lineageId)
						yield* repoStub.applyFileChanges({
							refName: meta.refName,
							author: "agent",
							message: "work",
							writes: [{ path: "a.txt", bytes: encodeUtf8("data") }],
						})

						// Immediate best-effort driveDeletionCleanup fails on RepoLineageDO,
						// yet deleteSession succeeds with durable marker & alarm still armed!
						expect(yield* runner.deleteSession(sessionId, WORKSPACE_ID)).toBe(true)
						expect(yield* runner.getSession(sessionId, WORKSPACE_ID)).toBeNull()
						expect(sessionMem.storeFor(sessionId).getDeletionMarker()).not.toBeNull()
						expect(sessionMem.scheduledAlarms.has(sessionId)).toBe(true)
						expect(sessionMem.spilloverObjects.has(depKey)).toBe(true)

						// Once RepoLineageDO recovers, firing SessionDO's alarm completes everything.
						failRepo = false
						const dueAt = sessionMem.scheduledAlarms.get(sessionId)!
						clockMs = Math.max(clockMs, dueAt)
						yield* Effect.promise(() => sessionMem.controllerFor(sessionId).fireAlarm(clockMs))

						expect(sessionMem.storeFor(sessionId).getDeletionMarker()).toBeNull()
						expect(sessionMem.scheduledAlarms.has(sessionId)).toBe(false)
						expect(sessionMem.spilloverObjects.has(depKey)).toBe(false)
						expect(yield* repoStub.getRef(meta.refName)).toBeNull()
					} finally {
						yield* Scope.close(scope, Exit.void)
					}
				}),
			)
		} finally {
			sessionMem.close()
			tenantMem.close()
			repoMem.close()
		}
	})
})

it.each([
	["does not answer", Effect.never],
	["fails", Effect.die(new Error("Workspace unavailable"))],
])(
	"erases a session when its workspace %s",
	async (_name, answer) => {
		const tenants = makeTenantClientMemory()
		const sessions = makeSessionClientMemory(undefined, {
			tenants: {
				...tenants.service,
				forTenant: (workspace) => ({
					...tenants.service.forTenant(workspace),
					recordUsageSettlement: () => answer,
				}),
			},
		})
		try {
			const session = sessions.controllerFor("sesn_undelivered")
			session.store.initSession({
				sessionId: "sesn_undelivered",
				tenantId: WORKSPACE_ID,
				agentId: "agnt_a",
				agentVersion: 1,
				environmentId: "env_a",
				harness: "pi",
				model: "openai/gpt-4o-mini",
			})
			session.store.enqueueUsageSettlement({
				requestId: "req_1",
				model: "openai/gpt-4o-mini",
				inputTokens: 10,
				outputTokens: 5,
				costMicroUsd: 42,
				settledAt: Date.now(),
			})
			const begun = await Effect.runPromise(
				session.beginDeletion({ workspaceId: WORKSPACE_ID }).pipe(Effect.timeout("10 seconds")),
			)
			expect(begun.status).toBe("started")
			expect(session.store.getSnapshot()).toBeNull()
			expect(session.store.countPendingOutbox()).toBe(1)
		} finally {
			sessions.close()
			tenants.close()
		}
	},
	20_000,
)

it("finishes archiving a follow-up after losing the first durable reply", async () => {
	const tenants = makeTenantClientMemory()
	const workflows = makeAutomationClientMemory(undefined, { tenants: tenants.service })
	const owner = "sesn_parent"
	const id = "auto_owned"
	const automation = workflows.service.forAutomation(id)
	let calls = 0
	let lose = true
	let now = 1_700_500_000_000
	const sessions = makeSessionClientMemory(() => now, {
		tenants: tenants.service,
		automations: {
			...workflows.service,
			forAutomation: (key) => {
				const stub = workflows.service.forAutomation(
					key.startsWith("auto_stale") ? "auto_missing" : key,
				)
				return {
					...stub,
					archive: (patch) =>
						stub.archive(patch).pipe(
							Effect.tap(() => {
								calls++
								if (lose) {
									lose = false
									return Effect.die(new Error("Lost reply"))
								}
								return Effect.void
							}),
						),
				}
			},
		},
	})
	try {
		const session = sessions.controllerFor(owner)
		session.store.initSession({
			sessionId: owner,
			tenantId: WORKSPACE_ID,
			agentId: "agnt_a",
			agentVersion: 1,
			environmentId: "env_a",
			harness: "pi",
			model: "openai/gpt-4o-mini",
		})
		await Effect.runPromise(
			Effect.gen(function* () {
				const config = yield* automation.upsertConfig({
					automationId: id,
					tenantId: WORKSPACE_ID,
					name: "Bound",
					graphJson: "{}",
					status: "active",
				})
				yield* automation.patchDetails({ parent_session_id: owner, archived_at: 123 })
				const last = workflows.service.forAutomation("auto_z")
				yield* last.upsertConfig({ ...config, automationId: "auto_z" })
				yield* last.patchDetails({ parent_session_id: owner })
				yield* tenants.service.forTenant(WORKSPACE_ID).recordListingRows(
					[
						id,
						"other",
						"legacy_unbound",
						...Array.from({ length: 201 }, (_, i) => "auto_stale" + String(i)),
						"auto_z",
					].map((key) =>
						makeAutomationListingRow({
							id: key,
							workspace_id: WORKSPACE_ID,
							created_at: config.createdAt,
							name: config.name,
							revision: 1,
							agent_id: null,
							status: 0,
							parent_session_id:
								key === "other" ? "sesn_other" : key === "legacy_unbound" ? null : owner,
						}),
					),
					[],
				)
				for (let i = 0; i < 201; i++) {
					session.store.enqueueUsageSettlement({
						requestId: "req_" + String(i),
						model: "openai/gpt-4o-mini",
						inputTokens: 10,
						outputTokens: 5,
						costMicroUsd: 42,
						settledAt: now,
					})
				}
				yield* session.beginDeletion({ workspaceId: WORKSPACE_ID })
				expect(Exit.isFailure(yield* Effect.exit(session.driveDeletionCleanup()))).toBe(true)
				expect(yield* session.driveDeletionCleanup()).toBe(false)
				for (let i = 0; i < 10 && session.store.getDeletionMarker() !== null; i++) {
					const before = calls
					const pending = session.store.countPendingOutbox()
					yield* Effect.promise(() => session.fireAlarm(++now))
					expect(pending - session.store.countPendingOutbox()).toBeLessThanOrEqual(100)
					expect(calls - before).toBeLessThanOrEqual(32)
				}
				expect(calls).toBe(203)
				const ledger = yield* tenants.service
					.forTenant(WORKSPACE_ID)
					.listUsageLedgerRows({ workspace_id: WORKSPACE_ID, session_id: owner })
				expect(ledger.totals.requests).toBe(201)
				expect(session.store.getDeletionMarker()).toBeNull()
				expect((yield* automation.admitRun({ runId: "after" })).admitted).toBe(false)
				expect((yield* automation.getConfig())?.status).toBe("archived")
				expect((yield* automation.getDetails()).archived_at).toBe(123)
				expect((yield* last.getConfig())?.status).toBe("archived")
			}),
		)
	} finally {
		sessions.close()
		workflows.close()
		tenants.close()
	}
})
