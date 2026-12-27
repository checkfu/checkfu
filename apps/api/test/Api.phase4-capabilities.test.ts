import { AutomationId } from "@checkfu/domain/Automation"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import { commitAutomationUserState } from "../src/Workflow/AutomationRunRecords.ts"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import {
	AgentId,
	AuditExportResponse,
	DEFAULT_WORKSPACE_ID,
	SessionId,
	WORKSPACE_HEADER,
} from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import {
	AUDIT_CHRONOLOGICAL_PAGE_SIZE,
	AuditStore,
	appendWorkspaceAudit,
	makeWorkspaceAuditVerifier,
} from "../src/Audit/AuditStore.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import { workspaceBudgetAdmission } from "../src/Usage/UsageStore.ts"
import {
	AUTH_HEADERS,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendRequest,
} from "./helpers/ApiHarness.ts"

const callApi =
	(apiFetch: Parameters<typeof sendRequest>[0]) =>
	(
		method: string,
		path: string,
		payload?: unknown,
		headers: Readonly<Record<string, string>> = AUTH_HEADERS,
	) =>
		Effect.gen(function* () {
			const res = yield* sendRequest(apiFetch, {
				method,
				path,
				...(payload === undefined ? {} : { body: payload }),
				headers: { ...headers },
			})
			return {
				status: res.status,
				body: res.status === 204 ? null : yield* Effect.promise(() => res.json()),
			}
		})

it("keeps audit export and verification at their starting sequence while new activity arrives", async () => {
	const harness = makePiDurableTestLayer(async (model) =>
		makeAssistantReply(model, null, "ok", 1, 1),
	)
	const append = appendWorkspaceAudit({
		workspace_id: DEFAULT_WORKSPACE_ID,
		action: "activity.exported",
		resource_id: DEFAULT_WORKSPACE_ID,
	})
	const readExport = Schema.decodeUnknownEffect(Schema.toCodecJson(AuditExportResponse))
	try {
		await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch } = yield* makeApiHandler
				const get = (path: string) =>
					sendRequest(fetch, { method: "GET", path, headers: AUTH_HEADERS })
				const path = "/v1/audit/export?action=activity.exported"
				const empty = yield* get(path)
				const total = AUDIT_CHRONOLOGICAL_PAGE_SIZE + 1
				for (let i = 0; i < total; i++) {
					yield* append
				}
				expect(yield* readExport(yield* Effect.promise(() => empty.json()))).toMatchObject({
					head_sequence: 0,
					records: [],
				})

				const pending = yield* get(path)
				expect(pending.status).toBe(200)
				yield* appendWorkspaceAudit({
					workspace_id: DEFAULT_WORKSPACE_ID,
					action: "activity.listed",
					resource_id: DEFAULT_WORKSPACE_ID,
				})
				const filtered = yield* get(path)
				const activity = yield* get("/v1/activity/export")
				expect(activity.status).toBe(200)
				yield* Effect.promise(() => activity.text())
				const exported = yield* readExport(yield* Effect.promise(() => pending.json()))
				expect(exported.head_sequence).toBe(total)
				expect(exported.records.map(({ sequence }) => sequence)).toEqual(
					Array.from({ length: total }, (_, index) => index + 1),
				)
				expect(exported.records.at(-1)?.head_hash).toBe(exported.head_hash)

				const subset = yield* readExport(yield* Effect.promise(() => filtered.json()))
				expect(subset.head_sequence).toBe(total + 1)
				expect(subset.records).toEqual(exported.records)

				const store = yield* AuditStore
				const verify = yield* makeWorkspaceAuditVerifier.pipe(
					Effect.provideService(AuditStore, {
						...store,
						listChronologicalPage: (id, options) => {
							const page = store.listChronologicalPage(id, options)
							return options?.after_sequence === AUDIT_CHRONOLOGICAL_PAGE_SIZE
								? Effect.andThen(append, page)
								: page
						},
					}),
				)
				expect(yield* verify(DEFAULT_WORKSPACE_ID)).toMatchObject({
					valid: true,
					head_sequence: total + 2,
					checked_records: total + 2,
				})
				const next = yield* callApi(fetch)("GET", "/v1/audit/verify")
				expect(next.body).toMatchObject({
					valid: true,
					head_sequence: total + 3,
					checked_records: total + 3,
				})
			}).pipe(Effect.scoped, Effect.provide(harness.layer)),
		)
	} finally {
		await harness.closeAll()
	}
})

describe("Phase 3B + 4A-4E OSS capabilities", () => {
	it("enforces workspace-scoped named API keys, tracks usage/budgets, verifies tamper-evident audit chains, and isolates workspace automations", async () => {
		const deliveredCustomEvents: Array<{ readonly url: string; readonly body: string }> = []
		const harness = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			{
				webhookAutoDrain: true,
				webhookSender: {
					send: ({ url, body }) => {
						deliveredCustomEvents.push({ url, body })
						return Effect.succeed({ kind: "response" as const, status: 200 })
					},
				},
			},
		)
		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const call = callApi(apiFetch)

					// 1. Create two workspaces
					const wsARes = yield* call("POST", "/v1/workspaces", { name: "Alpha" })
					expect(wsARes.status).toBe(201)
					const wsA = (wsARes.body as { readonly id: string }).id as WorkspaceId

					const wsBRes = yield* call("POST", "/v1/workspaces", { name: "Beta" })
					expect(wsBRes.status).toBe(201)
					const wsB = (wsBRes.body as { readonly id: string }).id as WorkspaceId

					// 2. 4B — Create workspace-scoped named API key for Alpha
					const scopedKeyRes = yield* call("POST", "/v1/api_keys", {
						name: "Alpha Key",
						workspace_id: wsA,
					})
					expect(scopedKeyRes.status).toBe(201)
					const scopedKey = scopedKeyRes.body as {
						readonly id: string
						readonly workspace_id: string | null
						readonly secret: string
					}
					expect(scopedKey.workspace_id).toBe(wsA)

					// Filter API keys by workspace_id
					const filteredKeys = yield* call("GET", `/v1/api_keys?workspace_id=${wsA}`)
					expect(filteredKeys.status).toBe(200)
					expect(
						(
							filteredKeys.body as { readonly data: ReadonlyArray<{ readonly id: string }> }
						).data.map((k) => k.id),
					).toEqual([scopedKey.id])

					// Scoped key works on Alpha (and defaults to Alpha when header omitted)
					const agentARes = yield* call(
						"POST",
						"/v1/agents",
						{ name: "Alpha Agent", model: "claude-sonnet-4-6" },
						{ authorization: `Bearer ${scopedKey.secret}` },
					)
					expect(agentARes.status).toBe(201)
					const agentAId = (agentARes.body as { readonly id: string }).id

					// Verify agent was placed in Alpha, not Default
					const defaultAgents = yield* call("GET", "/v1/agents")
					expect(
						(defaultAgents.body as { readonly data: ReadonlyArray<{ readonly id: string }> }).data,
					).toEqual([])
					const alphaAgents = yield* call("GET", "/v1/agents", undefined, {
						...AUTH_HEADERS,
						[WORKSPACE_HEADER]: wsA,
					})
					expect(
						(
							alphaAgents.body as { readonly data: ReadonlyArray<{ readonly id: string }> }
						).data.map((a) => a.id),
					).toEqual([agentAId])

					// Scoped key is rejected with 403 when targeting Beta
					const crossTenant = yield* call("GET", "/v1/agents", undefined, {
						authorization: `Bearer ${scopedKey.secret}`,
						[WORKSPACE_HEADER]: wsB,
					})
					expect(crossTenant.status).toBe(403)

					// 3. 4A — Budgets + Usage rollups + hard-block check
					const wsAHeaders = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: wsA }
					const envARes = yield* call("POST", "/v1/environments", { name: "Alpha Env" }, wsAHeaders)
					expect(envARes.status).toBe(201)
					const envAId = (envARes.body as { readonly id: string }).id

					const sessARes = yield* call(
						"POST",
						"/v1/sessions",
						{ agent: agentAId, environment_id: envAId },
						wsAHeaders,
					)
					expect(sessARes.status).toBe(201)
					const sessAId = (sessARes.body as { readonly id: string }).id

					const budgetRes = yield* call(
						"POST",
						"/v1/budgets",
						{
							name: "Alpha Monthly Cap",
							scope_kind: "workspace",
							metric: "total_spend_micro_usd",
							window_kind: "monthly",
							soft_limit: 500,
							hard_limit: 1000,
							action: "block",
						},
						wsAHeaders,
					)
					expect(budgetRes.status).toBe(201)
					const budgetId = (budgetRes.body as { readonly id: string }).id

					// A storage budget counts the whole workspace and only alerts.
					const storage = { name: "Alpha Stored", metric: "storage_bytes", hard_limit: 1_048_576 }
					expect(
						(yield* call(
							"POST",
							"/v1/budgets",
							{ ...storage, scope_kind: "agent", scope_resource_id: agentAId },
							wsAHeaders,
						)).status,
					).toBe(400)
					expect(
						(yield* call("POST", "/v1/budgets", { ...storage, action: "block" }, wsAHeaders))
							.status,
					).toBe(400)
					const betaAgent = yield* call(
						"POST",
						"/v1/agents",
						{ name: "Beta Agent", model: "claude-sonnet-4-6" },
						{ ...AUTH_HEADERS, [WORKSPACE_HEADER]: wsB },
					)
					expect(betaAgent.status).toBe(201)
					for (const [scope_kind, scope_resource_id] of [
						["agent", "agent_missing"],
						["agent", (betaAgent.body as { readonly id: string }).id],
						["session", "sess_missing"],
						["session", "sess/missing"],
					]) {
						expect(
							yield* call(
								"POST",
								"/v1/budgets",
								{ name: "Typo", scope_kind, scope_resource_id, hard_limit: 1000 },
								wsAHeaders,
							),
						).toMatchObject({ status: 404, body: { error: { resource_id: scope_resource_id } } })
					}
					const storageRes = yield* call("POST", "/v1/budgets", storage, wsAHeaders)
					expect(storageRes.status).toBe(201)
					expect(storageRes.body).toMatchObject({
						metric: "storage_bytes",
						action: "alert",
						spent_units: 0,
					})
					expect(
						(yield* call(
							"POST",
							`/v1/budgets/${(storageRes.body as { readonly id: string }).id}`,
							{ action: "block" },
							wsAHeaders,
						)).status,
					).toBe(400)

					const nowMs = yield* Clock.currentTimeMillis
					expect(
						yield* workspaceBudgetAdmission({
							workspaceId: wsA,
							agentId: agentAId,
							sessionId: sessAId,
							nowMs,
						}),
					).toBe("guarded")

					// A settlement writes the usage row and debits the budget; delivering it again changes nothing.
					const tenants = yield* TenantClient
					const settlement = {
						id: "mreq_1",
						actor: "alice",
						workspace_id: wsA,
						session_id: SessionId.make(sessAId),
						agent_id: AgentId.make(agentAId),
						model: "claude-sonnet-4-6",
						input_tokens: 100,
						output_tokens: 50,
						total_tokens: 150,
						cost_micro_usd: 1200,
						occurred_at_ms: nowMs,
					}
					yield* harness.usageStore.service.record({
						...settlement,
						automation_id: null,
						automation_run_id: null,
					})
					yield* tenants.forTenant(wsA).recordUsageSettlement(settlement)
					expect(
						yield* call("GET", `/v1/budgets/${budgetId}`, undefined, wsAHeaders),
					).toMatchObject({ status: 200, body: { spent_units: 1200 } })
					yield* tenants.forTenant(wsA).recordUsageSettlement(settlement)
					expect(
						yield* call("GET", `/v1/budgets/${budgetId}`, undefined, wsAHeaders),
					).toMatchObject({
						status: 200,
						body: { spent_units: 1200 },
					})

					// A settlement delivered again after a budget was created is not that budget's spend.
					yield* Effect.sleep("5 millis")
					const laterBudget = yield* call(
						"POST",
						"/v1/budgets",
						{
							name: "Budget created after settlement",
							scope_kind: "workspace",
							metric: "total_spend_micro_usd",
							window_kind: "monthly",
							soft_limit: 500,
							hard_limit: 1000,
							action: "block",
						},
						wsAHeaders,
					)
					expect(laterBudget.status).toBe(201)
					const laterBudgetId = (laterBudget.body as { readonly id: string }).id
					yield* tenants.forTenant(wsA).recordUsageSettlement(settlement)
					expect(
						yield* call("GET", `/v1/budgets/${laterBudgetId}`, undefined, wsAHeaders),
					).toMatchObject({ status: 200, body: { spent_units: 0 } })

					const debit = {
						agent_id: agentAId,
						session_id: sessAId,
						total_tokens: 150,
						record_spend: true,
						check_runaway: false,
						max_count: 100,
					}
					const betaBudgetHeaders = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: wsB }
					const betaBudget = yield* call(
						"POST",
						"/v1/budgets",
						{
							name: "Paused during settlement",
							scope_kind: "workspace",
							metric: "total_spend_micro_usd",
							window_kind: "monthly",
							soft_limit: 500,
							hard_limit: 1000,
							action: "block",
						},
						betaBudgetHeaders,
					)
					expect(betaBudget.status).toBe(201)
					const betaBudgetId = (betaBudget.body as { readonly id: string }).id
					const betaBudgetPath = `/v1/budgets/${betaBudgetId}`
					expect(
						(yield* call("POST", betaBudgetPath + "/pause", undefined, betaBudgetHeaders)).status,
					).toBe(200)
					const whilePaused = {
						...debit,
						workspace_id: wsB,
						request_id: "mreq_settled_while_paused",
						cost_micro_usd: 1200,
						now_ms: yield* Clock.currentTimeMillis,
					}
					yield* tenants.forTenant(wsB).settleWorkspaceBudgets(whilePaused)
					expect(yield* call("GET", betaBudgetPath, undefined, betaBudgetHeaders)).toMatchObject({
						status: 200,
						body: { spent_units: 0 },
					})
					// Delivered again after the budget resumed, it is still not the budget's spend.
					yield* Effect.sleep("5 millis")
					expect(
						(yield* call("POST", betaBudgetPath + "/resume", undefined, betaBudgetHeaders)).status,
					).toBe(200)
					yield* tenants.forTenant(wsB).settleWorkspaceBudgets(whilePaused)
					expect(yield* call("GET", betaBudgetPath, undefined, betaBudgetHeaders)).toMatchObject({
						status: 200,
						body: { spent_units: 0 },
					})
					yield* tenants.forTenant(wsB).settleWorkspaceBudgets({
						...whilePaused,
						request_id: "mreq_settled_after_resume",
						cost_micro_usd: 300,
						now_ms: yield* Clock.currentTimeMillis,
					})
					expect(yield* call("GET", betaBudgetPath, undefined, betaBudgetHeaders)).toMatchObject({
						status: 200,
						body: { spent_units: 300 },
					})

					// A debit from an earlier window leaves this window's count alone.
					const previousMonth = DateTime.makeUnsafe(nowMs).pipe(
						DateTime.startOf("month"),
						DateTime.subtract({ months: 1 }),
						DateTime.toEpochMillis,
					)
					yield* tenants.forTenant(wsA).settleWorkspaceBudgets({
						...debit,
						workspace_id: wsA,
						request_id: "mreq_prior_period",
						cost_micro_usd: 900,
						now_ms: previousMonth,
					})
					expect(
						yield* call("GET", `/v1/budgets/${budgetId}`, undefined, wsAHeaders),
					).toMatchObject({ status: 200, body: { spent_units: 1200 } })

					// Hard limit reached -> now blocked!
					expect(
						yield* workspaceBudgetAdmission({
							workspaceId: wsA,
							agentId: agentAId,
							sessionId: sessAId,
							nowMs,
						}),
					).toBe("blocked")

					// Pause budget -> no longer blocked; the budget created after settlement still applies.
					const paused = yield* call("POST", `/v1/budgets/${budgetId}/pause`, undefined, wsAHeaders)
					expect(paused.status).toBe(200)
					expect((paused.body as { readonly status: string }).status).toBe("paused")
					expect(
						yield* workspaceBudgetAdmission({
							workspaceId: wsA,
							agentId: agentAId,
							sessionId: sessAId,
							nowMs,
						}),
					).toBe("guarded")

					// Query /v1/usage and /v1/usage/series
					const usageRes = yield* call("GET", "/v1/usage", undefined, wsAHeaders)
					expect(usageRes.status).toBe(200)
					expect(
						(usageRes.body as { readonly totals: { readonly cost_micro_usd: number } }).totals
							.cost_micro_usd,
					).toBe(1200)

					const seriesRes = yield* call(
						"GET",
						"/v1/usage/series?granularity=day",
						undefined,
						wsAHeaders,
					)
					expect(seriesRes.status).toBe(200)
					expect(
						(seriesRes.body as { readonly buckets: ReadonlyArray<unknown> }).buckets.length,
					).toBe(1)

					yield* harness.usageStore.service.record({
						id: "auto_req_1",
						workspace_id: wsA,
						session_id: null,
						agent_id: null,
						automation_id: AutomationId.make("auto_spend"),
						automation_run_id: "arun_spend",
						model: "lab/small",
						input_tokens: 8,
						output_tokens: 3,
						total_tokens: 11,
						cost_micro_usd: 2500,
						occurred_at_ms: nowMs,
					})
					expect(
						yield* call("GET", "/v1/usage?automation_id=auto_spend", undefined, wsAHeaders),
					).toMatchObject({
						status: 200,
						body: {
							totals: { requests: 1, cost_micro_usd: 2500 },
							data: [
								{
									id: "auto_req_1",
									session_id: null,
									agent_id: null,
									automation_id: "auto_spend",
									automation_run_id: "arun_spend",
								},
							],
						},
					})

					const usagePage = (page = "") =>
						call("GET", `/v1/usage?limit=1${page}`, undefined, wsAHeaders)
					expect(yield* usagePage()).toMatchObject({
						status: 200,
						body: { data: [{ id: settlement.id }], next_page: `${nowMs}:${settlement.id}` },
					})
					expect(yield* usagePage(`&page=${nowMs}:${settlement.id}`)).toMatchObject({
						status: 200,
						body: { data: [{ id: "auto_req_1" }], next_page: null },
					})
					for (const token of [
						"",
						"no-such-page",
						"xyz:foo",
						"1:",
						":id",
						"1.5:id",
						"1e2:id",
						"9007199254740992:id",
					]) {
						expect(yield* usagePage(`&page=${token}`), token).toMatchObject({
							status: 400,
							body: { error: { message: expect.stringContaining("next_page") } },
						})
					}

					expect(
						yield* call("GET", "/v1/usage?group_by=actor", undefined, wsAHeaders),
					).toMatchObject({
						status: 200,
						body: {
							groups: [
								{ key: null, requests: 1, cost_micro_usd: 2500 },
								{ key: "alice", requests: 1, cost_micro_usd: 1200 },
							],
						},
					})
					const byAgent = yield* call("GET", "/v1/usage?group_by=agent", undefined, wsAHeaders)
					expect(byAgent).toMatchObject({
						status: 200,
						body: {
							totals: { cost_micro_usd: 3700 },
							groups: [
								{ key: null, requests: 1, cost_micro_usd: 2500 },
								{ key: agentAId, cost_micro_usd: 1200 },
							],
						},
					})

					// A request of unknown price is counted apart: the cost is the known cost.
					yield* harness.usageStore.service.record({
						id: "mreq_unpriced",
						workspace_id: wsA,
						session_id: SessionId.make(sessAId),
						agent_id: AgentId.make(agentAId),
						automation_id: null,
						automation_run_id: null,
						model: "custom/fake-1",
						input_tokens: 10,
						output_tokens: 5,
						total_tokens: 15,
						cost_micro_usd: 0,
						unpriced: true,
						occurred_at_ms: nowMs,
					})
					const bySession = yield* call(
						"GET",
						`/v1/usage?session_id=${sessAId}`,
						undefined,
						wsAHeaders,
					)
					expect(bySession).toMatchObject({
						status: 200,
						body: { totals: { requests: 2, unpriced_requests: 1, cost_micro_usd: 1200 } },
					})
					expect(
						(bySession.body as { readonly data: ReadonlyArray<{ readonly id: string }> }).data.map(
							(entry) => [entry.id, (entry as { readonly unpriced?: boolean }).unpriced],
						),
					).toEqual(
						expect.arrayContaining([
							["mreq_unpriced", true],
							["mreq_1", false],
						]),
					)
					expect(
						yield* call(
							"GET",
							`/v1/usage/series?granularity=day&session_id=${sessAId}`,
							undefined,
							wsAHeaders,
						),
					).toMatchObject({
						status: 200,
						body: {
							totals: { requests: 2, unpriced_requests: 1, cost_micro_usd: 1200 },
							buckets: [{ requests: 2, unpriced_requests: 1, cost_micro_usd: 1200 }],
						},
					})
					expect(
						(yield* call("GET", "/v1/usage?group_by=team", undefined, wsAHeaders)).status,
					).toBe(400)
					for (const path of ["/v1/usage", "/v1/usage/series", "/v1/audit", "/v1/audit/export"]) {
						const inverted = yield* call(
							"GET",
							`${path}?from=2026-12-19T00:00:00Z&to=2026-12-18T00:00:00Z`,
							undefined,
							wsAHeaders,
						)
						expect([path, inverted.status, inverted.body.error?.message]).toEqual([
							path,
							400,
							"from must not be after to.",
						])
						const sameInstant = yield* call(
							"GET",
							`${path}?from=2026-12-19T00:00:00Z&to=2026-12-19T00:00:00Z`,
							undefined,
							wsAHeaders,
						)
						expect([path, sameInstant.status]).toEqual([path, 200])
						if (path === "/v1/audit") {
							expect(sameInstant.body.data).toEqual([])
						} else if (path === "/v1/audit/export") {
							expect(sameInstant.body.records).toEqual([])
						}
					}

					// 4. 4C — Audit chain list, verify, export, and tamper detection
					const auditList = yield* call("GET", "/v1/audit", undefined, wsAHeaders)
					expect(auditList.status).toBe(200)
					expect(
						(auditList.body as { readonly data: ReadonlyArray<unknown> }).data.length,
					).toBeGreaterThanOrEqual(3)

					const verifyOk = yield* call("GET", "/v1/audit/verify", undefined, wsAHeaders)
					expect(verifyOk.status).toBe(200)
					expect(verifyOk.body).toMatchObject({ valid: true, first_invalid_sequence: null })

					const decodeAuditExport = Schema.decodeUnknownEffect(
						Schema.toCodecJson(AuditExportResponse),
					)
					const exported = yield* call("GET", "/v1/audit/export", undefined, wsAHeaders)
					expect(exported.status).toBe(200)
					const decodedExport = yield* decodeAuditExport(exported.body)
					expect(decodedExport.format).toBe("json")
					expect(decodedExport.records.length).toBeGreaterThanOrEqual(3)

					// Empty filtered export streams valid empty records array
					const wsBHeaders = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: wsB }
					const initialWsBExport = yield* decodeAuditExport(
						(yield* call("GET", "/v1/audit/export", undefined, wsBHeaders)).body,
					)
					const emptyExport = yield* call(
						"GET",
						"/v1/audit/export?action=nonexistent.action",
						undefined,
						wsBHeaders,
					)
					expect(emptyExport.status).toBe(200)
					expect(yield* decodeAuditExport(emptyExport.body)).toMatchObject({
						workspace_id: wsB,
						format: "json",
						head_sequence: initialWsBExport.head_sequence,
						records: [],
					})

					// Multi-page streamed export (>250 records) with and without action filter
					const multiPageCount = AUDIT_CHRONOLOGICAL_PAGE_SIZE + 15
					for (let i = 0; i < multiPageCount; i += 1) {
						yield* appendWorkspaceAudit({
							workspace_id: wsB,
							action: i % 2 === 0 ? "custody.rewrapped" : "workspace.stop_requested",
							resource_id: `res_${i}`,
							detail: { index: i },
						})
					}
					const expectedTotalWsB = initialWsBExport.head_sequence + multiPageCount
					const auditPage = (page = "") =>
						call("GET", `/v1/audit?action=custody.rewrapped&limit=2${page}`, undefined, wsBHeaders)
					const first = yield* auditPage()
					expect(first).toMatchObject({
						status: 200,
						body: {
							data: [{ sequence: expectedTotalWsB }, { sequence: expectedTotalWsB - 2 }],
							next_page: String(expectedTotalWsB - 2),
						},
					})
					expect(yield* auditPage(`&page=${expectedTotalWsB - 2}`)).toMatchObject({
						status: 200,
						body: {
							data: [{ sequence: expectedTotalWsB - 4 }, { sequence: expectedTotalWsB - 6 }],
							next_page: String(expectedTotalWsB - 6),
						},
					})
					for (const token of [
						"no-such-page",
						"",
						"0",
						"-1",
						"1.5",
						"1e2",
						"0x10",
						"01",
						"%201",
						"9007199254740992",
					]) {
						expect(yield* auditPage(`&page=${token}`), token).toMatchObject({
							status: 400,
							body: { error: { message: expect.stringContaining("next_page") } },
						})
					}
					const multiExport = yield* call("GET", "/v1/audit/export", undefined, wsBHeaders)
					expect(multiExport.status).toBe(200)
					const decodedMulti = yield* decodeAuditExport(multiExport.body)
					expect(decodedMulti.head_sequence).toBe(expectedTotalWsB)
					expect(decodedMulti.records).toHaveLength(expectedTotalWsB)
					expect(decodedMulti.records[0]?.sequence).toBe(1)
					expect(decodedMulti.records.at(-1)?.sequence).toBe(expectedTotalWsB)

					const filteredExport = yield* call(
						"GET",
						"/v1/audit/export?action=custody.rewrapped",
						undefined,
						wsBHeaders,
					)
					expect(filteredExport.status).toBe(200)
					const decodedFiltered = yield* decodeAuditExport(filteredExport.body)
					expect(decodedFiltered.records).toHaveLength(Math.ceil(multiPageCount / 2))
					expect(decodedFiltered.records.every((r) => r.action === "custody.rewrapped")).toBe(true)

					const verifyMulti = yield* call("GET", "/v1/audit/verify", undefined, wsBHeaders)
					expect(verifyMulti.status).toBe(200)
					expect(verifyMulti.body).toMatchObject({
						valid: true,
						checked_records: expectedTotalWsB,
						head_sequence: expectedTotalWsB,
						first_invalid_sequence: null,
					})

					// Tamper with sequence 1 in AuditStore and verify detection
					const firstKey = `${wsA}:1`
					const origRow = harness.auditStore.rows.get(firstKey)
					expect(origRow).toBeDefined()
					if (origRow !== undefined) {
						harness.auditStore.rows.set(firstKey, { ...origRow, action: "tampered.action" })
					}
					const verifyTampered = yield* call("GET", "/v1/audit/verify", undefined, wsAHeaders)
					expect(verifyTampered.status).toBe(200)
					expect(verifyTampered.body).toMatchObject({
						valid: false,
						first_invalid_sequence: 1,
					})
					// Restore row so chain stays intact
					if (origRow !== undefined) {
						harness.auditStore.rows.set(firstKey, origRow)
					}

					// 5. 3B — Extensible OSS Webhooks (`publishCustom`)
					const whRes = yield* call(
						"POST",
						"/v1/webhooks",
						{
							url: "https://hooks.example.com/events",
							event_types: ["budget.threshold_reached"],
						},
						wsAHeaders,
					)
					expect(whRes.status).toBe(201)
					const webhookEvents = yield* WebhookEvents
					expect(webhookEvents.publishCustom).toBeDefined()
					if (webhookEvents.publishCustom !== undefined) {
						yield* webhookEvents.publishCustom({
							event_id: "wevt_custom_budget_1",
							event_type: "budget.threshold_reached",
							resource_type: "budget",
							resource_id: budgetId,
							workspace_id: wsA,
							occurred_at: yield* Clock.currentTimeMillis,
							data: { budget_id: budgetId, spent_units: 1200 },
						})
					}
					expect(
						deliveredCustomEvents.some((e) => e.body.includes("budget.threshold_reached")),
					).toBe(true)

					// 6. Workspace isolation for automation state, samples, and drafts
					const graph = { start: "done", nodes: { done: { type: "end" } } }
					const savedWorkflow = yield* call(
						"POST",
						"/v1/automations",
						{
							name: "Workspace workflow state",
							...graph,
						},
						wsAHeaders,
					)
					expect(savedWorkflow.status).toBe(201)
					const automation_id = AutomationId.make(
						(savedWorkflow.body as { readonly id: string }).id,
					)
					const statePath = `/v1/automations/${automation_id}/state`
					const automations = yield* AutomationClient
					const autoStub = automations.forAutomation(automation_id)
					const committed = yield* commitAutomationUserState(autoStub, "run/step", 0, {
						n: 42,
					})
					expect(committed).toEqual({ ok: true, revision: 1 })
					expect(yield* call("GET", statePath, undefined, wsAHeaders)).toMatchObject({
						status: 200,
						body: { values: { n: 42 } },
					})
					const otherWorkspace = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: wsB }
					const samplePath = `/v1/automations/${automation_id}/sample`
					const sampleRun = yield* call(
						"POST",
						`/v1/automations/${automation_id}/run_with_input`,
						{ input: { sample: "Erase this delivery" } },
						wsAHeaders,
					)
					expect(sampleRun.status).toBe(201)
					const pin = { revision: 0, run_id: (sampleRun.body as { readonly id: string }).id }
					expect(yield* call("PUT", samplePath, pin, wsAHeaders)).toMatchObject({
						status: 200,
						body: { sample: { run_id: pin.run_id } },
					})
					expect((yield* call("GET", samplePath, undefined, otherWorkspace)).status).toBe(404)
					expect((yield* call("PUT", samplePath, pin, otherWorkspace)).status).toBe(404)
					for (const method of ["GET", "DELETE"]) {
						expect((yield* call(method, statePath, undefined, otherWorkspace)).status).toBe(404)
					}
					expect(
						(yield* call(
							"POST",
							"/v1/automations/test",
							{
								...graph,
								automation_id,
								trigger: { body: {} },
							},
							otherWorkspace,
						)).status,
					).toBe(404)

					const draftPath = `/v1/automations/${automation_id}/draft`
					const privateDraft = {
						name: "Unpublished workspace workflow",
						start: "done",
						nodes: { done: { type: "end", result: "Unpublished workspace data" } },
					}
					expect(
						yield* call(
							"PUT",
							draftPath,
							{ revision: 0, base_revision: 1, definition: privateDraft },
							wsAHeaders,
						),
					).toMatchObject({
						status: 200,
						body: { revision: 1, draft: { status: "saved", definition: privateDraft } },
					})
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	}, 30_000)
})
