import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import { SessionId } from "@checkfu/domain/Session"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "vitest"
import { ObjectUpdating } from "../src/Placement.ts"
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
import { readTurnTrace } from "../src/Session/TurnTrace.ts"
import { WorkspaceModelUnset } from "../src/Workspaces/WorkspaceModels.ts"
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
	refused?: WorkspaceModelUnset,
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
		const sent: Array<Parameters<SessionRunnerService["sendUserMessage"]>[0]> = []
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
							getSettledSpend: () => Effect.succeed(spend.childSpent),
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
							return refused === undefined ? (Effect.succeed({}) as never) : Effect.fail(refused)
						},
						sendUserMessage: (input) => {
							sent.push(input)
							return Effect.succeed({ status: "ok" }) as never
						},
					}),
					Layer.mock(RepoClient, { forLineage: () => repo as RepoStub }),
				]),
			),
		)
		await store.appendEvent({
			eventId: "evt_call",
			turn: 1,
			type: "agent.tool_use",
			payload: { tool_use_id: "tu_1_0", name: "subagent_start" },
		})
		const trace = await Effect.runPromise(
			Digest.Digest.use((digest) =>
				readTurnTrace(digest, stores.forSession(PARENT), PARENT, 1),
			).pipe(Effect.provide(Digest.layerWebCrypto)),
		)
		return { reply, forked, opened, sent, trace }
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

	it("mounts an artifact read-only when the parent saved it in the turn that starts the subagent", async () => {
		const mount = {
			id: "sesrsc_1",
			type: "artifact",
			artifact_id: `art_${"1".repeat(24)}`,
			mount_path: "/mnt/artifacts/notes",
			name: "Notes",
			version: 1,
			manifest: "a".repeat(64),
			access: "read_write",
		}
		const resourcesAfter = async (saved: {
			readonly version?: number
			readonly older_copies?: ReadonlyArray<never>
			readonly saved_in_turn?: number
		}) => {
			const { opened } = await startSubagent([], undefined, undefined, undefined, undefined, {
				resources_json: JSON.stringify([{ ...mount, ...saved }]),
			})
			return opened[0]?.resources
		}
		expect(await resourcesAfter({})).toEqual([mount])
		const { access: _access, ...readOnly } = mount
		expect(await resourcesAfter({ version: 2, older_copies: [], saved_in_turn: 1 })).toEqual([
			{ ...readOnly, version: 2 },
		])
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

	it("answers why no session opened when a listed agent's version runs on a setting the workspace has not made", async () => {
		const message =
			'The agent runs on "workspace-fast", and this workspace has no default_fast_model.'
		const { reply, sent } = await startSubagent(
			[],
			{ task: "Review the change.", agent: "reviewer" },
			REVIEWER,
			{},
			undefined,
			{},
			new WorkspaceModelUnset({ message }),
		)
		expect(reply).toEqual({ is_error: true, text: message })
		expect(sent).toEqual([])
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

	it("puts the child's turn under its own call in the parent's trace", async () => {
		const { sent, trace } = await startSubagent([])
		const call = trace?.resourceSpans[0]?.scopeSpans[0]?.spans.find(
			({ name }) => name === "execute_tool subagent_start",
		)
		expect(call).toBeDefined()
		expect(sent.map(({ traceparent }) => traceparent)).toEqual([
			`00-${call?.traceId}-${call?.spanId}-01`,
		])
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
				const ask = (request: Readonly<Record<string, string>>) =>
					sessionSubagent(PARENT, 1, 0, JSON.stringify(request)).pipe(
						Effect.provide([
							Layer.succeed(SessionClient, memory.service),
							Layer.succeed(RepoClient, repos.service),
							Layer.succeed(SessionRunner, {
								...runner,
								sendUserMessage: () => Effect.succeed({ status: "ok" }) as never,
							}),
						]),
					)
				const reply = yield* ask({ op: "start", task: "Read p.txt." })
				expect(reply.is_error, reply.text).toBe(false)
				const childId = reply.text.match(/Started subagent (\S+)\./u)?.[1] ?? "missing"
				// The files of a subagent are read from its own ref, and of no other session.
				const files = yield* ask({ op: "merge", subagent_id: childId })
				expect(files).toEqual({
					text: "",
					is_error: false,
					workspace: { subagent_id: childId, ref_name: `refs/heads/subagent/${childId}` },
				})
				expect(yield* ask({ op: "diff", subagent_id: PARENT })).toMatchObject({ is_error: true })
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
	it("counts what its subagent sessions settled against its own limit, reading only their spend", async () => {
		const workspaceId = WorkspaceId.make("wksp_subagent_spend")
		const tenants = makeTenantClientMemory()
		const repos = makeRepoClientMemory()
		const memory = makeSessionClientMemory(Date.now, {
			tenants: tenants.service,
			repos: repos.service,
		})
		const childId = SessionId.make("sess_subagentchild")
		const updatingId = SessionId.make("sess_subagentupdating")
		const snapshotReads: Array<string> = []
		const forSession: typeof memory.service.forSession = (id) => {
			const stub = memory.service.forSession(id)
			return {
				...stub,
				getSnapshot: () => {
					snapshotReads.push(id)
					return stub.getSnapshot()
				},
				...(id === updatingId
					? { getSettledSpend: () => Effect.die(new ObjectUpdating({ method: "getSettledSpend" })) }
					: {}),
			}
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
					})
				const parentId = SessionId.make(PARENT)
				yield* open(parentId, 20_000)
				yield* open(childId, 20_000)
				yield* open(updatingId, 20_000)
				const parent = memory.storeFor(parentId)
				parent.applyAction({ type: "start_turn", runId: "run_1" })
				parent.recordSubagentSession(childId, 1)
				parent.recordSubagentSession(updatingId, 1)
				// Recorded before it is opened, as a start that stopped halfway leaves it.
				parent.recordSubagentSession("sess_subagentunopened", 1)
				const begin = (requestId: string) =>
					runner.beginModelUsage({
						session_id: parentId,
						workspace_id: workspaceId,
						agent_id: "agnt_1",
						request_id: requestId,
						turn: 1,
						provider: "openai",
						model: "gpt-4o-mini",
					})
				const spend = (id: SessionId, costMicroUsd: number) => {
					const child = memory.storeFor(id)
					child.applyAction({ type: "start_turn", runId: `run_${id}` })
					child.applyAction({ type: "model_started" })
					child.applyAction({ type: "model_settled", costMicroUsd })
				}
				spend(childId, 12_000)
				snapshotReads.length = 0
				const before = yield* begin("req_before")
				expect(new Set(snapshotReads)).toEqual(new Set([parentId, updatingId]))
				spend(updatingId, 8000)
				const after = yield* begin("req_after")
				return { before, after }
			}),
		)
		expect(answers.before).toEqual({ allowed: true })
		expect(answers.after).toEqual({ allowed: false, reason: "budget_reached" })
	})
})
