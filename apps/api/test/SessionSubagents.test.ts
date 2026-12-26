import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import { SessionId } from "@checkfu/domain/Session"
import { ConcreteModelId, WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "vitest"
import { ObjectUpdating } from "../src/Placement.ts"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import type { RepoStub } from "../src/Repo/RepoClient.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { SessionEventBusRemoteLive } from "../src/Session/SessionEventBus.ts"
import { SessionRunner, SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import type { TenantWorkspaceRecord } from "../src/Tenant/TenantControlPlaneStore.ts"
import type { TenantAgentRecord } from "../src/Tenant/TenantResourceStore.ts"
import type { SessionRunnerService } from "../src/Session/SessionRunner.ts"
import { WORKSPACE_COMMIT_STEP } from "../src/Session/SessionStore.ts"
import type { SessionStore } from "../src/Session/SessionStore.ts"
import { sessionSubagent } from "../src/Session/SessionSubagents.ts"
import { readTurnTrace } from "../src/Session/TurnTrace.ts"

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
	parentDetails: Parameters<SessionStore["patchDetails"]>[0] = {},
	taken: "ok" | "workspace_paused" | "terminated" = "ok",
) => {
	const memory = makeSessionClientMemory()
	try {
		const store = memory.storeFor(PARENT)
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
			if (spend !== undefined) {
				store.recordSubagentSpend({
					type: "settled",
					session_id: child,
					request_id: `req_${child}`,
					cost_micro_usd: spend.childSpent,
				})
			}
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
		const reply = await Effect.runPromise(
			sessionSubagent(PARENT, 1, 0, JSON.stringify({ op: "start", ...start })).pipe(
				Effect.provide([
					tenant,
					memory.layer,
					Layer.mock(SessionRunner, {
						getSession: (id) =>
							Effect.succeed(
								children[id] === undefined ? null : ({ status: children[id] } as never),
							),
						openSession: (input) => {
							opened.push(input)
							return Effect.succeed({}) as never
						},
						sendUserMessage: (input) => {
							sent.push(input)
							return Effect.succeed({ status: taken }) as never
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
				readTurnTrace(digest, memory.service.forSession(PARENT), PARENT, 1),
			).pipe(Effect.provide(Digest.layerWebCrypto)),
		)
		return { reply, forked, opened, sent, trace, recorded: store.listSubagentSessions() }
	} finally {
		memory.close()
	}
}

const versionOf = (id: string, version: number, model: string) =>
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
					model_id: model,
					replies_only: false,
				}
			: null
const reviewerOn = (
	model: string,
	workspace: Partial<TenantWorkspaceRecord> = {},
	head: Partial<TenantAgentRecord> = { version: 3 },
) =>
	Layer.succeed(TenantClient, {
		directory: { getWorkspace: () => Effect.succeed(workspace) },
		forTenant: () => ({
			getAgentV2: (id: string) =>
				Effect.succeed(
					id === "agnt_reviewer" ? { workspace_id: "default", status: "active", ...head } : null,
				),
			getAgentVersionV2: (id: string, version: number) =>
				Effect.succeed(versionOf(id, version, model)),
		}),
	} as never)
const REVIEWER = reviewerOn("openrouter/review")

describe("subagent_start", () => {
	it("sends the task again when the start is repeated, since an earlier try may have ended before it", async () => {
		const first = await startSubagent([])
		const child = first.opened[0]?.session_id ?? ""
		const repeated = await startSubagent([], undefined, undefined, { [child]: "idle" })
		expect(repeated.opened).toEqual([])
		expect(repeated.sent).toEqual(first.sent)
		expect(repeated.reply).toMatchObject({ subagent_session_id: child })
	})

	it("says how to give a subagent its task when its session opened but its turn was refused", async () => {
		const refused = await startSubagent(
			[],
			undefined,
			undefined,
			{},
			undefined,
			{},
			"workspace_paused",
		)
		const child = refused.opened[0]?.session_id
		expect(refused.reply).toMatchObject({ is_error: true })
		expect(JSON.stringify(refused.reply)).toContain(`Subagent ${child} was created`)
		expect(JSON.stringify(refused.reply)).toContain("subagent_message")
	})

	it("does not advise a message to a subagent that was archived before it got its task", async () => {
		const ended = await startSubagent([], undefined, undefined, {}, undefined, {}, "terminated")
		expect(ended.reply).toMatchObject({ is_error: true })
		expect(JSON.stringify(ended.reply)).not.toContain("subagent_message")
	})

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

	it("runs a listed agent's baseline while an experiment tries a newer version", async () => {
		const { reply, opened } = await startSubagent(
			[],
			{ task: "Review the change.", agent: "reviewer" },
			reviewerOn(
				"openrouter/review",
				{},
				{ version: 4, experiment: { id: "exp_1", baseline: 3, share: 10 } },
			),
		)
		expect(reply.is_error, reply.text).toBe(false)
		expect(opened[0]).toMatchObject({ agent_id: "agnt_reviewer", agent_version: 3 })
	})

	it("starts no subagent on a workspace model that is not set, and records and copies nothing for it", async () => {
		const start = (workspace: Partial<TenantWorkspaceRecord>) =>
			startSubagent(
				["commit_saved"],
				{ task: "Review the change.", agent: "reviewer" },
				reviewerOn("workspace-fast", workspace),
				{ sess_childone: "idle" },
			)
		const unset = await start({ default_fast_model: null })
		expect(unset.reply.is_error).toBe(true)
		expect(unset.reply.text).toContain("this workspace has no default_fast_model")
		expect(unset.recorded.map(({ sessionId }) => sessionId)).toEqual(["sess_childone"])
		expect(unset).toMatchObject({ forked: [], opened: [], sent: [] })

		const model = { id: ConcreteModelId.make("gpt-6-luna"), provider_credential_id: null }
		const set = await start({ default_fast_model: model })
		expect(set.reply.is_error, set.reply.text).toBe(false)
		expect(set.opened[0]).toMatchObject({ model: "workspace-fast", workspace_model: model })
		expect(set.recorded).toHaveLength(2)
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

	it("starts no subagent once the parent's model spend limit is spent, and leaves the limit with the parent", async () => {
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
		expect(room.opened[0]).not.toHaveProperty("model_spend_limit_micro_usd")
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
							SessionEventBusRemoteLive.pipe(Layer.provide(memory.layer)),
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
					head: memory.storeFor(childId).getState().headCommitId,
				}
			}),
		)
		expect(child.head).toBe(child.saved)
	})
})

describe("a session with a model spend limit", () => {
	it("counts what a subagent settled on old code, read again until its object is updated, and each later report once", async () => {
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
		let updating = true
		const forSession: typeof memory.service.forSession = (id) => {
			const stub = memory.service.forSession(id)
			return {
				...stub,
				getSnapshot: () => {
					snapshotReads.push(id)
					return stub.getSnapshot()
				},
				...(id === updatingId && updating
					? {
							getUnreportedSpend: () =>
								Effect.die(new ObjectUpdating({ method: "getUnreportedSpend" })),
						}
					: {}),
			}
		}
		await Effect.runPromise(
			Effect.gen(function* () {
				const scope = yield* Scope.make()
				const services = yield* Layer.buildWithScope(
					SessionRunnerLive.pipe(
						Layer.provide([
							Layer.succeed(SessionClient, { ...memory.service, forSession }),
							Layer.succeed(RepoClient, repos.service),
							Layer.succeed(TenantClient, tenants.service),
							SessionEventBusRemoteLive.pipe(
								Layer.provide(Layer.succeed(SessionClient, { ...memory.service, forSession })),
							),
						]),
					),
					scope,
				)
				const runner = yield* SessionRunner.pipe(Effect.provide(services))
				const open = (id: SessionId, limit: number | undefined, metadata_json = "{}") =>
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
						metadata_json,
						...(metadata_json === "{}" ? {} : { parent_session_id: PARENT }),
						resources: [],
						mcp_server_credentials: [],
						machine_credentials: [],
						vault_ids: [],
					})
				const parentId = SessionId.make(PARENT)
				yield* open(parentId, 20_000)
				yield* open(childId, 20_000)
				yield* open(updatingId, 20_000, JSON.stringify({ parent_session_id: PARENT }))
				const parent = memory.storeFor(parentId)
				parent.applyAction({ type: "start_turn", runId: "run_1" })
				parent.recordSubagentSession(childId, 1)
				parent.recordSubagentSession(updatingId, 1)
				// Recorded before it is opened, as a start that stopped halfway leaves it.
				parent.recordSubagentSession("sess_subagentunopened", 1)
				const begin = (requestId: string, session_id = parentId) =>
					runner.beginModelUsage({
						session_id,
						workspace_id: workspaceId,
						request_id: requestId,
						turn: 1,
						provider: "openai",
						model: "gpt-4o-mini",
					})
				// Spent on the code of the release before, which tells nobody.
				const spend = (id: SessionId, costMicroUsd: number) => {
					const child = memory.storeFor(id)
					child.applyAction({ type: "start_turn", runId: `run_${id}` })
					child.applyAction({ type: "model_started" })
					child.applyAction({ type: "model_settled", costMicroUsd })
				}
				const update = (id: SessionId) =>
					memory
						.dbFor(id)
						.exec(
							"UPDATE session_meta SET unreported_micro_usd = json_extract(state_json, '$.spend.settledMicroUsd')",
						)
				const admitted = { allowed: true, capped: true }
				const readBy = (requestId: string) =>
					Effect.gen(function* () {
						snapshotReads.length = 0
						expect(yield* begin(requestId)).toEqual(admitted)
						return new Set(snapshotReads)
					})
				const report = (requestId: string, cost_micro_usd: number) =>
					Effect.gen(function* () {
						expect(yield* begin(requestId, updatingId)).toEqual(admitted)
						yield* runner.settleModelUsage({
							session_id: updatingId,
							workspace_id: workspaceId,
							agent_id: "agnt_1",
							request_id: requestId,
							model: "gpt-4o-mini",
							status: "settled",
							input_tokens: 0,
							output_tokens: 0,
							total_tokens: 0,
							cost_micro_usd,
							priced: true,
						})
					})
				spend(childId, 12_000)
				update(childId)
				expect(yield* readBy("one")).toEqual(new Set([parentId, updatingId]))
				spend(updatingId, 3000)
				expect(yield* readBy("two")).toEqual(new Set([parentId, updatingId]))
				update(updatingId)
				updating = false
				yield* report("reported", 4000)
				expect(yield* readBy("three")).toEqual(new Set([parentId]))
				yield* report("last", 1000)
				expect(yield* begin("four")).toEqual({ allowed: false, reason: "budget_reached" })
			}),
		)
	})
})

it("holds a subagent to the cap of the run that last sent it work, also once that run is over", () => {
	const memory = makeSessionClientMemory()
	try {
		const store = memory.storeFor(PARENT)
		store.initSession({
			sessionId: PARENT,
			tenantId: "default",
			agentId: "agnt_1",
			agentVersion: 1,
			environmentId: "env_1",
			harness: "pi",
			model: "openrouter/test",
		})
		const ask = (request_id: string) =>
			store.admitSubagentRequest({
				session_id: "sess_child",
				request_id,
				from_parent: true,
				max_cost_micro_usd: 1100,
				checked: false,
			})
		store.patchDetails({ system_context_json: JSON.stringify({ run_spend_limits: { "1": 1000 } }) })
		store.recordSubagentSession("sess_child", 1)
		store.patchDetails({ system_context_json: "{}" })
		expect(ask("one")).toEqual({ allowed: false, reason: "budget_reached" })
		store.recordSubagentSession("sess_child", 2)
		expect(ask("two")).toEqual({ allowed: true })
	} finally {
		memory.close()
	}
})

const WAITS =
	"not finished: a tool call waits for an approval or an answer that you cannot give; a message from you ends its turn and drops the call"

it.each([
	{
		request: { op: "wait", subagent_ids: ["sess_asks", "sess_idle"] },
		text: `sess_asks: ${WAITS}\n\n\nsess_idle: idle\n`,
	},
	{
		request: { op: "read", subagent_id: "sess_asks" },
		text: `sess_asks: ${WAITS} (turn 1)`,
	},
	{
		request: { op: "list" },
		text: `sess_asks: ${WAITS} (turn 1)\nsess_idle: idle (turn 1)`,
	},
])("says in $request.op that a subagent waits for an approval", async ({ request, text }) => {
	const memory = makeSessionClientMemory()
	try {
		const store = memory.storeFor(PARENT)
		store.initSession({
			sessionId: PARENT,
			tenantId: "default",
			agentId: "agnt_1",
			agentVersion: 1,
			environmentId: "env_1",
			harness: "pi",
			model: "openrouter/test",
		})
		store.applyAction({ type: "start_turn", runId: "run_1" })
		store.recordSubagentSession("sess_asks", 1)
		store.recordSubagentSession("sess_idle", 1)
		const reply = await Effect.runPromise(
			sessionSubagent(PARENT, 1, 0, JSON.stringify(request)).pipe(
				Effect.provide([
					memory.layer,
					Layer.mock(SessionRunner, {
						getSession: (id) =>
							Effect.succeed({
								status: "idle",
								turn: 1,
								requires_action: id === "sess_asks",
							} as never),
					}),
					Layer.mock(RepoClient, { forLineage: () => ({}) as RepoStub }),
				]),
			),
		)
		expect(reply).toEqual({ is_error: false, text })
	} finally {
		memory.close()
	}
})
