import { WorkflowCode } from "@checkfu/domain/Automation"
import * as Clock from "effect/Clock"
import { vi } from "vitest"
import { DELETED } from "@checkfu/domain/Listing"
import { SessionId } from "@checkfu/domain/Session"
import { ArtifactStore, artifactPrefix } from "../src/Artifacts/ArtifactStore.ts"
import { OAuthClientRegistry } from "../src/Connection/OAuthClientRegistry.ts"
import { ProviderCredentialRegistry } from "../src/Connection/ProviderCredentialRegistry.ts"
import { Inbound } from "../src/Incoming/Inbound.ts"
import { InboundChannels } from "../src/Incoming/InboundChannels.ts"
import { McpEventIngress } from "../src/Incoming/McpEventIngress.ts"
import { fileContentKey } from "../src/Files/FileStore.ts"
import { DEFAULT_STORAGE_SCOPE, ObjectUpdating } from "../src/Placement.ts"
import { SessionRunner } from "../src/Session/SessionRunner.ts"
import { MAX_INLINE_TOOL_RESULT_BYTES } from "../src/Session/SessionStore.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import { makeAutomationRunExecutor } from "../src/Workflow/AutomationRunExecutor.ts"
import { EnvironmentLayerObjects } from "../src/Workspace/EnvironmentLayerObjects.ts"
import { VaultCustodySettler } from "../src/Connection/VaultCustodySettler.ts"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import {
	AutomationId,
	DEFAULT_WORKSPACE_ID,
	MemoryStoreId,
	WORKSPACE_HEADER,
	WorkspaceId,
} from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { memoryStoreListingRow } from "../src/Memory/MemoryStoreRecords.ts"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import {
	WorkspaceDeletionStep,
	firstWorkspaceDeletionStep,
	runWorkspaceDeletionStep,
} from "../src/Workspaces/WorkspaceDeletion.ts"
import type { WorkspaceDeletionServices } from "../src/Workspaces/WorkspaceDeletion.ts"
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
	body: (
		call: Call,
		world: ReturnType<typeof makePiDurableTestLayer>,
	) => Effect.Effect<
		void,
		never,
		| Effect.Services<typeof makeAutomationRunExecutor>
		| Effect.Services<typeof makeApiHandler>
		| WorkspaceDeletionServices
	>,
	options?: Parameters<typeof makePiDurableTestLayer>[1],
): Promise<void> => {
	const base = makePiDurableTestLayer(
		async (model) => makeAssistantReply(model, null, "ok", 1, 1),
		options,
	)
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				yield* body(
					(method, path, payload, headers = AUTH_HEADERS) =>
						Effect.gen(function* () {
							const res = yield* sendRequest(apiFetch, {
								method,
								path,
								...(Schema.is(Schema.Uint8Array)(payload)
									? { rawBody: new Blob([new Uint8Array(payload)]).stream() }
									: payload === undefined
										? {}
										: { body: payload }),
								headers: { ...headers },
							})
							return { status: res.status, body: yield* Effect.promise(() => res.json()) }
						}),
					base,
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
		const store = idOf((yield* post("/v1/memory_stores", { name: "Notes" })).body)
		const note = yield* post(`/v1/memory_stores/${store}/memories`, {
			path: "/people.md",
			content: `${name} secret`,
		})
		expect(note.status, JSON.stringify(note.body)).toBe(201)
		const kept = yield* post(`/v1/automations/${automation}`, {
			start: "hold",
			nodes: {
				hold: { type: "wait", for: 600, then: { out: "note" } },
				note: {
					type: "memory",
					action: "write",
					memory_store_id: store,
					path: "/done.md",
					content: "Done",
					precondition: { type: "absent" },
					then: { out: null, error: null, conflict: null },
				},
			},
		})
		expect(kept.status, JSON.stringify(kept.body)).toBe(200)
		const lineage =
			(yield* tenants.forTenant(workspace).getMemoryStoreV2(MemoryStoreId.make(store)))
				?.lineage_id ?? ""
		return {
			workspace,
			headers,
			session,
			vault,
			automation,
			run,
			store,
			lineage,
			agent,
			environment_id,
		}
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

const records = (of: Effect.Success<ReturnType<typeof populate>>) =>
	Effect.gen(function* () {
		const tenant = (yield* TenantClient).forTenant(of.workspace)
		const automations = yield* AutomationClient
		return {
			agent: (yield* tenant.getAgentV2(of.agent))?.name,
			environment: (yield* tenant.getEnvironmentV2(of.environment_id))?.name,
			store: (yield* tenant.getMemoryStoreV2(MemoryStoreId.make(of.store)))?.name,
			refs: (yield* (yield* RepoClient).forLineage(of.lineage).listRefs()).length,
			automation: (yield* automations.forAutomation(of.automation).getConfig())?.name,
			run: (yield* automations.forRun(of.run).getRun())?.status,
		}
	})

const upload = (call: Call, headers: Readonly<Record<string, string>>) =>
	Effect.gen(function* () {
		const uploaded = yield* call("POST", "/v1/files?filename=test.txt", new Uint8Array([1, 2, 3]), {
			...headers,
			"content-type": "application/octet-stream",
			"content-length": "3",
		})
		expect(uploaded.status).toBe(201)
		const artifact = yield* call(
			"POST",
			"/v1/artifacts",
			{ name: "Test", files: [{ path: "a.txt", content: "hi" }] },
			headers,
		)
		expect(artifact.status).toBe(201)
		return { file: idOf(uploaded.body), artifact: idOf(artifact.body) }
	})

const PURGED = { sessions: 0, vaults: 0, unsealed: 0, usage: 0, audit: 0 }

it(
	"purges a deleted workspace's sessions, vaults, usage and audit, and cancels its runs",
	{ timeout: 60_000 },
	async () => {
		await inWorld((call, world) =>
			Effect.gen(function* () {
				const kept = yield* populate(call, "Kept")
				const gone = yield* populate(call, "Gone")
				const keep = yield* upload(call, kept.headers)
				const drop = yield* upload(call, gone.headers)
				const bytes = (pair: typeof keep) => [
					world.fileStore.objects.has(fileContentKey(DEFAULT_STORAGE_SCOPE, pair.file)),
					[...world.artifactStore.objects.keys()].filter((key) =>
						key.startsWith(artifactPrefix(DEFAULT_STORAGE_SCOPE, pair.artifact)),
					).length,
				]
				expect(bytes(keep)).toEqual([true, 2])
				expect(bytes(drop)).toEqual([true, 2])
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
				expect(bytes(drop)).toEqual([false, 0])
				expect(bytes(keep)).toEqual([true, 2])
				const owner = (yield* TenantClient).forTenant(gone.workspace)
				expect(yield* owner.getFile(drop.file)).toMatchObject({ status: "deleted", sha256: "" })
				expect((yield* owner.getArtifactV2(drop.artifact))?.status).toBe("deleted")
				expect((yield* call("GET", `/v1/files/${keep.file}`, undefined, kept.headers)).status).toBe(
					200,
				)
				expect(
					(yield* call("GET", `/v1/artifacts/${keep.artifact}`, undefined, kept.headers)).status,
				).toBe(200)
				expect(yield* remaining(gone.workspace)).toEqual(PURGED)
				for (const { workspace, agent, session } of [gone, kept]) {
					yield* (yield* TenantClient).forTenant(workspace).recordRunIndex({
						id: `srun_${session}_9`,
						workspace_id: workspace,
						session_id: session,
						agent_id: agent,
						agent_version: 1,
						turn: 9,
						status: "completed",
						stop_reason: "end_turn",
						error_type: null,
						actor: null,
						cost_micro_usd: 0,
						input_tokens: 1,
						output_tokens: 1,
						tool_calls: 0,
						started_at: null,
						finished_at: yield* Clock.currentTimeMillis,
						first_token_ms: null,
						first_tool_ms: null,
						handoff_candidate: null,
					})
				}
				const indexed = (workspace: WorkspaceId) =>
					Effect.flatMap(TenantClient, (tenants) =>
						tenants
							.forTenant(workspace)
							.listRunIndex({ workspace_id: workspace }, null, 10)
							.pipe(Effect.map((page) => page.data.map(({ id }) => id))),
					)
				expect(yield* indexed(gone.workspace)).toEqual([])
				expect(yield* indexed(kept.workspace)).toContain(`srun_${kept.session}_9`)
				const kept_records = yield* records(kept)
				expect(kept_records).toMatchObject({ agent: "A", refs: 1, run: "waiting" })
				expect(yield* records(gone)).toEqual({
					agent: undefined,
					environment: undefined,
					store: undefined,
					refs: 0,
					automation: undefined,
					run: undefined,
				})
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
				expect(new Set(phases)).toEqual(
					new Set([
						"runs",
						"sessions",
						"automations",
						"run_records",
						"memories",
						"channels",
						"endpoints",
						"subscriptions",
						"oauth_clients",
						"provider_keys",
						"webhook_deliveries",
						"vaults",
						"records",
					]),
				)
				expect(yield* remaining(gone.workspace)).toEqual(PURGED)
				expect((yield* call("GET", `/v1/workspaces/${gone.workspace}`)).status).toBe(404)
				expect((yield* call("DELETE", `/v1/workspaces/${gone.workspace}`)).status).toBe(200)
				expect(yield* remaining(gone.workspace)).toEqual(PURGED)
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
				const repos = yield* RepoClient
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
									eraseAutomation: (...args) => cut(runs.eraseAutomation(...args)),
									eraseRun: (id) => cut(runs.eraseRun(id)),
								}),
								Effect.provideService(InboundChannels, {
									erasePage: () => cut(Effect.succeed(0)),
								} as never),
								Effect.provideService(Inbound, {
									list: () => Effect.succeed({ data: [{ id: "inb_cut" }], next_page: null }),
									revoke: () => cut(Effect.succeed({ revoked: "now" })),
								} as never),
								Effect.provideService(McpEventIngress, {
									end: () => Effect.succeed(true),
								} as never),
								Effect.provideService(OAuthClientRegistry, {
									eraseOAuthClients: () => cut(Effect.succeed(0)),
								} as never),
								Effect.provideService(ProviderCredentialRegistry, {
									eraseProviderCredentials: () => cut(Effect.succeed(0)),
								} as never),
								Effect.provideService(RepoClient, {
									forLineage: (id) => {
										const versions = repos.forLineage(id)
										return {
											...versions,
											deleteRefsAndGc: (refs) => cut(versions.deleteRefsAndGc(refs)),
										}
									},
								}),
								Effect.provideService(TenantClient, {
									...tenants,
									forTenant: () => ({
										...tenant,
										deleteVault: (input) => cut(tenant.deleteVault(input)),
										listMcpEventSubscriptions: (input) =>
											cut(tenant.listMcpEventSubscriptions(input)),
										listWebhookEndpoints: (input) => cut(tenant.listWebhookEndpoints(input)),
										eraseWorkspaceRecords: (id) => cut(tenant.eraseWorkspaceRecords(id)),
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
				expect(tested.size).toBe(13)
				expect(yield* remaining(workspace)).toEqual(PURGED)
			}),
		)
	},
)

it("leaves no stored bytes of a deleted workspace under any key", { timeout: 60_000 }, async () => {
	await inWorld((call, world) =>
		Effect.gen(function* () {
			const stored = () =>
				Object.fromEntries(
					Object.entries({
						files: world.fileStore.objects,
						artifacts: world.artifactStore.objects,
						events: world.sessionClient.spilloverObjects,
						repositories: world.repoClient.r2Objects,
						layers: world.layerObjects,
					}).map(([kind, objects]) => [kind, [...objects.keys()].toSorted()]),
				)
			const fill = (name: string) =>
				Effect.gen(function* () {
					const made = yield* populate(call, name)
					yield* upload(call, made.headers)
					world.layerObjects.add(`env-layers/${made.environment_id}/plan/base/manifest.json`)
					const session = world.sessionClient.storeFor(made.session).getMeta()
					yield* world.sessionClient.service.forSession(made.session).appendEvent({
						eventId: `evt_large_${name}`,
						turn: 1,
						type: "agent.tool_result",
						payload: { output: "z".repeat(MAX_INLINE_TOOL_RESULT_BYTES + 1024) },
					})
					const workspace = world.repoClient.storeFor(session.lineageId)
					workspace.ensureLineage(session.tenantId, session.lineageId)
					yield* Effect.promise(async () => {
						await workspace.applyFileChanges({
							refName: session.refName,
							author: "test",
							message: "save",
							writes: [{ path: "workspace/a.txt", bytes: new TextEncoder().encode(name) }],
						})
						await workspace.flushR2Outbox()
						await world.repoClient.storeFor(made.lineage).flushR2Outbox()
					})
					return made.workspace
				})
			yield* fill("Kept")
			const before = stored()
			const gone = yield* fill("Gone")
			for (const [kind, keys] of Object.entries(stored())) {
				expect(keys.length, kind).toBeGreaterThan(before[kind]?.length ?? 0)
			}

			expect((yield* call("DELETE", `/v1/workspaces/${gone}`)).status).toBe(200)
			expect(stored()).toEqual(before)
		}),
	)
})

it(
	"erases the setup layers of a deleted workspace's Environments and of no other",
	{ timeout: 60_000 },
	async () => {
		await inWorld((call, world) =>
			Effect.gen(function* () {
				const made = Effect.fnUntraced(function* (name: string, count: number) {
					const workspace = WorkspaceId.make(
						idOf((yield* call("POST", "/v1/workspaces", { name })).body),
					)
					const headers = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: workspace }
					const ids = yield* Effect.forEach(Array.from({ length: count }), () =>
						Effect.map(call("POST", "/v1/environments", { name }, headers), ({ body }) =>
							idOf(body),
						),
					)
					return { workspace, headers, ids }
				})
				const gone = yield* made("Gone", 27)
				const kept = yield* made("Kept", 1)
				const [archived, deleted, large] = gone.ids
				yield* call("POST", `/v1/environments/${archived}/archive`, undefined, gone.headers)
				yield* call("DELETE", `/v1/environments/${deleted}`, undefined, gone.headers)
				const others = [`env-layers/${large}0/plan/build.json`, `env-layers/${kept.ids[0]}/plan/x`]
				const objects = world.layerObjects
				for (const key of others) {
					objects.add(key)
				}
				for (const id of gone.ids) {
					objects.add(`env-layers/${id}/plan/base/manifest.json`)
				}
				for (let part = 0; part < 1100; part++) {
					objects.add(`env-layers/${large}/plan/base/part-${part}`)
				}

				yield* (yield* TenantClient).directory.beginWorkspaceErasure(gone.workspace, false)
				const layers = yield* EnvironmentLayerObjects
				let erased = 0
				const cut = yield* Effect.exit(
					eraseWorkspace(gone.workspace).pipe(
						Effect.provideService(EnvironmentLayerObjects, {
							erase: (id) =>
								Effect.andThen(
									layers.erase(id),
									Effect.suspend(() =>
										++erased === 26 ? Effect.die(new Error("bucket unavailable")) : Effect.void,
									),
								),
						}),
					),
				)
				expect(Exit.isFailure(cut)).toBe(true)
				const { directory } = yield* TenantClient
				expect((yield* directory.getWorkspace(gone.workspace))?.status).toBe("erasing")
				yield* eraseWorkspace(gone.workspace)
				expect((yield* directory.getWorkspace(gone.workspace))?.status).toBe("erased")
				expect([...objects].toSorted()).toEqual(others.toSorted())
			}),
		)
	},
)

it(
	"resumes a saved records page and waits for each byte owner before erasing",
	{ timeout: 60_000 },
	async () => {
		await inWorld((call, world) =>
			Effect.gen(function* () {
				const workspace_id = WorkspaceId.make(
					idOf((yield* call("POST", "/v1/workspaces", { name: "Cleanup" })).body),
				)
				const headers = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: workspace_id }
				const tenants = yield* TenantClient
				const owner = tenants.forTenant(workspace_id)
				const path = `/v1/workspaces/${workspace_id}`
				const pairs = yield* Effect.forEach(Array.from({ length: 27 }), () => upload(call, headers))
				const pending = pairs[0]
				if (!pending) {
					throw new Error("missing upload")
				}
				yield* owner.deleteArtifactV2(pending.artifact)
				const internal = yield* owner.reserveFile({ id: "internal", workspace_id })
				if (internal.status !== "reserved") {
					throw new Error("missing file reservation")
				}
				yield* owner.createFile({
					id: "internal",
					workspace_id,
					reservation: internal.reservation,
					filename: "log",
					content_type: "text/plain",
					size: 1,
					sha256: "0".repeat(64),
					origin_session_id: "",
					origin_turn: 0,
					origin_path: "",
					expires_in_seconds: 0,
					internal: true,
				})
				yield* owner.reserveFile({ id: "staging", workspace_id })
				yield* owner.reserveArtifactV2({ id: "staging", workspace_id })
				world.artifactStore.setFailing(true)
				yield* Effect.exit(call("DELETE", path))
				world.artifactStore.setFailing(false)
				expect((yield* tenants.directory.getWorkspace(workspace_id))?.status).toBe("erasing")
				const page: WorkspaceDeletionStep = {
					...firstWorkspaceDeletionStep(workspace_id),
					phase: "records",
					step: 4,
				}
				const artifacts = yield* ArtifactStore
				for (const after of [false, true]) {
					const fault = runWorkspaceDeletionStep(page).pipe(
						Effect.provideService(ArtifactStore, {
							...artifacts,
							purge: (id) =>
								Effect.gen(function* () {
									if (after) {
										yield* artifacts.purge(id)
									}
									return yield* Effect.die(new Error("owner unavailable"))
								}),
						}),
					)
					expect(Exit.isFailure(yield* Effect.exit(fault))).toBe(true)
					expect((yield* tenants.directory.getWorkspace(workspace_id))?.status).toBe("erasing")
				}
				expect((yield* owner.reserveFile({ id: "late", workspace_id })).status).toBe("erasing")
				expect((yield* owner.reserveArtifactV2({ id: "late", workspace_id })).status).toBe(
					"erasing",
				)
				expect(yield* runWorkspaceDeletionStep(page)).toMatchObject({ phase: "records" })
				expect((yield* call("DELETE", path)).status).toBe(200)
				expect((yield* call("DELETE", path)).status).toBe(200)
				expect((yield* call("GET", path)).status).toBe(404)
				expect(world.fileStore.objects.size).toBe(0)
				expect(world.artifactStore.objects.size).toBe(0)
				for (const { file, artifact } of pairs) {
					expect((yield* owner.getFile(file))?.status).toBe("deleted")
					expect((yield* owner.getArtifactV2(artifact))?.status).toBe("deleted")
				}
				expect((yield* owner.getFile("internal"))?.status).toBe("deleted")
				expect(yield* owner.getFile("staging")).toMatchObject({
					status: "deleted",
					open_reservation: 0,
				})
				expect(yield* owner.getArtifactV2("staging")).toMatchObject({
					status: "deleted",
					open_reservation: 0,
				})
				expect((yield* call("GET", "/v1/audit?action=workspace.deleted")).body).toMatchObject({
					data: [{ actor_id: "root", resource_id: workspace_id }],
				})
			}),
		)
	},
)

it.each(["refused", "committed", "unlisted"])(
	"keeps the workspace erasing while a Session settlement is %s",
	{ timeout: 60_000 },
	async (mode) => {
		await inWorld((call, world) =>
			Effect.gen(function* () {
				const workspace = WorkspaceId.make(
					idOf((yield* call("POST", "/v1/workspaces", { name: "Usage" })).body),
				)
				const headers = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: workspace }
				const post = (path: string, payload: unknown) => call("POST", path, payload, headers)
				const agent = idOf((yield* post("/v1/agents", { name: "A", model: "gpt-4o-mini" })).body)
				const environment_id = idOf((yield* post("/v1/environments", { name: "E" })).body)
				const id = SessionId.make(
					idOf((yield* post("/v1/sessions", { agent, environment_id })).body),
				)
				const owner = world.tenantClient.storeFor(workspace)
				const now = yield* Clock.currentTimeMillis
				const sessions = world.sessionClient
				const records = vi.spyOn(owner, "recordListingRows")
				const receive = owner.recordUsageSettlement
				const settlement = vi.spyOn(owner, "recordUsageSettlement").mockImplementation((entry) => {
					if (mode === "committed") {
						receive(entry)
					}
					throw new Error("no reply")
				})
				sessions.storeFor(id).enqueueUsageSettlement({
					requestId: "req_last",
					model: "openai/gpt-4o-mini",
					inputTokens: 10,
					outputTokens: 5,
					costMicroUsd: 42,
					settledAt: now,
				})
				const tenants = yield* TenantClient
				const runner = yield* SessionRunner
				if (mode === "unlisted") {
					expect(yield* runner.deleteSession(id, workspace)).toBe(true)
				}
				expect((yield* tenants.directory.beginWorkspaceErasure(workspace, false)).ok).toBe(true)
				let page: WorkspaceDeletionStep = firstWorkspaceDeletionStep(workspace)
				if (mode === "unlisted") {
					owner.beginRecordErasure(workspace)
					page = { ...page, phase: "records" }
				}
				// This workspace needs one page of each phase.
				const pages = WorkspaceDeletionStep.fields.phase.literals.length
				for (let n = 0; n < pages && page.phase !== "records"; n++) {
					const next = yield* runWorkspaceDeletionStep(page)
					if (!next) {
						throw new Error("workspace finished before records")
					}
					page = next
				}
				expect(sessions.storeFor(id).countPendingOutbox()).toBe(1)
				if (mode === "unlisted") {
					owner.pruneExpiredRetentionData(now + 31 * 86_400_000)
				}
				expect(owner.pendingSessionCleanup(workspace)).toEqual([id])
				expect(() => owner.eraseWorkspaceRecords(workspace)).toThrow("Session cleanup pending")
				const replay = () => runWorkspaceDeletionStep(page)
				expect(Exit.isFailure(yield* Effect.exit(replay()))).toBe(true)
				const pending = (yield* tenants.directory.getWorkspace(workspace))?.status
				const entry = settlement.mock.calls[0]?.[0]
				if (!entry) {
					throw new Error("missing delivery")
				}
				settlement.mockRestore()
				sessions.restart(id)
				const db = sessions.dbFor(id)
				db.exec("UPDATE tenant_outbox SET next_attempt_at=0")
				const fire = () =>
					Effect.promise(() => sessions.controllerFor(id).fireAlarm(now + 3_600_000))
				const ack = vi.spyOn(owner, "confirmSessionCleanup")
				if (mode === "unlisted") {
					ack.mockImplementationOnce(() => {
						throw new Error("acknowledgement unavailable")
					})
				}
				yield* fire()
				expect(ack).toHaveBeenCalledWith(workspace, id)
				ack.mockRestore()
				expect(owner.pendingSessionCleanup(workspace)).toEqual(mode === "unlisted" ? [id] : [])
				sessions.restart(id)
				expect(sessions.storeFor(id).getDeletionMarker()).toBeNull()
				expect(sessions.storeFor(id).countPendingOutbox()).toBe(0)
				const deletion = records.mock.calls
					.flatMap(([rows]) => rows)
					.find((row) => row.id === id && row.status === 2)
				records.mockRestore()
				if (!deletion) {
					throw new Error("missing Session unlisting")
				}
				owner.recordListingRows([deletion], [])
				if (mode === "committed") {
					owner.pruneExpiredRetentionData(now + 31 * 86_400_000)
					owner.recordListingRows([deletion], [])
				}
				expect(owner.pendingSessionCleanup(workspace)).toEqual(mode === "refused" ? [] : [id])
				const requests = () =>
					owner.listUsageLedgerRows({ workspace_id: workspace }).totals.requests
				expect(requests()).toBe(1)
				expect(pending).toBe("erasing")
				for (let n = 0; n < 3; n++) {
					yield* replay()
				}
				expect((yield* call("GET", "/v1/workspaces/" + workspace)).status).toBe(404)
				sessions.restart(id)
				yield* fire()
				expect(receive(entry)).toEqual({ alerts: [], recorded_budget_ids: [], runaway: false })
				owner.recordListingRows([deletion], [])
				expect(owner.pendingSessionCleanup(workspace)).toEqual([])
				expect(requests()).toBe(0)
			}),
		)
	},
)

const eraseWorkspace = (workspace: WorkspaceId) =>
	Effect.gen(function* () {
		yield* (yield* TenantClient).directory.beginWorkspaceErasure(workspace, false)
		let page: WorkspaceDeletionStep | null = firstWorkspaceDeletionStep(workspace)
		while (page !== null) {
			page = yield* runWorkspaceDeletionStep(page)
		}
	})

const httpStep = (path: string, out: string) => ({
	type: "http",
	method: "POST",
	url: `https://93.184.216.34/${path}`,
	then: { out, error: null },
})

it.each(["step", "branch"])(
	"stops a run whose %s is still at work elsewhere, and keeps nothing it writes",
	{ timeout: 60_000 },
	async (mode) => {
		const sent: Array<string> = []
		const answers = Promise.withResolvers<void>()
		const reply = async (input: Request | URL | string) => {
			const { pathname } = new URL(typeof input === "object" && "url" in input ? input.url : input)
			sent.push(pathname)
			await answers.promise
			return Response.json({ secret: "private reply" })
		}
		await inWorld(
			(call, world) =>
				Effect.gen(function* () {
					const workspace = WorkspaceId.make(
						idOf((yield* call("POST", "/v1/workspaces", { name: "Gone" })).body),
					)
					const headers = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: workspace }
					const steps = {
						first: httpStep("first", "second"),
						second: httpStep("second", "end"),
						end: { type: "end", result: "Done" },
					}
					const automation = yield* call(
						"POST",
						"/v1/automations",
						mode === "step"
							? { name: "W", start: "first", nodes: steps }
							: {
									name: "W",
									start: "fan",
									nodes: {
										fan: {
											type: "parallel",
											branches: {
												one: { type: "inline", start: "first" },
												two: { type: "inline", start: "noted" },
											},
											then: { out: "done", error: null },
										},
										...steps,
										noted: { type: "end", result: "Noted" },
										done: { type: "end", result: "Done" },
									},
								},
						headers,
					)
					expect(automation.status, JSON.stringify(automation.body)).toBe(201)
					const run = idOf(
						(yield* call(
							"POST",
							`/v1/automations/${idOf(automation.body)}/run`,
							undefined,
							headers,
						)).body,
					)
					yield* Effect.promise(() => vi.waitFor(() => expect(sent).toEqual(["/first"]), 10_000))
					// The deletion runs in another object than the run, so it holds none of the run's fibers.
					const elsewhere = yield* makeAutomationRunExecutor
					yield* eraseWorkspace(workspace).pipe(
						Effect.provideService(AutomationRunExecutor, elsewhere),
					)
					answers.resolve()
					yield* Effect.promise(
						() =>
							new Promise<void>((resolve) => {
								setTimeout(resolve, 1000)
							}),
					)
					expect(sent).toEqual(["/first"])
					const automations = yield* AutomationClient
					const object = automations.forRun(run)
					const branches = yield* object.eraseWithBranches()
					expect(branches).toHaveLength(mode === "branch" ? 2 : 0)
					for (const id of [run, ...branches]) {
						const erased = automations.forRun(id)
						expect(yield* erased.getRun()).toBeNull()
						expect(world.automationClient.runStoreFor(id).listSteps()).toEqual([])
						expect(yield* erased.getDetails()).toMatchObject({
							cancel_requested: true,
							position_json: "{}",
							progress_json: "{}",
						})
					}
				}),
			{ automationHttpNetwork: reply },
		)
	},
)

it(
	"deletes a session opened behind the walk, before or after the records are erased",
	{ timeout: 60_000 },
	async () => {
		await inWorld((call, world) =>
			Effect.gen(function* () {
				const gone = yield* populate(call, "Late")
				const { workspace } = gone
				const runner = yield* SessionRunner
				const tenants = yield* TenantClient
				const open = (id: string) =>
					Effect.gen(function* () {
						const session_id = SessionId.make(id)
						const opened = yield* Effect.exit(
							runner.openSession({
								session_id,
								workspace_id: workspace,
								agent_id: gone.agent,
								agent_version: 1,
								environment_id: gone.environment_id,
								harness: "pi",
								model: "gpt-4o-mini",
								agent_default_model_spend_limit_micro_usd: null,
								title: "private title",
								metadata_json: "{}",
								resources: [],
								mcp_server_credentials: [],
								machine_credentials: [],
								vault_ids: [],
							}),
						)
						expect(Exit.isFailure(opened)).toBe(true)
						expect(world.sessionClient.storeFor(session_id).getSnapshot()).toBeNull()
						expect(yield* tenants.directory.lookupSessionDirectory(id)).toBeNull()
					})
				yield* tenants.directory.beginWorkspaceErasure(workspace, false)
				let page: WorkspaceDeletionStep | null = firstWorkspaceDeletionStep(workspace)
				while (page !== null && page.phase !== "automations") {
					page = yield* runWorkspaceDeletionStep(page)
				}
				yield* open("sess_during")
				while (page !== null) {
					page = yield* runWorkspaceDeletionStep(page)
				}
				yield* open("sess_after")
				expect(yield* remaining(workspace)).toEqual(PURGED)
				expect(
					yield* tenants.forTenant(workspace).createMemoryStoreV2({
						id: "memstore_late",
						workspace_id: workspace,
						name: "Late",
						description: "",
						metadata_json: "{}",
					}),
				).toEqual({ status: "erasing" })
			}),
		)
	},
)

it("answers a deleting workspace's download links as if their files were deleted", async () => {
	await inWorld((call) =>
		Effect.gen(function* () {
			const { fetch: apiFetch } = yield* makeApiHandler
			const workspace = WorkspaceId.make(
				idOf((yield* call("POST", "/v1/workspaces", { name: "Shared" })).body),
			)
			const headers = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: workspace }
			const shared = Effect.gen(function* () {
				const { file, artifact } = yield* upload(call, headers)
				const link = (
					path: string,
					target: { readonly version?: number; readonly file?: string },
				) =>
					Effect.map(
						call("POST", `${path}/links`, { expires_in_seconds: 900, ...target }, headers),
						({ body }) =>
							new URL(Schema.decodeUnknownSync(Schema.Struct({ url: Schema.String }))(body).url),
					)
				const links = [
					{ id: file, url: yield* link(`/v1/files/${file}`, {}) },
					{
						id: artifact,
						url: yield* link(`/v1/artifacts/${artifact}`, { version: 1, file: "a.txt" }),
					},
				]
				return { file, artifact, links }
			})
			const open = (links: ReadonlyArray<{ readonly id: string; readonly url: URL }>) =>
				Effect.forEach(links, ({ id, url: { pathname, search } }) =>
					Effect.gen(function* () {
						const res = yield* sendRequest(apiFetch, {
							method: "GET",
							path: pathname + search,
							headers: {},
						})
						if (res.status === 200) {
							return { status: res.status }
						}
						const body = yield* Effect.promise(() => res.text())
						return {
							status: res.status,
							error: body.replaceAll(id, "ID").replace(/"request_id":"[^"]*"/u, ""),
						}
					}),
				)
			const deleted = yield* shared
			const kept = yield* shared
			expect(yield* open(kept.links)).toEqual([{ status: 200 }, { status: 200 }])
			yield* call("DELETE", `/v1/files/${deleted.file}`, undefined, headers)
			yield* call("DELETE", `/v1/artifacts/${deleted.artifact}`, undefined, headers)
			const refused = yield* open(deleted.links)
			expect(refused).toMatchObject([{ status: 404 }, { status: 404 }])
			yield* call("POST", `/v1/workspaces/${workspace}/archive`)
			expect(yield* open(kept.links)).toEqual([{ status: 200 }, { status: 200 }])
			yield* (yield* TenantClient).directory.beginWorkspaceErasure(workspace, false)
			expect(yield* open(kept.links)).toEqual(refused)
		}),
	)
})

it("refuses a download link while its workspace cannot be read", async () => {
	await inWorld((call) =>
		Effect.gen(function* () {
			const tenants = yield* TenantClient
			const workspace = WorkspaceId.make(
				idOf((yield* call("POST", "/v1/workspaces", { name: "Shared" })).body),
			)
			const headers = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: workspace }
			const { file } = yield* upload(call, headers)
			const { body } = yield* call(
				"POST",
				`/v1/files/${file}/links`,
				{ expires_in_seconds: 900 },
				headers,
			)
			const { url } = yield* Schema.decodeUnknownEffect(Schema.Struct({ url: Schema.String }))(
				body,
			).pipe(Effect.orDie)
			const { pathname, search } = new URL(url)
			const { fetch: unreadable } = yield* makeApiHandler.pipe(
				Effect.provideService(TenantClient, {
					...tenants,
					directory: {
						...tenants.directory,
						getWorkspace: () => Effect.die(new Error("Unreadable workspace.")),
					},
				}),
			)
			const res = yield* sendRequest(unreadable, {
				method: "GET",
				path: pathname + search,
				headers: {},
			})
			expect(res.status).toBeGreaterThanOrEqual(500)
		}),
	)
})

// Where the release before this one can have left a deletion: at each page, and inside its last one.
it.each(["sessions", "runs", "vaults", "records", "file bytes", "usage"] as const)(
	"starts over a deletion the release before this one left at its %s",
	{ timeout: 60_000 },
	async (at) => {
		await inWorld((call, world) =>
			Effect.gen(function* () {
				const gone = yield* populate(call, "Upgraded")
				yield* upload(call, gone.headers)
				const { workspace } = gone
				const tenants = yield* TenantClient
				const tenant = tenants.forTenant(workspace)
				yield* tenants.directory.beginWorkspaceErasure(workspace, false)
				const phase = at === "file bytes" || at === "usage" ? "records" : at
				if (phase !== "sessions") {
					yield* (yield* SessionRunner).deleteSession(SessionId.make(gone.session), workspace)
				}
				if (phase === "vaults" || phase === "records") {
					yield* (yield* AutomationRunExecutor).requestCancel(gone.run)
				}
				if (phase === "records") {
					yield* tenant.deleteVault({ id: gone.vault, workspace_id: workspace })
				}
				if (at === "file bytes" || at === "usage") {
					yield* tenant.beginRecordErasure(workspace)
					expect(yield* tenant.eraseWorkspaceBytePage(workspace)).toHaveLength(2)
				}
				if (at === "usage") {
					world.tenantClient
						.dbFor(workspace)
						.exec("UPDATE workspace_byte_erasure SET usage_erased = 1; DELETE FROM usage_ledger")
				}
				let page: WorkspaceDeletionStep | null = {
					workspace_id: workspace,
					phase,
					after: null,
					step: 7,
				}
				while (page !== null) {
					const next: WorkspaceDeletionStep | null = yield* runWorkspaceDeletionStep(page)
					// the scheduler drops a page whose step is behind the one that asks for it
					expect(next?.step ?? Infinity).toBeGreaterThan(page.step)
					page = next
				}
				expect((yield* tenants.directory.getWorkspace(workspace))?.status).toBe("erased")
				expect(yield* remaining(workspace)).toEqual(PURGED)
				expect(yield* records(gone)).toEqual({
					agent: undefined,
					environment: undefined,
					store: undefined,
					refs: 0,
					automation: undefined,
					run: undefined,
				})
			}),
		)
	},
)

const ERASED_RECORDS = {
	agent: undefined,
	environment: undefined,
	store: undefined,
	refs: 0,
	automation: undefined,
	run: undefined,
}

/** What v0.0.9 does to delete a workspace, also when its last page meets an upgraded directory. */
const deleteAsV009 = (
	of: Effect.Success<ReturnType<typeof populate>>,
	world: ReturnType<typeof makePiDurableTestLayer>,
) =>
	Effect.gen(function* () {
		const { directory, forTenant } = yield* TenantClient
		const tenant = forTenant(of.workspace)
		yield* directory.beginWorkspaceErasure(of.workspace, false)
		yield* (yield* SessionRunner).deleteSession(SessionId.make(of.session), of.workspace)
		yield* (yield* AutomationRunExecutor).requestCancel(of.run)
		yield* tenant.deleteVault({ id: of.vault, workspace_id: of.workspace })
		for (const { id } of yield* tenant.listPendingVaultSeals()) {
			expect(yield* (yield* VaultCustodySettler).settleSeal(tenant, id)).toBe(true)
		}
		world.tenantClient
			.dbFor(of.workspace)
			.exec("DELETE FROM usage_ledger; DELETE FROM audit_records; DELETE FROM audit_chain_head")
		yield* directory.completeWorkspaceErasure(of.workspace)
		expect(yield* records(of)).toMatchObject({ agent: "A", store: "Notes", automation: "W" })
	})

it("erases what v0.0.9 left of a deleted workspace once, when its delete is sent again", async () => {
	await inWorld((call, world) =>
		Effect.gen(function* () {
			const gone = yield* populate(call, "Gone")
			const kept = yield* populate(call, "Kept")
			const { directory } = yield* TenantClient
			yield* deleteAsV009(gone, world)
			const before = yield* records(kept)

			// The page v0.0.9 may still have pending does not start it: only a new delete does.
			const pending = { workspace_id: gone.workspace, phase: "records", after: null } as const
			expect(yield* runWorkspaceDeletionStep({ ...pending, step: 7 })).toBeNull()
			expect(yield* records(gone)).toMatchObject({ agent: "A" })

			const resend = call("DELETE", `/v1/workspaces/${gone.workspace}`)
			expect(yield* resend).toEqual({
				status: 200,
				body: { id: gone.workspace, type: "workspace_deleted" },
			})
			expect(yield* remaining(gone.workspace)).toEqual(PURGED)
			expect(yield* records(gone)).toEqual(ERASED_RECORDS)
			expect(yield* directory.getWorkspace(gone.workspace)).toMatchObject({
				status: "erased",
				records_erased: true,
			})
			expect(yield* records(kept)).toEqual(before)

			expect((yield* resend).status).toBe(200)
			expect(yield* records(gone)).toEqual(ERASED_RECORDS)
			expect(yield* records(kept)).toEqual(before)
			const deletions = yield* call("GET", "/v1/audit?action=workspace.deleted")
			expect(deletions.body).toMatchObject({ data: [] })
		}),
	)
})

it("goes on with that second deletion where it was cut", async () => {
	await inWorld((call, world) =>
		Effect.gen(function* () {
			const gone = yield* populate(call, "Gone")
			const { directory } = yield* TenantClient
			yield* deleteAsV009(gone, world)
			let page: WorkspaceDeletionStep | null = firstWorkspaceDeletionStep(gone.workspace)
			while (page !== null) {
				expect(yield* directory.getWorkspace(gone.workspace)).toMatchObject({
					status: "erased",
					records_erased: false,
				})
				yield* runWorkspaceDeletionStep(page)
				page = yield* runWorkspaceDeletionStep(page)
			}
			expect(yield* records(gone)).toEqual(ERASED_RECORDS)
			expect((yield* directory.getWorkspace(gone.workspace))?.records_erased).toBe(true)
		}),
	)
})

it("starts no deletion in a workspace that nobody deleted", async () => {
	await inWorld((call) =>
		Effect.gen(function* () {
			const { directory } = yield* TenantClient
			const active = yield* populate(call, "Active")
			const paused = yield* populate(call, "Paused")
			const archived = yield* populate(call, "Archived")
			const at = (of: typeof active) => `/v1/workspaces/${of.workspace}`
			expect((yield* call("POST", at(paused), { admission: { new_work: "paused" } })).status).toBe(
				200,
			)
			expect((yield* call("POST", `${at(archived)}/archive`)).status).toBe(200)
			const seen = Effect.all([
				...[active, paused, archived].map((of) =>
					Effect.all([records(of), remaining(of.workspace)]),
				),
				directory.listWorkspaces({ include_archived: true }),
			])
			const before = yield* seen
			for (const workspace of [
				active.workspace,
				paused.workspace,
				archived.workspace,
				WorkspaceId.make(DEFAULT_WORKSPACE_ID),
			]) {
				expect(yield* runWorkspaceDeletionStep(firstWorkspaceDeletionStep(workspace))).toBeNull()
			}
			expect(yield* seen).toEqual(before)
			expect((yield* call("DELETE", `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`)).status).toBe(409)
			expect(yield* seen).toEqual(before)
		}),
	)
})

it("never gives a deleted workspace's id to a new one", async () => {
	await inWorld((call, world) =>
		Effect.gen(function* () {
			const { directory } = yield* TenantClient
			const keyed = { ...AUTH_HEADERS, "idempotency-key": "one-workspace" }
			const create = (name: string) => call("POST", "/v1/workspaces", { name }, keyed)
			const id = idOf((yield* create("First")).body)
			expect((yield* call("DELETE", `/v1/workspaces/${id}`)).status).toBe(200)
			expect((yield* create("First")).status).toBe(404)
			// The key's record is pruned in time; the id that comes from the key stays taken.
			world.tenantClient.dbFor(DEFAULT_WORKSPACE_ID).exec("DELETE FROM idempotency_keys")
			for (const name of ["First", "Second"]) {
				expect((yield* create(name)).status).toBe(409)
			}
			expect(
				yield* directory.createWorkspace({
					id,
					name: "Direct",
					description: "",
					metadata_json: "{}",
				}),
			).toEqual({ ok: false, error: "already_exists" })
			expect((yield* directory.getWorkspace(id))?.status).toBe("erased")
		}),
	)
})

it(
	"keeps nothing written late to an erased automation, by a script still running or by any call",
	{ timeout: 60_000 },
	async () => {
		const started = Promise.withResolvers<void>()
		const answers = Promise.withResolvers<void>()
		await inWorld((call) =>
			Effect.gen(function* () {
				const gone = yield* populate(call, "Script")
				const { workspace } = gone
				const made = yield* call(
					"POST",
					"/v1/automations",
					{
						name: "P",
						start: "c",
						nodes: {
							c: { type: "code", script: "return 1", then: { out: "end", error: null } },
							end: { type: "end", result: "D" },
						},
					},
					gone.headers,
				)
				expect(made.status, JSON.stringify(made.body)).toBe(201)
				const automation_id = AutomationId.make(idOf(made.body))
				const executor = yield* makeAutomationRunExecutor.pipe(
					Effect.provideService(WorkflowCode, {
						run: () =>
							Effect.promise(async () => {
								started.resolve()
								await answers.promise
								return { output: "x", state_writes: { set: { note: "private" }, delete: [] } }
							}),
					}),
				)
				yield* executor.startRun({ automation_id, workspace_id: workspace, trigger_type: "manual" })
				yield* Effect.promise(() => started.promise)
				const elsewhere = yield* makeAutomationRunExecutor
				yield* eraseWorkspace(workspace).pipe(
					Effect.provideService(AutomationRunExecutor, elsewhere),
				)
				answers.resolve()
				yield* Effect.promise(
					() =>
						new Promise<void>((resolve) => {
							setTimeout(resolve, 500)
						}),
				)
				const object = (yield* AutomationClient).forAutomation(automation_id)
				expect(yield* object.getStateValues()).toEqual({})
				const definition = {
					name: "private",
					description: null,
					agent_id: "",
					agent_version: 0,
					environment_id: "",
					text: "private",
					schedule_json: null,
					graph_json: "{}",
					polling_json: null,
					platform_config_json: null,
					session_inputs_json: "{}",
				}
				for (const write of [
					object.setStateValue("k", "private"),
					object.upsertConfig({
						automationId: automation_id,
						tenantId: workspace,
						name: "private",
						status: "active",
						graphJson: "{}",
					}),
					object.patchDetails({ description: "private" }),
					object.recordVersion({ ...definition, version: 1 }),
					object.setPollingCursor("k", "private"),
					object.setSessionCursor("k", "private"),
					object.setSamplePin("private"),
					object.setDecisionFeedback("k", "private"),
					object.recordMcpEventFiring({
						firing_id: "firing",
						subscription_id: "sub",
						event_id: "event",
						run_id: null,
						payload_json: "private",
						status: "pending",
					}),
				]) {
					expect(Exit.isFailure(yield* Effect.exit(write))).toBe(true)
				}
				expect(yield* object.getConfig()).toBeNull()
				expect((yield* object.getDetails()).description).toBeNull()
				expect(yield* object.listVersions()).toEqual([])
				expect(yield* object.listMcpEventFirings("sub", 5)).toEqual([])
			}),
		)
	},
)

it(
	"keeps a run's branches when its object still runs the release before this one",
	{ timeout: 60_000 },
	async () => {
		await inWorld((call) =>
			Effect.gen(function* () {
				const gone = yield* populate(call, "Lagging run")
				const automations = yield* AutomationClient
				const run = automations.forRun(gone.run)
				yield* run.openForkBranch("wfbranch_1", "fork")
				// The release before this one deleted the branches with the run and answered nothing.
				const before = {
					...run,
					erase: () => Effect.asVoid(run.eraseWithBranches()),
					eraseWithBranches: () => Effect.die(new ObjectUpdating({ method: "eraseWithBranches" })),
				}
				const executor = yield* makeAutomationRunExecutor.pipe(
					Effect.provideService(AutomationClient, {
						...automations,
						forRun: (id) => (id === gone.run ? before : automations.forRun(id)),
					}),
				)
				expect(Exit.isFailure(yield* Effect.exit(executor.eraseRun(gone.run)))).toBe(true)
				expect(yield* run.getRun()).not.toBeNull()
				expect(yield* run.listForkBranches("fork")).toHaveLength(1)
				yield* (yield* AutomationRunExecutor).eraseRun(gone.run)
				expect(yield* run.getRun()).toBeNull()
			}),
		)
	},
)

it(
	"creates an automation while the workspace's object still runs the release before this one",
	{ timeout: 60_000 },
	async () => {
		await inWorld((call) =>
			Effect.gen(function* () {
				const workspace = idOf((yield* call("POST", "/v1/workspaces", { name: "Live" })).body)
				const headers = {
					...AUTH_HEADERS,
					[WORKSPACE_HEADER]: workspace,
					"idempotency-key": "lagging",
				}
				const tenants = yield* TenantClient
				const { fetch: lagging } = yield* makeApiHandler.pipe(
					Effect.provideService(TenantClient, {
						...tenants,
						forTenant: (id) => {
							const tenant = tenants.forTenant(id)
							return {
								...tenant,
								recordListingRows: (rows, links) =>
									Effect.as(tenant.recordListingRows(rows, links), undefined as unknown as boolean),
							}
						},
					}),
				)
				const body = { name: "A", start: "end", nodes: { end: { type: "end", result: "D" } } }
				const created = yield* sendRequest(lagging, {
					method: "POST",
					path: "/v1/automations",
					body,
					headers,
				})
				expect(created.status).toBe(201)
				const id = idOf(yield* Effect.promise(() => created.json()))
				const again = yield* call("POST", "/v1/automations", body, headers)
				expect([again.status, idOf(again.body)]).toEqual([201, id])
				const listed = yield* call("GET", "/v1/automations", undefined, headers)
				expect(listed.body).toMatchObject({ data: [{ id }] })
			}),
		)
	},
)

type Tenant = ReturnType<TenantClient["Service"]["forTenant"]>
type Hold = <Args extends ReadonlyArray<unknown>, A, E>(
	call: (...args: Args) => Effect.Effect<A, E>,
) => (...args: Args) => Effect.Effect<A, E>
interface InFlight {
	readonly kind: string
	readonly path: string
	readonly body: object
	/** the tenant write this request waits at; a session waits as it opens */
	readonly at?: (tenant: Tenant, hold: Hold) => Partial<Tenant>
	/** the request waits before the object writes and lists the Automation */
	readonly atCreate?: boolean
}
const automationBody = {
	name: "private",
	start: "end",
	nodes: { end: { type: "end", result: "private" } },
}
const inFlight = [
	{
		kind: "agent",
		path: "/v1/agents",
		body: { name: "private", model: "gpt-4o-mini", system: "private" },
		at: (tenant, hold) => ({ createAgentV2: hold(tenant.createAgentV2) }),
	},
	{
		kind: "environment",
		path: "/v1/environments",
		body: { name: "private" },
		at: (tenant, hold) => ({ createEnvironmentV2: hold(tenant.createEnvironmentV2) }),
	},
	{
		kind: "vault",
		path: "/v1/vaults",
		body: { display_name: "private" },
		at: (tenant, hold) => ({ createVault: hold(tenant.createVault) }),
	},
	{
		kind: "memory store",
		path: "/v1/memory_stores",
		body: { name: "private" },
		at: (tenant, hold) => ({ createMemoryStoreV2: hold(tenant.createMemoryStoreV2) }),
	},
	{
		kind: "automation",
		path: "/v1/automations",
		body: automationBody,
		at: (tenant, hold) => ({ pageListingRows: hold(tenant.pageListingRows) }),
	},
	{
		kind: "written automation",
		path: "/v1/automations",
		body: automationBody,
		at: () => ({}),
		atCreate: true,
	},
	{ kind: "session", path: "/v1/sessions", body: { title: "private" } },
] satisfies ReadonlyArray<InFlight>

it.each(inFlight.flatMap((request) => ["during", "after"].map((when) => ({ ...request, when }))))(
	"refuses to create a workspace $kind that arrives $when its deletion",
	{ timeout: 60_000 },
	async ({ path, body, at, atCreate, when }) => {
		await inWorld((call, world) =>
			Effect.gen(function* () {
				const gone = yield* populate(call, "Flight")
				const { workspace } = gone
				const reached = Promise.withResolvers<void>()
				const go = Promise.withResolvers<void>()
				const hold: Hold =
					(real) =>
					(...args) =>
						Effect.andThen(
							Effect.promise(() => {
								reached.resolve()
								return go.promise
							}),
							Effect.suspend(() => real(...args)),
						)
				const tenants = yield* TenantClient
				const automations = yield* AutomationClient
				const runner = yield* SessionRunner
				const opened = new Set<string>()
				const { fetch: slow } = yield* makeApiHandler.pipe(
					Effect.provideService(TenantClient, {
						...tenants,
						forTenant: (id) => {
							const tenant = tenants.forTenant(id)
							return { ...tenant, ...at?.(tenant, hold) }
						},
					}),
					Effect.provideService(SessionRunner, {
						...runner,
						openSession: at === undefined ? hold(runner.openSession) : runner.openSession,
					}),
					Effect.provideService(AutomationClient, {
						...automations,
						forAutomation: (id) => {
							opened.add(id)
							const automation = automations.forAutomation(id)
							return atCreate === true
								? { ...automation, create: hold(automation.create) }
								: automation
						},
					}),
				)
				const pending = yield* Effect.forkChild(
					sendRequest(slow, {
						method: "POST",
						path,
						body:
							at === undefined
								? { ...body, agent: gone.agent, environment_id: gone.environment_id }
								: body,
						headers: { ...gone.headers },
					}).pipe(Effect.scoped),
				)
				yield* Effect.promise(() => reached.promise)
				yield* tenants.directory.beginWorkspaceErasure(workspace, false)
				let page: WorkspaceDeletionStep | null = firstWorkspaceDeletionStep(workspace)
				while (page !== null && (when === "after" || page.phase !== "records")) {
					page = yield* runWorkspaceDeletionStep(page)
				}
				go.resolve()
				const response = yield* Fiber.join(pending)
				expect([response.status, yield* Effect.promise(() => response.json())]).toMatchObject([
					409,
					{ error: { message: `Workspace ${workspace} is being erased.` } },
				])
				while (page !== null) {
					page = yield* runWorkspaceDeletionStep(page)
				}
				const db = world.tenantClient.dbFor(workspace)
				const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
				for (const { name } of tables) {
					expect(
						JSON.stringify(db.prepare(`SELECT * FROM "${String(name)}"`).all()),
						String(name),
					).not.toContain("private")
				}
				for (const id of opened) {
					expect(yield* automations.forAutomation(id).getConfig()).toBeNull()
				}
			}),
		)
	},
)

it(
	"erases the history of a memory store deleted before its workspace",
	{ timeout: 60_000 },
	async () => {
		await inWorld((call) =>
			Effect.gen(function* () {
				const gone = yield* populate(call, "Old")
				// As the release before this one left it: the store marked and unlisted, its versions kept.
				const tenant = (yield* TenantClient).forTenant(gone.workspace)
				const old = yield* tenant.deleteMemoryStorePage(gone.workspace, null, 10)
				expect(old.map(({ id }) => id)).toContain(gone.store)
				yield* tenant.recordListingRows(
					old.map((store) => memoryStoreListingRow(store, DELETED)),
					[],
				)
				const versions = (yield* RepoClient).forLineage(gone.lineage)
				expect(yield* versions.listRefs()).toHaveLength(1)
				yield* eraseWorkspace(gone.workspace)
				expect(yield* versions.listRefs()).toEqual([])
			}),
		)
	},
)
