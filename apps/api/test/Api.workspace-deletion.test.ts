import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import { VaultCustodySettler } from "../src/Connection/VaultCustodySettler.ts"
import * as Exit from "effect/Exit"
import { WORKSPACE_HEADER, WorkspaceId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import {
	firstWorkspaceDeletionStep,
	runWorkspaceDeletionStep,
} from "../src/Workspaces/WorkspaceDeletion.ts"
import type {
	WorkspaceDeletionServices,
	WorkspaceDeletionStep,
} from "../src/Workspaces/WorkspaceDeletion.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const idOf = (body: unknown) =>
	Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(body).id
const message = (text: string) => ({ type: "user.message", content: [{ type: "text", text }] })

type Call = (
	method: string,
	path: string,
	payload?: unknown,
	headers?: Readonly<Record<string, string>>,
) => Effect.Effect<{ readonly status: number; readonly body: unknown }>

const inWorld = async (
	body: (call: Call) => Effect.Effect<void, never, WorkspaceDeletionServices>,
): Promise<void> => {
	const base = makePiDurableTestLayer(async (model) => makeAssistantReply(model, null, "ok", 1, 1))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				yield* body((method, path, payload, headers = AUTH_HEADERS) =>
					Effect.gen(function* () {
						const res = yield* sendRequest(apiFetch, {
							method,
							path,
							...(payload === undefined ? {} : { body: payload }),
							headers: { ...headers },
						})
						return { status: res.status, body: yield* Effect.promise(() => res.json()) }
					}),
				)
			}).pipe(Effect.scoped, Effect.provide(base.layer)),
		)
	} finally {
		await base.closeAll()
	}
}

// A workspace holding a finished session, a vault with a secret, a waiting run, usage and audit.
const populate = (call: Call, name: string) =>
	Effect.gen(function* () {
		const tenants = yield* TenantClient
		const workspace = WorkspaceId.make(idOf((yield* call("POST", "/v1/workspaces", { name })).body))
		const headers = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: workspace }
		const post = (path: string, payload?: unknown) => call("POST", path, payload, headers)
		const agent = idOf((yield* post("/v1/agents", { name: "A", model: "gpt-4o-mini" })).body)
		const environment_id = idOf((yield* post("/v1/environments", { name: "E" })).body)
		const session = idOf(
			(yield* post("/v1/sessions", { agent, environment_id, initial_events: [message("Hi")] }))
				.body,
		)
		const vault = idOf((yield* post("/v1/vaults", { display_name: "Keys" })).body)
		expect(
			(yield* post(`/v1/vaults/${vault}/credentials`, {
				auth: {
					type: "static_secret",
					token: "tok-do-not-leak",
					scope: { match: "prefix", targets: ["https://service.example.com/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})).status,
		).toBe(201)
		const automation = idOf(
			(yield* post("/v1/automations", {
				name: "W",
				start: "hold",
				nodes: {
					hold: { type: "wait", for: 600, then: { out: "done" } },
					done: { type: "end", result: "Done" },
				},
			})).body,
		)
		const run = idOf((yield* post(`/v1/automations/${automation}/run`)).body)
		yield* tenants.forTenant(workspace).recordUsageSettlement({
			id: `req_${workspace}`,
			workspace_id: workspace,
			session_id: session,
			agent_id: agent,
			model: "lab/small",
			input_tokens: 1,
			output_tokens: 1,
			total_tokens: 2,
			cost_micro_usd: 10,
			occurred_at_ms: 1_700_000_000_000,
		})
		return { workspace, headers, session, vault, run, agent, environment_id }
	})

const remaining = (workspace: WorkspaceId) =>
	Effect.gen(function* () {
		const tenant = (yield* TenantClient).forTenant(workspace)
		const sessions = yield* tenant.pageListingRows(
			{
				kind: "session",
				workspace_id: workspace,
				agent_id: null,
				order: "asc",
				include_archived: true,
			},
			undefined,
			10,
		)
		return {
			sessions: sessions.length,
			vaults: (yield* tenant.listVaults({ workspace_id: workspace, include_archived: true })).data
				.length,
			unsealed: (yield* tenant.listPendingVaultSeals()).length,
			usage: (yield* tenant.listUsageLedgerRows({ workspace_id: workspace })).totals.requests,
			audit: (yield* tenant.listAuditChainRows(workspace)).records.length,
		}
	})

const PURGED = { sessions: 0, vaults: 0, unsealed: 0, usage: 0, audit: 0 }

it(
	"purges a deleted workspace's sessions, vaults, usage and audit, and cancels its runs",
	{ timeout: 60_000 },
	async () => {
		await inWorld((call) =>
			Effect.gen(function* () {
				const kept = yield* populate(call, "Kept")
				const gone = yield* populate(call, "Gone")
				const { directory } = yield* TenantClient
				const add = (workspace: string) =>
					call("POST", `/v1/workspaces/${workspace}/members`, {
						identifier: "owner",
						display_name: "Owner",
						role: "owner",
					})
				const removed = idOf((yield* add(gone.workspace)).body)
				const retained = idOf((yield* add(kept.workspace)).body)
				yield* directory.openDashboard(
					"remove",
					"one",
					gone.workspace,
					removed,
					Number.MAX_SAFE_INTEGER,
				)
				yield* directory.openDashboard(
					"keep",
					"two",
					kept.workspace,
					retained,
					Number.MAX_SAFE_INTEGER,
				)
				const before = yield* remaining(gone.workspace)
				expect(before).toMatchObject({ sessions: 1, vaults: 1, usage: 1 })
				expect(before.audit).toBeGreaterThan(0)

				const path = `/v1/workspaces/${gone.workspace}`
				expect(yield* call("DELETE", path)).toEqual({
					status: 200,
					body: { id: gone.workspace, type: "workspace_deleted" },
				})
				expect((yield* call("GET", path)).status).toBe(404)
				expect(yield* remaining(gone.workspace)).toEqual(PURGED)
				expect(yield* directory.getDashboard("remove")).toBeNull()
				expect(yield* directory.getDashboard("keep")).toMatchObject({ member: retained })
				expect(yield* directory.activeMember(gone.workspace, removed)).toBeNull()
				expect(yield* directory.activeMember(kept.workspace, retained)).toMatchObject({
					id: retained,
				})

				expect(
					(yield* call("GET", `/v1/automation_runs/${kept.run}`, undefined, kept.headers)).body,
				).toMatchObject({ status: "waiting" })
				expect(
					(yield* call("GET", `/v1/sessions/${kept.session}`, undefined, kept.headers)).status,
				).toBe(200)
				expect(yield* remaining(kept.workspace)).toMatchObject(before)
				expect((yield* call("GET", "/v1/audit?action=workspace.deleted")).body).toMatchObject({
					data: [{ actor_id: "root", resource_id: gone.workspace }],
				})
				expect((yield* call("DELETE", path)).status).toBe(200)
			}),
		)
	},
)

it(
	"reaches the same end when every page of the purge runs twice, as after a restart",
	{ timeout: 60_000 },
	async () => {
		await inWorld((call) =>
			Effect.gen(function* () {
				const gone = yield* populate(call, "Gone")
				const tenants = yield* TenantClient
				expect((yield* tenants.directory.beginWorkspaceErasure(gone.workspace, false)).ok).toBe(
					true,
				)
				expect((yield* call("GET", `/v1/workspaces/${gone.workspace}`)).body).toMatchObject({
					status: "erasing",
				})
				const phases: Array<string> = []
				let step: WorkspaceDeletionStep | null = firstWorkspaceDeletionStep(gone.workspace)
				while (step !== null) {
					phases.push(step.phase)
					const first: WorkspaceDeletionStep | null = yield* runWorkspaceDeletionStep(step)
					yield* runWorkspaceDeletionStep(step)
					step = first
				}
				expect(new Set(phases)).toEqual(new Set(["sessions", "runs", "vaults", "records"]))
				expect(yield* remaining(gone.workspace)).toEqual(PURGED)
				expect((yield* call("GET", `/v1/workspaces/${gone.workspace}`)).status).toBe(404)
				expect(
					yield* runWorkspaceDeletionStep(firstWorkspaceDeletionStep(gone.workspace)),
				).toBeNull()
			}),
		)
	},
)

it(
	"recovers a multi-page erasure from cuts on both sides of each phase's external writes",
	{ timeout: 120_000 },
	async () => {
		await inWorld((call) =>
			Effect.gen(function* () {
				const gone = yield* populate(call, "Cut")
				const { workspace, agent, environment_id } = gone
				for (let i = 0; i < 30; i++) {
					const added = yield* call("POST", "/v1/sessions", { agent, environment_id }, gone.headers)
					expect(added.status).toBe(201)
				}
				const tenants = yield* TenantClient
				const tenant = tenants.forTenant(workspace)
				const runner = yield* SessionRunner
				const runs = yield* AutomationRunExecutor
				const seals = yield* VaultCustodySettler
				expect((yield* tenants.directory.beginWorkspaceErasure(workspace, false)).ok).toBe(true)
				let page: WorkspaceDeletionStep | null = firstWorkspaceDeletionStep(workspace)
				const tested = new Set<string>()
				let resumedCursor = false
				let blockedSeal = false
				while (page !== null) {
					const saved: WorkspaceDeletionStep = page
					resumedCursor ||= saved.after !== null
					const run = () => runWorkspaceDeletionStep(saved)
					if (!tested.has(saved.phase)) {
						tested.add(saved.phase)
						for (const when of ["before", "after"]) {
							const cut = <A>(effect: Effect.Effect<A>) =>
								Effect.gen(function* () {
									if (when === "after") {
										yield* effect
									}
									return yield* Effect.die(new Error("lost reply"))
								})
							const fault = run().pipe(
								Effect.provideService(SessionRunner, {
									...runner,
									deleteSession: (...args) => cut(runner.deleteSession(...args)),
								}),
								Effect.provideService(AutomationRunExecutor, {
									...runs,
									requestCancel: (id) => cut(runs.requestCancel(id)),
								}),
								Effect.provideService(TenantClient, {
									...tenants,
									forTenant: () => ({
										...tenant,
										deleteVault: (input) => cut(tenant.deleteVault(input)),
										deleteUsageLedgerRowsByWorkspace: (id) =>
											cut(tenant.deleteUsageLedgerRowsByWorkspace(id)),
									}),
								}),
							)
							expect(Exit.isFailure(yield* Effect.exit(fault))).toBe(true)
							expect((yield* tenants.directory.getWorkspace(workspace))?.status).toBe("erasing")
						}
					}
					if (saved.phase === "vaults" && (yield* tenant.listPendingVaultSeals()).length > 0) {
						blockedSeal = true
						const blocked = run().pipe(
							Effect.provideService(VaultCustodySettler, {
								...seals,
								settleSeal: () => Effect.succeed(false),
							}),
						)
						expect(Exit.isFailure(yield* Effect.exit(blocked))).toBe(true)
						expect((yield* tenants.directory.getWorkspace(workspace))?.status).toBe("erasing")
					}
					if (saved.phase === "records") {
						expect(yield* remaining(workspace)).toMatchObject({
							sessions: 0,
							vaults: 0,
							unsealed: 0,
						})
					}
					page = yield* run()
				}
				expect(resumedCursor).toBe(true)
				expect(blockedSeal).toBe(true)
				expect(tested.size).toBe(4)
				expect(yield* remaining(workspace)).toEqual(PURGED)
			}),
		)
	},
)
