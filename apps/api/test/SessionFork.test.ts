import { artifactsOf, SessionId } from "@checkfu/domain/Session"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import type { TranscriptContext } from "@earendil-works/pi-ai"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import { describe, expect, it } from "vitest"
import { makeApiHandler } from "../src/Http/Router.ts"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import type { RepoClientService } from "../src/Repo/RepoClient.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import type { SessionClientService } from "../src/Session/SessionClient.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import type { SessionSnapshot } from "../src/Session/SessionStore.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { decodeSessionResourcesJson } from "../src/Session/SessionSnapshotCodec.ts"
import { SessionEventBusRemoteLive } from "../src/Session/SessionEventBus.ts"
import { SessionRunner, SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import {
	MAX_EVENT_PAGE_LIMIT,
	MAX_INLINE_TOOL_RESULT_BYTES,
	sessionSpilloverPrefix,
} from "../src/Session/SessionStore.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import {
	AUTH_HEADERS,
	createIdleSession,
	extractSystemText,
	makeAssistantReply,
	makePiDurableTestLayer,
	readSseUntil,
	sendAndSettle,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const WORKSPACE_ID = WorkspaceId.make("wksp_fork_test")
const decoder = new TextDecoder()

describe("Session fork spillover isolation, idempotency, pagination, and atomicity", () => {
	it("copies R2 spillover objects into the fork prefix so deleting the source keeps fork spillover readable", async () => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Reply", 8, 4),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const agentRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Fork Spillover Agent", model: "claude-sonnet-4-6" },
					})
					expect(agentRes.status).toBe(201)
					const agent = (yield* Effect.promise(() => agentRes.json())) as { readonly id: string }

					const sessRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, title: "Source With Spillover" },
					})
					expect(sessRes.status).toBe(201)
					const source = (yield* Effect.promise(() => sessRes.json())) as { readonly id: string }

					// Spill a >128 KiB event directly into the source session's R2 spillover prefix.
					const sourceStore = world.sessionClient.storeFor(source.id)
					const sourceMeta = sourceStore.getMeta()
					const largeText = "S".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 4096)
					const spilled = yield* Effect.promise(() =>
						sourceStore.appendEvent({
							eventId: "evt_spilled_1",
							turn: 1,
							type: "agent.tool_result",
							payload: { tool_use_id: "tu_big", output: largeText },
						}),
					)
					expect(spilled.spilloverR2Key).toBe(
						`${sessionSpilloverPrefix(sourceMeta.tenantId, source.id)}evt_spilled_1.json`,
					)
					expect(world.sessionClient.spilloverObjects.has(spilled.spilloverR2Key!)).toBe(true)

					// Fork via HTTP.
					const forkRes = yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${source.id}/fork`,
						headers: AUTH_HEADERS,
						body: { title: "Forked Copy" },
					})
					expect(forkRes.status).toBe(201)
					const forked = (yield* Effect.promise(() => forkRes.json())) as {
						readonly id: string
						readonly turn: number
					}
					expect(forked.turn).toBe(1)

					// Assert fork's spillover key lives under the fork's own R2 prefix in BOTH column and JSON stub.
					const forkEvents = world.sessionClient.storeFor(forked.id).listEvents({ limit: 50 }).data
					expect(forkEvents).toHaveLength(1)
					const forkSpilled = forkEvents[0]!
					const expectedForkKey = `${sessionSpilloverPrefix(sourceMeta.tenantId, forked.id)}evt_spilled_1.json`
					expect(forkSpilled.spilloverR2Key).toBe(expectedForkKey)
					const stubJson = JSON.parse(forkSpilled.payloadJson) as {
						readonly spilled: boolean
						readonly spillover_r2_key: string
					}
					expect(stubJson.spilled).toBe(true)
					expect(stubJson.spillover_r2_key).toBe(expectedForkKey)
					expect(world.sessionClient.spilloverObjects.has(expectedForkKey)).toBe(true)

					// Delete the source session -> source spillover disappears, fork spillover remains intact & readable!
					const delRes = yield* sendRequest(fetch, {
						method: "DELETE",
						path: `/v1/sessions/${source.id}`,
						headers: AUTH_HEADERS,
					})
					expect(delRes.status).toBe(200)
					expect(world.sessionClient.spilloverObjects.has(spilled.spilloverR2Key!)).toBe(false)
					const survivingBytes = world.sessionClient.spilloverObjects.get(expectedForkKey)
					expect(survivingBytes).toBeDefined()
					expect(JSON.parse(decoder.decode(survivingBytes))).toEqual({
						tool_use_id: "tu_big",
						output: largeText,
					})
				}).pipe(Effect.provide(world.layer), Effect.scoped),
			)
		} finally {
			await world.closeAll()
		}
	})

	it("enforces fork Idempotency-Key fingerprint (409 on conflict) and never clobbers a progressed fork on retry", async () => {
		const world = makePiDurableTestLayer(async (model) =>
			makeAssistantReply(model, null, "Reply", 8, 4),
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch } = yield* makeApiHandler
					const agentRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/agents",
						headers: AUTH_HEADERS,
						body: { name: "Fork Idem Agent", model: "claude-sonnet-4-6" },
					})
					expect(agentRes.status).toBe(201)
					const agent = (yield* Effect.promise(() => agentRes.json())) as { readonly id: string }

					const sessRes = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
						body: { agent: agent.id, title: "Source" },
					})
					expect(sessRes.status).toBe(201)
					const source = (yield* Effect.promise(() => sessRes.json())) as { readonly id: string }

					// Seed source session with turn 1 event + repo commit.
					const sourceStore = world.sessionClient.storeFor(source.id)
					const sourceMeta = sourceStore.getMeta()
					const repoStub = world.repoClient.service.forLineage(sourceMeta.lineageId)
					yield* repoStub.init(sourceMeta.tenantId, sourceMeta.lineageId)
					const committed = yield* repoStub.applyFileChanges({
						refName: sourceMeta.refName,
						author: "agent",
						message: "turn 1",
						writes: [{ path: "a.txt", bytes: new TextEncoder().encode("v1") }],
					})
					yield* Effect.promise(() =>
						sourceStore.appendEvent({
							eventId: "evt_turn1",
							turn: 1,
							type: "agent.message",
							payload: { type: "agent.message", content: [{ type: "text", text: "turn 1" }] },
							commitId: committed.commit.commitId,
						}),
					)

					// 1. Fork with Idempotency-Key: k1.
					const forkRes1 = yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${source.id}/fork`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "k1" },
						body: { title: "Initial Fork Title" },
					})
					expect(forkRes1.status).toBe(201)
					const forked1 = (yield* Effect.promise(() => forkRes1.json())) as {
						readonly id: string
						readonly title: string | null
						readonly turn: number
					}
					expect(forked1.title).toBe("Initial Fork Title")
					expect(forked1.turn).toBe(1)

					// 2. Advance the fork to turn 2 with a new headCommitId and updated title.
					const forkStore = world.sessionClient.storeFor(forked1.id)
					expect(forkStore.getState().headCommitId).toBe(committed.commit.commitId)
					forkStore.applyAction({ type: "start_turn", runId: "run_fork_t2" })
					yield* Effect.promise(() =>
						forkStore.recordStep({
							runId: "run_fork_t2",
							turn: 2,
							kind: "model_step",
							commitId: "commit_fork_turn_2",
							payload: { ok: true },
						}),
					)
					forkStore.applyAction({ type: "complete_turn", stopReason: "end_turn" })
					forkStore.patchDetails({ title: "Progressed Fork Title" })
					expect(forkStore.getState().turn).toBe(2)
					expect(forkStore.getState().headCommitId).toBe("commit_fork_turn_2")

					// 3. Retry fork with SAME Idempotency-Key: k1 and SAME payload -> returns progressed fork WITHOUT clobbering!
					const forkRetry = yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${source.id}/fork`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "k1" },
						body: { title: "Initial Fork Title" },
					})
					expect(forkRetry.status).toBe(201)
					const retried = (yield* Effect.promise(() => forkRetry.json())) as {
						readonly id: string
						readonly title: string | null
						readonly turn: number
					}
					expect(retried.id).toBe(forked1.id)
					expect(retried.turn).toBe(2)
					expect(retried.title).toBe("Progressed Fork Title")
					expect(forkStore.getState().headCommitId).toBe("commit_fork_turn_2")
					expect(forkStore.getState().turn).toBe(2)

					// 4. Retry fork with SAME Idempotency-Key: k1 and DIFFERENT title -> 409 Conflict!
					const forkConflict = yield* sendRequest(fetch, {
						method: "POST",
						path: `/v1/sessions/${source.id}/fork`,
						headers: { ...AUTH_HEADERS, "idempotency-key": "k1" },
						body: { title: "Different Fork Title" },
					})
					expect(forkConflict.status).toBe(409)
					expect(forkStore.getDetails().title).toBe("Progressed Fork Title")
					expect(forkStore.getState().headCommitId).toBe("commit_fork_turn_2")

					// 5. Reusing k1 on POST /v1/sessions (different endpoint) also returns 409 Conflict!
					const createConflict = yield* sendRequest(fetch, {
						method: "POST",
						path: "/v1/sessions",
						headers: { ...AUTH_HEADERS, "idempotency-key": "k1" },
						body: { agent: agent.id, title: "Should Conflict" },
					})
					expect(createConflict.status).toBe(409)
					expect(forkStore.getDetails().title).toBe("Progressed Fork Title")
				}).pipe(Effect.provide(world.layer), Effect.scoped),
			)
		} finally {
			await world.closeAll()
		}
	})

	it("propagates forkRef failures without publishing, and paginates >200 events before publishing accurate post-import turn", async () => {
		const tenantMem = makeTenantClientMemory()
		const repoMem = makeRepoClientMemory()
		const exportPageSizes: Array<number> = []
		let eventsBeforePublish = -1
		let failForkRef = true
		let lostInit = true
		let loseImport = true
		let losePublish = true
		let publications = 0

		const spySessionClient: SessionClientService = {
			forSession: (sessionId) => {
				const base = sessionMem.service.forSession(sessionId)
				return {
					...base,
					getSnapshot: () =>
						sessionId === "sess_unreadable"
							? Effect.die(new Error("Read failed"))
							: base.getSnapshot(),
					importForkEvents: (events, head, opts) =>
						base.importForkEvents(events, head, opts).pipe(
							Effect.tap(() => {
								if (sessionId === "sess_incomplete" && loseImport) {
									loseImport = false
									return Effect.die(new Error("Lost chunk reply"))
								}
								return Effect.void
							}),
						),
					finishPublish: () =>
						base.finishPublish().pipe(
							Effect.tap(() => {
								if (sessionId === "sess_published" && losePublish) {
									losePublish = false
									return Effect.die(new Error("Lost publication reply"))
								}
								return Effect.void
							}),
						),
					init: (input) =>
						base.init(input).pipe(
							Effect.tap(() => {
								if (sessionId === "sess_retry" && input.pendingFork && lostInit) {
									lostInit = false
									return Effect.die(new Error("Lost fork initialization reply"))
								}
								return Effect.void
							}),
						),
					exportForkSnapshot: (atSeq, opts) =>
						base.exportForkSnapshot(atSeq, opts).pipe(
							Effect.tap((page) =>
								Effect.sync(() => {
									exportPageSizes.push(page.events.length)
								}),
							),
						),
				}
			},
		}

		const spyRepoClient: RepoClientService = {
			forLineage: (lineageId) => {
				const base = repoMem.service.forLineage(lineageId)
				return {
					...base,
					forkRef: (input) =>
						failForkRef ? Effect.die(new Error("RepoLineageDO forkRef boom")) : base.forkRef(input),
				}
			},
		}

		const spyTenantService = {
			...tenantMem.service,
			forTenant: (tenantId: string) => {
				const base = tenantMem.service.forTenant(tenantId)
				return {
					...base,
					recordListingRows: (
						rows: Parameters<typeof base.recordListingRows>[0],
						mounts: Parameters<typeof base.recordListingRows>[1],
					) =>
						Effect.suspend(() => {
							for (const row of rows) {
								if (["sess_retry", "sess_incomplete", "sess_published"].includes(row.id)) {
									publications += 1
								}
								if (row.id === "sess_fork_big") {
									eventsBeforePublish = sessionMem.storeFor(row.id).getLatestSeq()
								}
							}
							return base.recordListingRows(rows, mounts)
						}),
				}
			},
		}
		// The session object lists itself, so it must see the same spying tenant client.
		const sessionMem = makeSessionClientMemory(Date.now, {
			tenants: spyTenantService,
			repos: repoMem.service,
		})

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const scope = yield* Scope.make()
					const layer = SessionRunnerLive.pipe(
						Layer.provide([
							Layer.succeed(SessionClient, spySessionClient),
							Layer.succeed(RepoClient, spyRepoClient),
							Layer.succeed(
								(yield* Effect.promise(() => import("../src/Tenant/TenantClient.ts"))).TenantClient,
								spyTenantService,
							),
							SessionEventBusRemoteLive.pipe(
								Layer.provide(Layer.succeed(SessionClient, spySessionClient)),
							),
						]),
					)
					const services = yield* Layer.buildWithScope(layer, scope)
					const runner = yield* SessionRunner.pipe(Effect.provide(services))
					try {
						const sourceId = SessionId.make("sess_src_paginated")
						yield* runner.openSession({
							session_id: sourceId,
							workspace_id: WORKSPACE_ID,
							agent_id: "agnt_1",
							agent_version: 1,
							environment_id: "env_1",
							harness: "pi",
							agent_default_model_spend_limit_micro_usd: null,
							model: "openai/gpt-4o-mini",
							title: "Long Source",
							metadata_json: "{}",
							resources: [],
							mcp_server_credentials: [],
							machine_credentials: [],
							vault_ids: [],
						})

						const sourceStore = sessionMem.storeFor(sourceId)
						const repoStub = repoMem.service.forLineage(sourceStore.getMeta().lineageId)
						yield* repoStub.init(WORKSPACE_ID, sourceStore.getMeta().lineageId)
						const committed = yield* repoStub.applyFileChanges({
							refName: sourceStore.getMeta().refName,
							author: "agent",
							message: "seed commit",
							writes: [{ path: "doc.txt", bytes: new TextEncoder().encode("hello") }],
						})

						// Seed 260 events (> MAX_EVENT_PAGE_LIMIT = 200) across turns 1..3.
						for (let i = 1; i <= 260; i += 1) {
							const turn = i <= 100 ? 1 : i <= 200 ? 2 : 3
							yield* Effect.promise(() =>
								sourceStore.appendEvent({
									eventId: `evt_p_${i}`,
									turn,
									type: "agent.step",
									payload: { index: i },
									commitId: i === 250 ? committed.commit.commitId : null,
								}),
							)
						}

						// 1. Failing forkRef must fail cleanly and NOT publish a broken fork!
						const failedForkId = SessionId.make("sess_fork_broken")
						const failedExit = yield* Effect.exit(
							runner.forkSession({
								source_session_id: sourceId,
								new_session_id: failedForkId,
								workspace_id: WORKSPACE_ID,
								title: "Broken Fork",
							}),
						)
						expect(Exit.isFailure(failedExit)).toBe(true)
						expect(yield* runner.getSession(failedForkId, WORKSPACE_ID)).toBeNull()
						expect(
							yield* tenantMem.service.directory.lookupSessionDirectory(failedForkId),
						).toBeNull()

						// 2. Successful fork paginates <=200 per chunk, imports BEFORE TenantDO publish, and returns accurate turn!
						failForkRef = false
						exportPageSizes.length = 0
						const okForkId = SessionId.make("sess_fork_big")
						const result = yield* runner.forkSession({
							source_session_id: sourceId,
							new_session_id: okForkId,
							workspace_id: WORKSPACE_ID,
							title: "Paginated Fork",
						})
						expect(result.status).toBe("ok")
						if (result.status !== "ok") {
							throw new Error("Expected ok fork result")
						}
						expect(result.session.turn).toBe(3)
						expect(sessionMem.storeFor(okForkId).getState().headCommitId).toBe(
							committed.commit.commitId,
						)
						expect(sessionMem.storeFor(okForkId).getLatestSeq()).toBe(260)
						// Exported in bounded chunks (200 + 60), never > MAX_EVENT_PAGE_LIMIT.
						expect(exportPageSizes.length).toBeGreaterThanOrEqual(2)
						for (const size of exportPageSizes) {
							expect(size).toBeLessThanOrEqual(MAX_EVENT_PAGE_LIMIT)
						}
						// All 260 events were ALREADY imported BEFORE TenantDO listing publication!
						expect(eventsBeforePublish).toBe(260)
						const target = SessionId.make("sess_retry")
						const input = {
							source_session_id: sourceId,
							new_session_id: target,
							workspace_id: WORKSPACE_ID,
							idempotency: { key_hash: "create:fork-key", fingerprint: "fork-fingerprint" },
						}
						expect(Exit.isFailure(yield* Effect.exit(runner.forkSession(input)))).toBe(true)
						sessionMem.restart(target)
						const changed = {
							...input,
							idempotency: { ...input.idempotency, fingerprint: "other" },
						}
						expect((yield* runner.forkSession(changed)).status).toBe("conflict")
						const retries = yield* Effect.all(
							[runner.forkSession(input), runner.forkSession(input)],
							{ concurrency: 2 },
						)
						expect(retries.map((r) => r.status)).toEqual(["ok", "ok"])
						expect((yield* runner.forkSession(input)).status).toBe("ok")
						expect(publications).toBe(1)
						const rows = sessionMem
							.dbFor(target)
							.prepare("SELECT event_id FROM events ORDER BY seq")
							.all()
						expect(rows.map((row) => row.event_id)).toEqual(
							Array.from({ length: 260 }, (_, i) => "evt_p_" + (i + 1)),
						)
						expect(yield* sessionMem.controllerFor(target).abandonFork()).toBe(false)
						const progressed = sessionMem.storeFor(target)

						yield* Effect.promise(() =>
							progressed.appendEvent({ type: "agent.step", turn: 4, eventId: "new", payload: {} }),
						)
						progressed.pruneIdempotency(progressed.getMeta().createdAt + 2 * 86_400_000)
						expect((yield* runner.forkSession(input)).status).toBe("ok")
						expect(progressed.getLatestSeq()).toBe(261)
						for (const id of ["sess_incomplete", "sess_published"]) {
							const new_session_id = SessionId.make(id)
							const retry = { ...input, new_session_id }
							expect(Exit.isFailure(yield* Effect.exit(runner.forkSession(retry)))).toBe(true)
							sessionMem.restart(id)
							expect((yield* runner.forkSession(retry)).status).toBe("ok")
							expect(sessionMem.storeFor(id).getLatestSeq()).toBe(260)
						}
						expect(publications).toBe(3)
						const unreadable = SessionId.make("sess_unreadable")
						expect(
							Exit.isFailure(
								yield* Effect.exit(runner.forkSession({ ...input, new_session_id: unreadable })),
							),
						).toBe(true)
						expect(sessionMem.storeFor(unreadable).getSnapshot()).toBeNull()
						const legacyId = SessionId.make("sess_unbound")
						const legacy = sessionMem.controllerFor(legacyId)
						yield* legacy.init({
							...sourceStore.getMeta(),
							sessionId: legacyId,
							parentSessionId: sourceId,
							pendingFork: true,
						})
						const legacyInput = { ...input, new_session_id: legacyId }
						for (let i = 0; i < 2; i++) {
							expect((yield* runner.forkSession(legacyInput)).status).toBe("conflict")
						}
						expect(
							yield* legacy.claimIdempotency({ ...input.idempotency, result_json: "{}" }),
						).toEqual({ status: "claimed" })
						expect((yield* runner.forkSession(legacyInput)).status).toBe("ok")
						expect(legacy.store.getLatestSeq()).toBe(260)
						const unrelated = { ...input, new_session_id: okForkId }
						for (let i = 0; i < 2; i++) {
							expect((yield* runner.forkSession(unrelated)).status).toBe("conflict")
						}
						expect(
							sessionMem
								.dbFor(okForkId)
								.prepare("SELECT * FROM session_idempotency WHERE key_hash='create:fork-key'")
								.all(),
						).toEqual([])
					} finally {
						yield* Scope.close(scope, Exit.void)
					}
				}),
			)
		} finally {
			sessionMem.close()
			repoMem.close()
			tenantMem.close()
		}
	})
})

const shown = (context: TranscriptContext): ReadonlyArray<string> =>
	context.messages.flatMap((message) =>
		message.role === "user" || message.role === "assistant"
			? [
					`${message.role}: ${
						typeof message.content === "string"
							? message.content
							: message.content.map((part) => (part.type === "text" ? part.text : "")).join("")
					}`,
				]
			: [],
	)

interface ForkedSession {
	readonly id: string
	readonly turn: number
	readonly runtime?: { readonly model: { readonly id: string } }
	readonly resources?: ReadonlyArray<object>
}

const systemContext = (context: TranscriptContext): ReadonlyArray<string> =>
	context.messages.flatMap((message) =>
		message.role === "system" && typeof message.content === "string" ? [message.content] : [],
	)

describe("Session fork conversation", () => {
	const world = (options?: Parameters<typeof makePiDurableTestLayer>[1]) => {
		const contexts: Array<ReadonlyArray<string>> = []
		const systems: Array<ReadonlyArray<string>> = []
		const made = makePiDurableTestLayer((model, context) => {
			const lines = shown(context)
			contexts.push(lines)
			systems.push(systemContext(context))
			return Promise.resolve(
				makeAssistantReply(model, null, `Reply to ${lines.at(-1)?.slice("user: ".length)}`, 1, 1),
			)
		}, options)
		return { ...made, contexts, systems }
	}
	const calls = Effect.gen(function* () {
		const { fetch } = yield* makeApiHandler
		const post = (path: string, body: unknown) =>
			sendRequest(fetch, { method: "POST", path, headers: AUTH_HEADERS, body })
		return {
			fetch,
			post,
			system: (sessionId: string, texts: ReadonlyArray<string>) =>
				Effect.map(
					post(`/v1/sessions/${sessionId}/events`, {
						events: [
							{ type: "system.message", content: texts.map((text) => ({ type: "text", text })) },
						],
					}),
					(res) => res.status,
				),
			lastSeq: (sessionId: string) =>
				Effect.gen(function* () {
					const res = yield* sendRequest(fetch, {
						method: "GET",
						path: `/v1/sessions/${sessionId}/events?limit=100`,
						headers: AUTH_HEADERS,
					})
					const page = (yield* Effect.promise(() => res.json())) as {
						readonly data: ReadonlyArray<{ readonly seq: number }>
					}
					return page.data.at(-1)?.seq ?? 0
				}),
			fork: (sessionId: string, body: { readonly at_seq?: number } = {}) =>
				Effect.gen(function* () {
					const res = yield* post(`/v1/sessions/${sessionId}/fork`, body)
					if (res.status !== 201) {
						return yield* Effect.die(new Error(`Fork answered ${res.status}`))
					}
					return (yield* Effect.promise(() => res.json())) as ForkedSession
				}),
		}
	})

	it("replays past an archived source and closes only on the fork's own archive", async () => {
		const { layer, closeAll } = world()
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, post, fork, lastSeq } = yield* calls
					const stream = (id: string, after: number) =>
						sendRequest(fetch, {
							method: "GET",
							path: `/v1/sessions/${id}/events/stream?after=${after}`,
							headers: AUTH_HEADERS,
						})
					const archive = (id: string) => post(`/v1/sessions/${id}/archive`, {})
					const source = yield* createIdleSession(fetch)
					yield* sendAndSettle(fetch, source.id, ["From the parent"], 1)
					const before = yield* lastSeq(source.id)
					expect((yield* archive(source.id)).status).toBe(200)
					const child = yield* fork(source.id)
					expect(child).toMatchObject({ status: "idle", archived_at: null })
					yield* sendAndSettle(fetch, child.id, ["From the fork"], 2)
					const end = yield* lastSeq(child.id)
					const listed = yield* sendRequest(fetch, {
						method: "GET",
						path: `/v1/sessions/${child.id}/events?limit=100`,
						headers: AUTH_HEADERS,
					})
					const { data } = yield* Effect.promise(
						async () =>
							(await listed.json()) as { data: Array<{ seq: number; id: string; type: string }> },
					)
					expect(
						data
							.filter((row) => row.seq > before)
							.slice(0, 2)
							.map((row) => row.type),
					).toEqual(["session.status_terminated", "session.archived"])
					for (const after of [0, before]) {
						const res = yield* stream(child.id, after)
						const frames = yield* Effect.promise(() =>
							readSseUntil(res, (row) => row.seq === end),
						).pipe(Effect.timeout("5 seconds"))
						expect(frames.map((frame) => frame.data.id)).toEqual(
							data
								.filter(
									(row) =>
										row.seq > after &&
										row.type !== "session.status_terminated" &&
										row.type !== "session.archived",
								)
								.map((row) => row.id),
						)
					}
					const nested = yield* fork(child.id)
					const live = yield* stream(nested.id, before)
					const reading = readSseUntil(live, (event) => event.type === "session.archived")
					yield* sendAndSettle(fetch, nested.id, ["Live in a fork"], 3)
					expect((yield* archive(nested.id)).status).toBe(200)
					const replay = yield* Effect.promise(() => reading).pipe(Effect.timeout("5 seconds"))
					expect(replay.filter((row) => row.event === "agent.message")).toHaveLength(2)
					expect(replay.slice(-2).map((row) => row.event)).toEqual([
						"session.status_terminated",
						"session.archived",
					])
					const head = yield* lastSeq(nested.id)
					expect(replay.at(-1)?.id).toBe(String(head))
					expect((yield* stream(nested.id, head)).status).toBe(204)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("ends the archived source's pending question as interrupted in the fork", async () => {
		const { layer, closeAll } = makePiDurableTestLayer(
			(model) =>
				Promise.resolve({
					...makeAssistantReply(model, null, "", 1, 1),
					content: [
						{
							type: "toolCall",
							id: "ask-1",
							name: "ask_user",
							arguments: {
								question: "Which?",
								options: [
									{ label: "A", value: "a" },
									{ label: "B", value: "b" },
								],
							},
						},
					],
					stopReason: "toolUse",
				}),
			{ mcpTools: [] },
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, post, fork, lastSeq } = yield* calls
					const source = yield* createIdleSession(fetch, undefined, {
						tools: [{ type: "agent_toolset", configs: [{ name: "ask_user", enabled: true }] }],
					})
					const sent = yield* post(`/v1/sessions/${source.id}/events`, {
						events: [{ type: "user.message", content: [{ type: "text", text: "Ask me." }] }],
					})
					expect(sent.status).toBe(200)
					const res = yield* sendRequest(fetch, {
						method: "GET",
						path: `/v1/sessions/${source.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					const seen = yield* Effect.promise(() =>
						readSseUntil(res, (row) => row.type === "session.status_idle"),
					).pipe(Effect.timeout("5 seconds"))
					expect(seen.at(-1)?.data).toMatchObject({ stop_reason: { type: "requires_action" } })
					const before = yield* lastSeq(source.id)
					expect((yield* post(`/v1/sessions/${source.id}/archive`, {})).status).toBe(200)
					const child = yield* fork(source.id)
					expect(child).toMatchObject({ status: "idle", archived_at: null })
					expect((yield* post(`/v1/sessions/${child.id}/archive`, {})).status).toBe(200)
					const replay = yield* sendRequest(fetch, {
						method: "GET",
						path: `/v1/sessions/${child.id}/events/stream`,
						headers: AUTH_HEADERS,
					})
					const frames = yield* Effect.promise(() =>
						readSseUntil(replay, (row) => row.type === "session.archived"),
					).pipe(Effect.timeout("5 seconds"))
					const waiting = frames.find((frame) => frame.event === "agent.custom_tool_use")
					expect(waiting).toBeDefined()
					expect(frames.find((frame) => frame.data.seq === before + 1)?.data).toMatchObject({
						type: "session.status_idle",
						turn: 1,
						stop_reason: { type: "interrupted" },
						cancelled_event_ids: [waiting?.data.id],
					})
					expect(frames.filter((frame) => frame.event === "session.archived")).toHaveLength(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
	it("forks, replays, lists and edits a session that holds 16 metadata pairs", async () => {
		const { layer, closeAll } = world()
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, post, fork, lastSeq } = yield* calls
					interface Read {
						readonly id: string
						readonly metadata: Readonly<Record<string, string>>
					}
					const json = <A>(res: Response) => Effect.promise(async () => (await res.json()) as A)
					const pairs = Object.fromEntries(Array.from({ length: 16 }, (_, i) => [`k${i}`, "v"]))
					const source = yield* createIdleSession(fetch)
					expect((yield* post(`/v1/sessions/${source.id}`, { metadata: pairs })).status).toBe(200)
					yield* sendAndSettle(fetch, source.id, ["The river is the Tay"], 1)

					const latest = yield* fork(source.id)
					const earlier = yield* fork(source.id, { at_seq: yield* lastSeq(source.id) })
					const answer = yield* post(`/v1/sessions/${source.id}/replay`, { turn: 1 })
					expect(answer.status).toBe(201)
					const replay = yield* json<Read>(answer)

					const res = yield* sendRequest(fetch, {
						method: "GET",
						path: "/v1/sessions",
						headers: AUTH_HEADERS,
					})
					expect(res.status).toBe(200)
					const { data } = yield* json<{ readonly data: ReadonlyArray<Read> }>(res)
					const metadata = Object.fromEntries(data.map((session) => [session.id, session.metadata]))
					expect(metadata).toEqual({
						[source.id]: pairs,
						[latest.id]: { ...pairs, forked_from_session_id: source.id },
						[earlier.id]: {
							...pairs,
							forked_from_session_id: source.id,
							forked_at_seq: expect.any(String),
						},
						[replay.id]: { ...pairs, replay_of_session_id: source.id, replay_of_turn: "1" },
					})

					const edit = (patch: Readonly<Record<string, string | null>>) =>
						Effect.map(
							post(`/v1/sessions/${latest.id}`, { metadata: patch }),
							({ status }) => status,
						)
					expect(yield* edit({ k0: "changed" })).toBe(200)
					expect(yield* edit({ one_more: "v" })).toBe(400)
					expect(yield* edit({ k0: null, one_more: "v" })).toBe(200)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("starts a fork's model from the conversation up to the event it was forked at", async () => {
		const { layer, closeAll, contexts } = world()
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, fork, lastSeq } = yield* calls
					const source = yield* createIdleSession(fetch)
					yield* sendAndSettle(fetch, source.id, ["The river is the Tay"], 1)
					const afterFirst = yield* lastSeq(source.id)
					yield* sendAndSettle(fetch, source.id, ["The hill is Schiehallion"], 2)

					const latest = yield* fork(source.id)
					expect(latest.turn).toBe(2)
					yield* sendAndSettle(fetch, latest.id, ["Which hill?"], 3)
					expect(contexts.at(-1)).toEqual([
						"user: The river is the Tay",
						"assistant: Reply to The river is the Tay",
						"user: The hill is Schiehallion",
						"assistant: Reply to The hill is Schiehallion",
						"user: Which hill?",
					])

					const earlier = yield* fork(source.id, { at_seq: afterFirst })
					expect(earlier.turn).toBe(1)
					yield* sendAndSettle(fetch, earlier.id, ["Which river?"], 2)
					expect(contexts.at(-1)).toEqual([
						"user: The river is the Tay",
						"assistant: Reply to The river is the Tay",
						"user: Which river?",
					])

					// A fork of a fork, cut before the first fork was taken, starts from the retained messages.
					const again = yield* fork(latest.id, { at_seq: afterFirst })
					expect(again.turn).toBe(1)
					yield* sendAndSettle(fetch, again.id, ["Which river was it?"], 2)
					expect(contexts.at(-1)).toEqual([
						"user: The river is the Tay",
						"assistant: Reply to The river is the Tay",
						"user: Which river was it?",
					])

					yield* sendAndSettle(fetch, source.id, ["And the loch?"], 3)
					expect(contexts.at(-1)).toEqual([
						"user: The river is the Tay",
						"assistant: Reply to The river is the Tay",
						"user: The hill is Schiehallion",
						"assistant: Reply to The hill is Schiehallion",
						"user: And the loch?",
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("mounts a writable artifact read-only in a fork from before the turn that last saved it", async () => {
		const { layer, closeAll, sessionClient } = world()
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, post, fork, lastSeq } = yield* calls
					const created = (response: Response) =>
						Effect.promise(() => response.json() as Promise<{ readonly id: string }>)
					const notes = yield* created(
						yield* post("/v1/artifacts", {
							name: "Notes",
							files: [{ path: "a.md", content: "a0" }],
						}),
					)
					const agent = yield* created(
						yield* post("/v1/agents", { name: "Forked", model: "claude-sonnet-4-6" }),
					)
					const source = yield* created(
						yield* post("/v1/sessions", {
							agent: agent.id,
							resources: [{ type: "artifact", artifact_id: notes.id, access: "read_write" }],
						}),
					)
					yield* sendAndSettle(fetch, source.id, ["One"], 1)
					const afterFirst = yield* lastSeq(source.id)
					yield* sendAndSettle(fetch, source.id, ["Two"], 2)
					const latest = yield* lastSeq(source.id)

					const writable = [expect.objectContaining({ access: "read_write" })]
					const readOnly = [expect.not.objectContaining({ access: "read_write" })]
					expect((yield* fork(source.id, { at_seq: afterFirst })).resources).toEqual(writable)
					const store = sessionClient.storeFor(source.id)
					for (const { id, version, manifest } of artifactsOf(
						decodeSessionResourcesJson(store.getDetails().resources_json),
					)) {
						const to = { version, manifest, older_copies: [], saved_in_turn: 2 }
						expect(store.changeMount({ type: "move", id, to })).toBeNull()
					}
					const whole = yield* fork(source.id)
					expect(whole.resources).toEqual(writable)
					expect(whole.resources?.[0]).not.toHaveProperty("saved_in_turn")
					expect((yield* fork(source.id, { at_seq: latest })).resources).toEqual(writable)
					expect((yield* fork(source.id, { at_seq: afterFirst })).resources).toEqual(readOnly)
					expect((yield* fork(whole.id, { at_seq: afterFirst })).resources).toEqual(readOnly)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("runs a fork with what it was given over its source's own, and leaves the source alone", async () => {
		const systems: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer((model, context) => {
			systems.push(extractSystemText(context))
			return Promise.resolve(makeAssistantReply(model, null, "ok", 1, 1))
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, post, lastSeq } = yield* calls
					const created = yield* post("/v1/agents", {
						name: "Forked",
						model: "claude-sonnet-4-6",
						system: "Do the work.",
						tools: [{ type: "agent_toolset" }],
					})
					const agent = (yield* Effect.promise(() => created.json())) as { readonly id: string }
					const opened = yield* post("/v1/sessions", {
						agent: { type: "agent", id: agent.id, overrides: { effort: "low" } },
						model_spend_limit_micro_usd: 900_000,
					})
					const source = (yield* Effect.promise(() => opened.json())) as ForkedSession
					yield* sendAndSettle(fetch, source.id, ["One"], 1)
					const afterFirst = yield* lastSeq(source.id)
					yield* sendAndSettle(fetch, source.id, ["Two"], 2)
					const parent = systems.at(-1)
					expect(parent).toContain("Do the work.")

					const overrides = { system: "Answer briefly.", tools: [] }
					const key = { ...AUTH_HEADERS, "idempotency-key": "fork-side" }
					const fork = (body: unknown) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(fetch, {
								method: "POST",
								path: `/v1/sessions/${source.id}/fork`,
								headers: key,
								body,
							})
							return {
								status: res.status,
								body: (yield* Effect.promise(() => res.json())) as never,
							}
						})
					const asked = { at_seq: afterFirst, overrides, model_spend_limit_micro_usd: 50_000 }
					const side = yield* fork(asked)
					expect(side.status).toBe(201)
					expect(side.body).toMatchObject({
						overrides: { effort: "low", system: "Answer briefly.", tools: [] },
						model_spend_limit_micro_usd: 50_000,
						turn: 1,
					})
					expect((yield* fork(asked)).body).toMatchObject({ id: (side.body as ForkedSession).id })
					expect((yield* fork({ ...asked, overrides: { tools: [] } })).status).toBe(409)

					yield* sendAndSettle(fetch, (side.body as ForkedSession).id, ["Quick question"], 2)
					expect(systems.at(-1)).toContain("Answer briefly.")
					expect(systems.at(-1)).not.toContain("Do the work.")

					yield* sendAndSettle(fetch, source.id, ["Three"], 3)
					expect(systems.at(-1)).toEqual(parent)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("runs a fork on the model it was given, whatever runtime its source chose", async () => {
		const models: Array<string> = []
		const { layer, closeAll } = makePiDurableTestLayer((model) => {
			models.push(model.id)
			return Promise.resolve(makeAssistantReply(model, null, "ok", 1, 1))
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, post } = yield* calls
					const source = yield* createIdleSession(fetch)
					yield* sendAndSettle(fetch, source.id, ["One"], 1)
					const chosen = yield* post(`/v1/sessions/${source.id}/runtime`, {
						model: "claude-opus-4-8",
					})
					expect(chosen.status).toBe(200)
					const res = yield* post(`/v1/sessions/${source.id}/fork`, {
						overrides: { model: "claude-haiku-4-5" },
					})
					expect(res.status).toBe(201)
					const side = (yield* Effect.promise(() => res.json())) as ForkedSession
					yield* sendAndSettle(fetch, side.id, ["Two"], 2)
					expect(models.at(-1)).toBe("claude-haiku-4-5")
					expect(
						(yield* post(`/v1/sessions/${source.id}/fork`, { overrides: { model: "nobody/none" } }))
							.status,
					).toBe(400)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("ends a turn it cut in its own log as its run says, and refuses an at_seq past the last event", async () => {
		const { layer, closeAll } = world()
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, fork, lastSeq, post } = yield* calls
					const source = yield* createIdleSession(fetch)
					yield* sendAndSettle(fetch, source.id, ["First"], 1)
					yield* sendAndSettle(fetch, source.id, ["Second"], 2)
					const read = <A>(path: string) =>
						Effect.flatMap(
							sendRequest(fetch, { method: "GET", path, headers: AUTH_HEADERS }),
							(res) => Effect.promise(() => res.json() as Promise<A>),
						)
					type Event = {
						readonly seq: number
						readonly type: string
						readonly turn?: number
						readonly stop_reason?: { readonly type: string }
					}
					const statuses = (sessionId: string) =>
						Effect.map(
							read<{ readonly data: ReadonlyArray<Event> }>(
								`/v1/sessions/${sessionId}/events?limit=100`,
							),
							({ data }) =>
								data.filter(({ type }) =>
									["session.status_running", "session.status_idle"].includes(type),
								),
						)
					const turnTwo = (yield* statuses(source.id)).filter(({ turn }) => turn === 2)
					const running = turnTwo.find(({ type }) => type === "session.status_running")
					expect(running).toBeDefined()

					const cut = yield* fork(source.id, { at_seq: (running?.seq ?? 0) + 1 })
					const last = (yield* statuses(cut.id)).at(-1)
					expect(last).toMatchObject({
						type: "session.status_idle",
						turn: 2,
						stop_reason: { type: "interrupted" },
					})
					const runs = yield* read<{
						readonly data: ReadonlyArray<{
							readonly turn: number
							readonly status: string
							readonly stop_reason: { readonly type: string } | null
						}>
					}>(`/v1/sessions/${cut.id}/runs`)
					expect(runs.data.find(({ turn }) => turn === 2)).toMatchObject({
						status: "stopped",
						stop_reason: { type: "interrupted" },
					})
					yield* sendAndSettle(fetch, cut.id, ["Third"], 3)
					expect((yield* statuses(cut.id)).at(-1)).toMatchObject({
						type: "session.status_idle",
						turn: 3,
						stop_reason: { type: "end_turn" },
					})

					const past = yield* post(`/v1/sessions/${source.id}/fork`, {
						at_seq: (yield* lastSeq(source.id)) + 1,
					})
					expect(past.status).toBe(400)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("reads its source's details after the events it was forked at", async () => {
		let source: string | undefined
		let before: SessionSnapshot | null | undefined
		const { layer, closeAll, contexts } = world({
			wrapSessionClient: (client) => ({
				forSession: (sessionId) => {
					const stub = client.forSession(sessionId)
					return sessionId !== source
						? stub
						: {
								...stub,
								getSnapshot: () =>
									before === undefined ? stub.getSnapshot() : Effect.succeed(before),
								exportForkSnapshot: (atSeq, options) => {
									before = undefined
									return stub.exportForkSnapshot(atSeq, options)
								},
							}
				},
			}),
		})
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, fork } = yield* calls
					const created = yield* createIdleSession(fetch)
					source = created.id
					yield* sendAndSettle(fetch, created.id, ["The river is the Tay"], 1)
					const afterFirst = yield* (yield* SessionClient).forSession(created.id).getSnapshot()
					yield* sendAndSettle(fetch, created.id, ["The hill is Schiehallion"], 2)

					// The fork first sees its source as it was before the second turn ended.
					before = afterFirst
					const forked = yield* fork(created.id)
					expect(forked.turn).toBe(2)
					const both = [
						"user: The river is the Tay",
						"assistant: Reply to The river is the Tay",
						"user: The hill is Schiehallion",
						"assistant: Reply to The hill is Schiehallion",
					]
					yield* sendAndSettle(fetch, forked.id, ["Which hill?"], 3)
					expect(contexts.at(-1)).toEqual([...both, "user: Which hill?"])
					yield* sendAndSettle(fetch, created.id, ["And the loch?"], 3)
					expect(contexts.at(-1)).toEqual([...both, "user: And the loch?"])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps the runtime selected for its source", async () => {
		const { layer, closeAll, contexts, requests } = world()
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, fork, post } = yield* calls
					const source = yield* createIdleSession(fetch)
					yield* sendAndSettle(fetch, source.id, ["The river is the Tay"], 1)
					expect(
						(yield* post(`/v1/sessions/${source.id}/runtime`, {
							model: "claude-sonnet-5-5",
						})).status,
					).toBe(200)
					yield* sendAndSettle(fetch, source.id, ["The hill is Schiehallion"], 2)

					const forked = yield* fork(source.id)
					expect(forked.runtime?.model.id).toBe("claude-sonnet-5-5")
					yield* sendAndSettle(fetch, forked.id, ["Which hill?"], 3)
					expect(requests.at(-1)?.modelId).toBe("claude-sonnet-5-5")
					expect(contexts.at(-1)).toEqual([
						"user: The river is the Tay",
						"assistant: Reply to The river is the Tay",
						"user: The hill is Schiehallion",
						"assistant: Reply to The hill is Schiehallion",
						"user: Which hill?",
					])
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("erases the conversation it handed to a fork that is never published", async () => {
		let publishing = true
		const { layer, closeAll, erasedConversations } = makePiDurableTestLayer(
			(model) => Promise.resolve(makeAssistantReply(model, null, "Reply", 1, 1)),
			{
				wrapSessionClient: (client) => ({
					forSession: (sessionId) => {
						const stub = client.forSession(sessionId)
						return {
							...stub,
							init: (input) =>
								publishing || input.details === undefined
									? stub.init(input)
									: Effect.die(new Error("publish lost")),
						}
					},
				}),
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, post } = yield* calls
					const source = yield* createIdleSession(fetch)
					yield* sendAndSettle(fetch, source.id, ["The river is the Tay"], 1)
					expect(
						(yield* post(`/v1/sessions/${source.id}/runtime`, {
							model: "claude-sonnet-5-5",
						})).status,
					).toBe(200)
					yield* sendAndSettle(fetch, source.id, ["The hill is Schiehallion"], 2)

					publishing = false
					expect((yield* post(`/v1/sessions/${source.id}/fork`, {})).status).toBe(500)
					expect(
						erasedConversations.filter(
							(name) => name.startsWith("session-runtime/1/") && !name.endsWith(source.id),
						),
					).toHaveLength(1)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})

	it("keeps the system messages sent before the event it was forked at", async () => {
		const { layer, closeAll, systems } = world()
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch, fork, lastSeq, system } = yield* calls
					const source = yield* createIdleSession(fetch)
					expect(yield* system(source.id, ["Answer in French", "x".repeat(15_000)])).toBe(200)
					yield* sendAndSettle(fetch, source.id, ["The river is the Tay"], 1)
					const afterFirst = yield* lastSeq(source.id)
					expect(yield* system(source.id, ["Answer briefly"])).toBe(200)
					yield* sendAndSettle(fetch, source.id, ["The hill is Schiehallion"], 2)

					const latest = yield* fork(source.id)
					yield* sendAndSettle(fetch, latest.id, ["Which hill?"], 3)
					expect(systems.at(-1)?.join("")).toContain(
						`Answer in French\n${"x".repeat(15_000)}\n\nAnswer briefly`,
					)

					const earlier = yield* fork(source.id, { at_seq: afterFirst })
					yield* sendAndSettle(fetch, earlier.id, ["Which river?"], 2)
					expect(systems.at(-1)?.join("")).toContain(`Answer in French\n${"x".repeat(15_000)}`)
					expect(systems.at(-1)?.join("")).not.toContain("Answer briefly")

					// The fork counts the system messages it kept toward the Session's limit.
					const fill = Array.from({ length: 5 }, () => "y".repeat(16_000))
					expect(yield* system(earlier.id, fill)).toBe(200)
					expect(yield* system(earlier.id, ["z".repeat(5000)])).toBe(400)
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await closeAll()
		}
	})
})
