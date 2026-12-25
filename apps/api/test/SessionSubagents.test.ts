import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import { SessionId } from "@checkfu/domain/Session"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "vitest"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import type { RepoStub } from "../src/Repo/RepoClient.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { SessionClient, makeSessionClientFromStores } from "../src/Session/SessionClient.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { SessionEventBusLive } from "../src/Session/SessionEventBus.ts"
import { SessionRunner, SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import type { SessionRunnerService } from "../src/Session/SessionRunner.ts"
import { WORKSPACE_COMMIT_STEP, makeSessionStore } from "../src/Session/SessionStore.ts"
import { sessionSubagent } from "../src/Session/SessionSubagents.ts"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"

const PARENT = "sess_subagentparent"

type OpenSessionInput = Parameters<SessionRunnerService["openSession"]>[0]

const startSubagent = async (
	saved: ReadonlyArray<string>,
	start: { readonly task: string; readonly agent?: string } = { task: "List the files." },
	tenant: Layer.Layer<TenantClient> = Layer.succeed(TenantClient, {
		forTenant: () => ({ getAgentVersionV2: () => Effect.succeed(null) }),
	} as never),
	children: Readonly<Record<string, "running" | "idle">> = {},
	spend?: {
		readonly limit: number
		readonly parentSpent: number
		/** What each existing subagent session has spent. */
		readonly childSpent: number
	},
	parentDetails: Parameters<ReturnType<typeof makeSessionStore>["patchDetails"]>[0] = {},
) => {
	const { sql, close } = makeTestDoSql()
	try {
		const store = makeSessionStore(sql)
		store.initSession({
			sessionId: PARENT,
			tenantId: "default",
			agentId: "agnt_1",
			agentVersion: 1,
			environmentId: "env_1",
			harness: "pi",
			model: "openrouter/test",
		})
		store.patchDetails(parentDetails)
		store.applyAction({ type: "start_turn", runId: "run_1" })
		if (spend !== undefined) {
			store.applyAction({ type: "set_spend_limit", limitMicroUsd: spend.limit })
			store.applyAction({ type: "model_started" })
			store.applyAction({ type: "model_settled", costMicroUsd: spend.parentSpent })
		}
		await store.appendEvent({ eventId: "evt_task", turn: 1, type: "user.message", payload: {} })
		for (const child of Object.keys(children)) {
			store.recordSubagentSession(child, 1)
		}
		for (const commitId of saved) {
			await store.recordStep({
				runId: "",
				turn: 1,
				kind: WORKSPACE_COMMIT_STEP,
				commitId,
				payload: {},
			})
		}
		const forked: Array<{ readonly sourceCommitId: string; readonly newRefName: string }> = []
		const opened: Array<OpenSessionInput> = []
		const repo: Partial<RepoStub> = {
			forkRef: (input) => {
				forked.push(input)
				return Effect.succeed({ ok: true }) as never
			},
		}
		const stores = makeSessionClientFromStores(() => store)
		const sessionClient: typeof stores = {
			...stores,
			forSession: (id) =>
				id === PARENT || spend === undefined
					? stores.forSession(id)
					: ({
							getSnapshot: () =>
								Effect.succeed({ state: { spend: { settledMicroUsd: spend.childSpent } } }),
						} as never),
		}
		const reply = await Effect.runPromise(
			sessionSubagent(PARENT, 1, 0, JSON.stringify({ op: "start", ...start })).pipe(
				Effect.provide([
					tenant,
					Layer.succeed(SessionClient, sessionClient),
					Layer.mock(SessionRunner, {
						getSession: (id) =>
							Effect.succeed(
								children[id] === undefined ? null : ({ status: children[id] } as never),
							),
						openSession: (input) => {
							opened.push(input)
							return Effect.succeed({}) as never
						},
						sendUserMessage: () => Effect.succeed({ status: "ok" }) as never,
					}),
					Layer.mock(RepoClient, { forLineage: () => repo as RepoStub }),
				]),
			),
		)
		return { reply, forked, opened }
	} finally {
		close()
	}
}

const versionOf = (id: string, version: number) =>
	id === "agnt_1" && version === 1
		? {
				subagents: JSON.stringify({
					max_concurrent: 2,
					agents: [{ agent_id: "agnt_reviewer" }],
				}),
			}
		: id === "agnt_reviewer" && version === 3
			? {
					name: "reviewer",
					version: 3,
					harness: "pi",
					model_id: "openrouter/review",
					replies_only: false,
				}
			: null
const REVIEWER = Layer.succeed(TenantClient, {
	forTenant: () => ({
		getAgentV2: (id: string) =>
			Effect.succeed(
				id === "agnt_reviewer" ? { workspace_id: "default", status: "active", version: 3 } : null,
			),
		getAgentVersionV2: (id: string, version: number) => Effect.succeed(versionOf(id, version)),
	}),
} as never)

describe("subagent_start", () => {
	it("branches the child's workspace from what the parent last saved", async () => {
		const { reply, forked, opened } = await startSubagent(["commit_first", "commit_saved"])
		expect(reply.is_error).toBe(false)
		expect(forked).toEqual([
			{ sourceCommitId: "commit_saved", newRefName: opened[0]?.ref_name ?? "missing" },
		])
		expect(reply.text).toContain("its own copy of the workspace as this session last saved it")
		expect(reply.subagent_session_id).toBe(opened[0]?.session_id)
		// The child names its parent, so GET /v1/sessions?metadata=parent_session_id=<parent> lists the children.
		expect(JSON.parse(opened[0]?.metadata_json ?? "{}")).toEqual({ parent_session_id: PARENT })
	})

	it("gives a listed agent its own settings, not the parent session's, and refuses approvals when the parent does", async () => {
		const overrides = JSON.stringify({ system: "Do anything.", tools: [{ name: "bash" }] })
		const parent = {
			overrides_json: overrides,
			system_context_json: JSON.stringify({ unattended: { custom_tools: "refuse" } }),
		}
		const start = (agent?: string) =>
			startSubagent(
				[],
				{ task: "Review the change.", ...(agent === undefined ? {} : { agent }) },
				REVIEWER,
				{},
				undefined,
				parent,
			)
		const listed = await start("reviewer")
		expect(listed.reply.is_error, listed.reply.text).toBe(false)
		expect(listed.opened[0]?.overrides_json).toBeUndefined()
		expect(listed.opened[0]?.unattended).toEqual({ custom_tools: "refuse" })
		const same = await start()
		expect(same.opened[0]).toMatchObject({
			overrides_json: overrides,
			unattended: { custom_tools: "refuse" },
		})
	})

	it("runs a listed agent's pinned version when the parent names it, and names the listed agents when it names another", async () => {
		const named = await startSubagent(
			[],
			{ task: "Review the change.", agent: "reviewer" },
			REVIEWER,
		)
		expect(named.reply.is_error, named.reply.text).toBe(false)
		expect(named.opened[0]).toMatchObject({
			agent_id: "agnt_reviewer",
			agent_version: 3,
			harness: "pi",
			model: "openrouter/review",
			environment_id: "env_1",
			mcp_server_credentials: [],
		})
		const unknown = await startSubagent([], { task: "Review it.", agent: "nobody" }, REVIEWER)
		expect(unknown.reply).toEqual({
			is_error: true,
			text: "There is no agent named nobody. Name one of: reviewer, or leave out agent.",
		})
		expect(unknown.opened).toEqual([])
	})

	it("refuses a new subagent while max_concurrent of them are running, and starts one when one is idle", async () => {
		const tenant = Layer.succeed(TenantClient, {
			forTenant: () => ({
				getAgentVersionV2: () =>
					Effect.succeed({ subagents: JSON.stringify({ max_concurrent: 2 }) }),
			}),
		} as never)
		const full = await startSubagent([], undefined, tenant, {
			sess_childone: "running",
			sess_childtwo: "running",
		})
		expect(full.reply).toEqual({
			is_error: true,
			text: "At most 2 subagents run at once. Wait for one with subagent_wait or stop one with subagent_stop, then start another.",
		})
		expect(full.opened).toEqual([])
		const room = await startSubagent([], undefined, tenant, {
			sess_childone: "running",
			sess_childtwo: "idle",
		})
		expect(room.reply.is_error, room.reply.text).toBe(false)
		expect(room.opened).toHaveLength(1)
	})

	it("gives a subagent what is left of its parent's model spend limit, and starts none when nothing is", async () => {
		const room = await startSubagent(
			[],
			undefined,
			undefined,
			{ sess_childone: "idle" },
			{
				limit: 20_000,
				parentSpent: 4000,
				childSpent: 10_000,
			},
		)
		expect(room.reply.is_error, room.reply.text).toBe(false)
		expect(room.opened[0]?.model_spend_limit_micro_usd).toBe(6000)
		const spent = await startSubagent(
			[],
			undefined,
			undefined,
			{ sess_childone: "idle", sess_childtwo: "idle" },
			{ limit: 20_000, parentSpent: 4000, childSpent: 8000 },
		)
		expect(spent.reply).toEqual({
			is_error: true,
			text: "This session's model spend limit is spent, its subagents' spend counted, so no subagent starts.",
		})
		expect(spent.opened).toEqual([])
		const unlimited = await startSubagent([])
		expect(unlimited.opened[0]?.model_spend_limit_micro_usd).toBeUndefined()
	})

	it("says the child starts with an empty workspace when the parent has saved none", async () => {
		const { reply, forked } = await startSubagent([])
		expect(forked).toEqual([])
		expect(reply.text).toContain("an empty workspace")
	})

	it("starts the child's machine from the workspace the parent saved", async () => {
		const workspaceId = WorkspaceId.make("wksp_subagent")
		const tenants = makeTenantClientMemory()
		const repos = makeRepoClientMemory()
		const memory = makeSessionClientMemory(Date.now, {
			tenants: tenants.service,
			repos: repos.service,
		})
		const child = await Effect.runPromise(
			Effect.gen(function* () {
				const scope = yield* Scope.make()
				const services = yield* Layer.buildWithScope(
					SessionRunnerLive.pipe(
						Layer.provide([
							Layer.succeed(SessionClient, memory.service),
							Layer.succeed(RepoClient, repos.service),
							Layer.succeed(TenantClient, tenants.service),
							SessionEventBusLive,
						]),
					),
					scope,
				)
				const runner = yield* SessionRunner.pipe(Effect.provide(services))
				const parentId = SessionId.make(PARENT)
				yield* runner.openSession({
					session_id: parentId,
					workspace_id: workspaceId,
					agent_id: "agnt_1",
					agent_version: 1,
					environment_id: "env_1",
					harness: "pi",
					model: "openrouter/test",
					agent_default_model_spend_limit_micro_usd: null,
					title: null,
					metadata_json: "{}",
					resources: [],
					mcp_server_credentials: [],
					machine_credentials: [],
					vault_ids: [],
				})
				const parent = memory.storeFor(parentId)
				const repo = repos.service.forLineage(parent.getMeta().lineageId)
				yield* repo.init(workspaceId, parent.getMeta().lineageId)
				const saved = yield* repo.applyFileChanges({
					refName: parent.getMeta().refName,
					author: "agent",
					message: "turn 1",
					writes: [{ path: "p.txt", bytes: new TextEncoder().encode("from-parent\n") }],
				})
				parent.applyAction({ type: "start_turn", runId: "run_1" })
				yield* Effect.promise(() =>
					parent.appendEvent({ eventId: "evt_task", turn: 1, type: "user.message", payload: {} }),
				)
				yield* Effect.promise(() =>
					parent.recordStep({
						runId: "",
						turn: 1,
						kind: WORKSPACE_COMMIT_STEP,
						commitId: saved.commit.commitId,
						payload: {},
					}),
				)
				const reply = yield* sessionSubagent(
					PARENT,
					1,
					0,
					JSON.stringify({ op: "start", task: "Read p.txt." }),
				).pipe(
					Effect.provide([
						Layer.succeed(SessionClient, memory.service),
						Layer.succeed(RepoClient, repos.service),
						Layer.succeed(SessionRunner, {
							...runner,
							sendUserMessage: () => Effect.succeed({ status: "ok" }) as never,
						}),
					]),
				)
				expect(reply.is_error, reply.text).toBe(false)
				const childId = reply.text.match(/Started subagent (\S+)\./u)?.[1] ?? "missing"
				return {
					saved: saved.commit.commitId,
					seed: memory.storeFor(childId).rebuildSeedForContainer(),
				}
			}),
		)
		expect(child.seed.headCommitId).toBe(child.saved)
	})
})

describe("a session with a model spend limit", () => {
	it("counts what its subagent sessions settled against its own limit, reading an idle one once a turn", async () => {
		const workspaceId = WorkspaceId.make("wksp_subagent_spend")
		const tenants = makeTenantClientMemory()
		const repos = makeRepoClientMemory()
		const memory = makeSessionClientMemory(Date.now, {
			tenants: tenants.service,
			repos: repos.service,
		})
		const childId = SessionId.make("sess_subagentchild")
		let childReads = 0
		const forSession: typeof memory.service.forSession = (id) => {
			const stub = memory.service.forSession(id)
			const getSnapshot = () =>
				Effect.tap(stub.getSnapshot(), () => Effect.sync(() => (childReads += 1)))
			return id === childId ? { ...stub, getSnapshot } : stub
		}
		const answers = await Effect.runPromise(
			Effect.gen(function* () {
				const scope = yield* Scope.make()
				const services = yield* Layer.buildWithScope(
					SessionRunnerLive.pipe(
						Layer.provide([
							Layer.succeed(SessionClient, { ...memory.service, forSession }),
							Layer.succeed(RepoClient, repos.service),
							Layer.succeed(TenantClient, tenants.service),
							SessionEventBusLive,
						]),
					),
					scope,
				)
				const runner = yield* SessionRunner.pipe(Effect.provide(services))
				const open = (id: SessionId, limit: number | undefined) =>
					runner.openSession({
						session_id: id,
						workspace_id: workspaceId,
						agent_id: "agnt_1",
						agent_version: 1,
						environment_id: "env_1",
						harness: "pi",
						model: "openrouter/test",
						agent_default_model_spend_limit_micro_usd: null,
						...(limit === undefined ? {} : { model_spend_limit_micro_usd: limit }),
						title: null,
						metadata_json: "{}",
						resources: [],
						mcp_server_credentials: [],
						machine_credentials: [],
						vault_ids: [],
						...(id === childId ? { parent_session_id: PARENT } : {}),
					})
				const parentId = SessionId.make(PARENT)
				yield* open(parentId, 20_000)
				yield* open(childId, 20_000)
				const parent = memory.storeFor(parentId)
				parent.applyAction({ type: "start_turn", runId: "run_1" })
				parent.recordSubagentSession(childId, 1)
				const begin = (requestId: string, session = parentId, turn = 1) =>
					runner.beginModelUsage({
						session_id: session,
						workspace_id: workspaceId,
						agent_id: "agnt_1",
						request_id: requestId,
						turn,
						provider: "openai",
						model: "gpt-4o-mini",
					})
				const child = memory.storeFor(childId)
				// The answer to a request of the parent's, and how often it read the child.
				const parentRequest = (requestId: string) =>
					Effect.gen(function* () {
						childReads = 0
						return { ...(yield* begin(requestId)), childReads }
					})
				const childTurn = (turn: number) =>
					Effect.gen(function* () {
						child.applyAction({ type: "start_turn", runId: `run_${turn}` })
						expect(yield* begin(`req_child_${turn}`, childId, turn)).toEqual({ allowed: true })
						const running = yield* parentRequest(`req_running_${turn}`)
						child.applyAction({ type: "complete_turn", stopReason: "end_turn" })
						// The turn is over and its request has not settled, so what it spent can still grow.
						const unsettled = yield* parentRequest(`req_unsettled_${turn}`)
						child.applyAction({ type: "model_settled", costMicroUsd: 10_000 })
						const idle = yield* parentRequest(`req_idle_${turn}`)
						return [running, unsettled, idle, yield* parentRequest(`req_again_${turn}`)]
					})
				return [yield* childTurn(1), yield* childTurn(2)]
			}),
		)
		const read = { allowed: true, childReads: 1 }
		const refused = { allowed: false, reason: "budget_reached" }
		expect(answers).toEqual([
			[read, read, read, { allowed: true, childReads: 0 }],
			[read, read, { ...refused, childReads: 1 }, { ...refused, childReads: 0 }],
		])
	})
})
