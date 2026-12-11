import {
	AutomationDraft,
	AutomationId,
	AutomationSamplePin,
	AutomationState,
	ClaimMcpEventLease,
	CommitAutomationState,
	ConfigureMcpEventSubscription,
	FireAuthorizedMcpEvent,
	FireAuthorizedMcpEventDecision,
	McpEventFiring,
	McpEventSubscription,
	SettleMcpEventLease,
} from "@checkfu/domain/Automation"
import { BudgetId, RecordBudgetSpend, WorkspaceBudget } from "@checkfu/domain/Budgets"
import { Harness, Session, SessionId as DomainSessionId } from "@checkfu/domain/Session"
import { CredentialId, VaultId } from "@checkfu/domain/Vault"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { AgentId, SessionId, WORKSPACE_HEADER } from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import { describe, expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as Mac from "effect/crypto/Mac"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Headers from "effect/http/Headers"
import * as Layer from "effect/Layer"
import { PublicationResolver } from "../src/Artifacts/ResolvePublication.ts"
import { ArtifactVersionResolver } from "../src/Artifacts/ResolveArtifactVersion.ts"
import { ArtifactStore } from "../src/Artifacts/ArtifactStore.ts"
import { linkKey } from "../src/Content/ArtifactLink.ts"
import { serveContent } from "../src/Content/ContentHandler.ts"
import { makeApiKeyWorkspaceVerifier } from "../src/Http/ApiKeyAuth.ts"
import { makeApiHandler } from "../src/Http/Router.ts"
import {
	budgetPeriodKey,
	getSettlementBudgetTargets,
	isBlockedByWorkspaceBudget,
	recordSpendAgainstWorkspaceBudgets,
} from "../src/Usage/UsageStore.ts"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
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

describe("Phase 3B + 4A-4E OSS capabilities", () => {
	it("enforces workspace-scoped named API keys, tracks usage/budgets, verifies tamper-evident audit chains, and executes fenced physical erasure", async () => {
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

					const nowMs = yield* Clock.currentTimeMillis
					expect(
						yield* isBlockedByWorkspaceBudget({
							workspaceId: wsA,
							agentId: agentAId,
							sessionId: sessAId,
							nowMs,
						}),
					).toBe(false)

					// Record usage + spend against budget
					yield* harness.usageStore.service.record({
						id: "mreq_1",
						workspace_id: wsA,
						session_id: SessionId.make(sessAId),
						agent_id: AgentId.make(agentAId),
						model: "claude-sonnet-4-6",
						input_tokens: 100,
						output_tokens: 50,
						total_tokens: 150,
						cost_micro_usd: 1200,
						occurred_at_ms: nowMs,
					})
					const settledSpend = {
						requestId: "mreq_1",
						budgetTargets: yield* getSettlementBudgetTargets({
							workspaceId: wsA,
							agentId: agentAId,
							sessionId: sessAId,
						}),
						workspaceId: wsA,
						totalTokens: 150,
						costMicroUsd: 1200,
						nowMs,
					}
					const lostReply = yield* Effect.exit(
						recordSpendAgainstWorkspaceBudgets(settledSpend).pipe(
							Effect.andThen(Effect.die(new Error("Committed debit acknowledgement lost"))),
						),
					)
					expect(Exit.isFailure(lostReply)).toBe(true)
					expect(
						yield* call("GET", `/v1/budgets/${budgetId}`, undefined, wsAHeaders),
					).toMatchObject({ status: 200, body: { spent_units: 1200 } })
					yield* recordSpendAgainstWorkspaceBudgets(settledSpend)
					expect(
						yield* call("GET", `/v1/budgets/${budgetId}`, undefined, wsAHeaders),
					).toMatchObject({
						status: 200,
						body: { spent_units: 1200 },
					})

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
					yield* recordSpendAgainstWorkspaceBudgets(settledSpend)
					expect(
						yield* call("GET", `/v1/budgets/${laterBudgetId}`, undefined, wsAHeaders),
					).toMatchObject({
						status: 200,
						body: { spent_units: 0 },
					})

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
						...settledSpend,
						workspaceId: wsB,
						budgetTargets: yield* getSettlementBudgetTargets({
							workspaceId: wsB,
							agentId: agentAId,
							sessionId: sessAId,
						}),
						requestId: "mreq_settled_while_paused",
						nowMs: yield* Clock.currentTimeMillis,
					}
					yield* recordSpendAgainstWorkspaceBudgets(whilePaused)
					expect(yield* call("GET", betaBudgetPath, undefined, betaBudgetHeaders)).toMatchObject({
						status: 200,
						body: { spent_units: 0 },
					})
					expect(
						(yield* call("POST", betaBudgetPath + "/resume", undefined, betaBudgetHeaders)).status,
					).toBe(200)
					yield* recordSpendAgainstWorkspaceBudgets(whilePaused)
					expect(yield* call("GET", betaBudgetPath, undefined, betaBudgetHeaders)).toMatchObject({
						status: 200,
						body: { spent_units: 0 },
					})

					const previousMonth = DateTime.makeUnsafe(nowMs).pipe(
						DateTime.startOf("month"),
						DateTime.subtract({ months: 1 }),
						DateTime.toEpochMillis,
					)
					yield* recordSpendAgainstWorkspaceBudgets({
						...settledSpend,
						requestId: "mreq_prior_period",
						costMicroUsd: 900,
						nowMs: previousMonth,
					})
					// The aggregate must also reject a late writer that read before rollover.
					const previousPeriodKey = budgetPeriodKey("monthly", previousMonth)
					const budgets = yield* WorkspaceBudget
					yield* budgets.send(
						new RecordBudgetSpend({
							budget_id: BudgetId.make(budgetId),
							workspace_id: wsA,
							period_key: previousPeriodKey,
							period_order: Number(previousPeriodKey.replace("-", "") + "00"),
							delta_units: 900,
						}),
						{ commandId: "settled-model-request:before_rollover" },
					)
					const budgetAfterLateSettlement = yield* call(
						"GET",
						`/v1/budgets/${budgetId}`,
						undefined,
						wsAHeaders,
					)
					expect(budgetAfterLateSettlement.status).toBe(200)
					expect(budgetAfterLateSettlement.body).toMatchObject({ spent_units: 1200 })

					yield* recordSpendAgainstWorkspaceBudgets({
						...settledSpend,
						requestId: "mreq_unkeyed_before_upgrade",
						budgetTargets: undefined,
					})
					expect(
						yield* call("GET", `/v1/budgets/${budgetId}`, undefined, wsAHeaders),
					).toMatchObject({ status: 200, body: { spent_units: 1200 } })

					// Hard limit reached -> now blocked!
					expect(
						yield* isBlockedByWorkspaceBudget({
							workspaceId: wsA,
							agentId: agentAId,
							sessionId: sessAId,
							nowMs,
						}),
					).toBe(true)

					// Pause budget -> no longer blocked
					const paused = yield* call("POST", `/v1/budgets/${budgetId}/pause`, undefined, wsAHeaders)
					expect(paused.status).toBe(200)
					expect((paused.body as { readonly status: string }).status).toBe("paused")
					expect(
						yield* isBlockedByWorkspaceBudget({
							workspaceId: wsA,
							agentId: agentAId,
							sessionId: sessAId,
							nowMs,
						}),
					).toBe(false)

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

					// 4. 4C — Audit chain list, verify, export, and tamper detection
					const auditList = yield* call("GET", "/v1/audit", undefined, wsAHeaders)
					expect(auditList.status).toBe(200)
					expect(
						(auditList.body as { readonly data: ReadonlyArray<unknown> }).data.length,
					).toBeGreaterThanOrEqual(3)

					const verifyOk = yield* call("GET", "/v1/audit/verify", undefined, wsAHeaders)
					expect(verifyOk.status).toBe(200)
					expect(verifyOk.body).toMatchObject({ valid: true, first_invalid_sequence: null })

					const exported = yield* call("GET", "/v1/audit/export", undefined, wsAHeaders)
					expect(exported.status).toBe(200)
					expect((exported.body as { readonly format: string }).format).toBe("json")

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

					// 5. 4E — Private Published Artifact visibility + auth + header hardening
					const artRes = yield* call(
						"POST",
						"/v1/artifacts",
						{
							name: "Private Site",
							files: [
								{
									path: "index.html",
									content_type: "text/html",
									encoding: "utf8",
									content: "<h1>Secret Dashboard</h1>",
								},
							],
						},
						wsAHeaders,
					)
					expect(artRes.status).toBe(201)
					const artId = (artRes.body as { readonly id: string }).id

					const pubRes = yield* call(
						"POST",
						`/v1/artifacts/${artId}/publication`,
						{ visibility: "private" },
						wsAHeaders,
					)
					expect(pubRes.status).toBe(200)
					const pub = (
						pubRes.body as {
							readonly publication: {
								readonly address: string
								readonly url: string
								readonly visibility: string
							}
						}
					).publication
					expect(pub.visibility).toBe("private")

					const mac = yield* Mac.Mac
					const digest = yield* Digest.Digest
					const store = yield* ArtifactStore
					const resolveArtifactVersion = yield* ArtifactVersionResolver
					const resolvePublication = yield* PublicationResolver
					const verifyKey = yield* makeApiKeyWorkspaceVerifier
					const serve = serveContent({
						mac,
						digest,
						key: yield* linkKey("test-link-secret"),
						store,
						resolveArtifactVersion,
						resolvePublication,
						authorizePrivatePublication: verifyKey,
						artifactData: () => Effect.succeed({ status: 404, body: "{}" }),
						scope: "test",
						nowMillis: Clock.currentTimeMillis,
					})

					// Anonymous request to private publication -> 401 + hardened headers
					const anonRes = yield* serve({
						method: "GET",
						url: pub.url,
						headers: Headers.empty,
						text: Effect.succeed(""),
					})
					expect(anonRes.status).toBe(401)
					expect(anonRes.headers["cache-control"]).toBe("private, no-store")
					expect(anonRes.headers["access-control-allow-origin"]).toBeUndefined()

					// Wrong-workspace scoped key -> 401
					const betaKeyRes = yield* call("POST", "/v1/api_keys", {
						name: "Beta Key",
						workspace_id: wsB,
					})
					const betaSecret = (betaKeyRes.body as { readonly secret: string }).secret
					const wrongWsRes = yield* serve({
						method: "GET",
						url: pub.url,
						headers: Headers.fromInput({ authorization: `Bearer ${betaSecret}` }),
						text: Effect.succeed(""),
					})
					expect(wrongWsRes.status).toBe(401)

					// Matching workspace scoped key -> 200 with private hardening headers
					const okPrivateRes = yield* serve({
						method: "GET",
						url: pub.url,
						headers: Headers.fromInput({ authorization: `Bearer ${scopedKey.secret}` }),
						text: Effect.succeed(""),
					})
					expect(okPrivateRes.status).toBe(200)
					expect(okPrivateRes.headers["cache-control"]).toBe("private, no-store")
					expect(okPrivateRes.headers["cross-origin-resource-policy"]).toBe("same-origin")
					expect(okPrivateRes.headers["access-control-allow-origin"]).toBeUndefined()
					expect(okPrivateRes.headers.vary).toBe("Authorization, X-Api-Key")

					// 6. 3B — Extensible OSS Webhooks (`publishCustom`)
					const whRes = yield* call(
						"POST",
						"/v1/webhooks",
						{
							url: "https://hooks.example.com/events",
							event_types: ["erasure_job.completed", "budget.threshold_reached"],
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

					// 7. 4D — Fenced Physical Erasure (session + workspace + default protection)
					const defaultErase = yield* call("POST", "/v1/erasure_jobs", {
						scope_kind: "workspace",
					})
					expect(defaultErase.status).toBe(409)

					const sessionErase = yield* call(
						"POST",
						"/v1/erasure_jobs",
						{ scope_kind: "session", session_id: sessAId },
						wsAHeaders,
					)
					expect(sessionErase.status).toBe(201)
					expect(sessionErase.body).toMatchObject({
						scope_kind: "session",
						status: "completed",
					})

					// Usage ledger for erased session was purged
					const usageAfterSessionErase = yield* call("GET", "/v1/usage", undefined, wsAHeaders)
					expect(
						(usageAfterSessionErase.body as { readonly data: ReadonlyArray<unknown> }).data,
					).toEqual([])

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
					const states = yield* AutomationState
					yield* states.send(
						new CommitAutomationState({
							automation_id,
							expected_revision: 0,
							values: '{"n":42}',
						}),
					)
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
					const drafts = yield* AutomationDraft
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

					// Seed managed MCP event subscriptions and firing receipts in both Alpha (erased) and Beta (isolated)
					const betaWorkflow = yield* call(
						"POST",
						"/v1/automations",
						{ name: "Beta isolated MCP workflow", ...graph },
						otherWorkspace,
					)
					expect(betaWorkflow.status).toBe(201)
					const betaAutomationId = AutomationId.make(
						(betaWorkflow.body as { readonly id: string }).id,
					)
					const mcpSubscriptions = yield* McpEventSubscription
					const mcpFirings = yield* McpEventFiring
					const fireMcp = yield* FireAuthorizedMcpEventDecision
					const subA = "inb_mcp_erase_alpha"
					const subB = "inb_mcp_erase_beta"
					const firingA = `${subA}:evt_alpha_1`
					const firingB = `${subB}:evt_beta_1`
					const leaseNowMs = yield* Clock.currentTimeMillis
					yield* mcpSubscriptions.send(
						new ConfigureMcpEventSubscription({
							subscription_id: subA,
							configuration: {
								workspace_id: wsA,
								automation_id,
								vault_id: VaultId.make("vault_alpha"),
								credential_id: CredentialId.make("cred_alpha"),
								credential_revision: "rev_alpha",
								address: "https://mcp.alpha.example/rpc",
								callback_url: `https://callbacks.example.com/v1/incoming/${subA}`,
								event: "issues.created",
								arguments_json: '{"repo":"alpha"}',
								reconcile_by_subscribe: true,
							},
						}),
					)
					yield* mcpSubscriptions.send(
						new ClaimMcpEventLease({ subscription_id: subA, expected_attempt: 0 }),
					)
					yield* mcpSubscriptions.send(
						new SettleMcpEventLease({
							subscription_id: subA,
							attempt: 1,
							lease: { remote_id: "remote_alpha", refresh_before: leaseNowMs + 3_600_000 },
						}),
					)
					yield* mcpSubscriptions.send(
						new ConfigureMcpEventSubscription({
							subscription_id: subB,
							configuration: {
								workspace_id: wsB,
								automation_id: betaAutomationId,
								vault_id: VaultId.make("vault_beta"),
								credential_id: CredentialId.make("cred_beta"),
								credential_revision: "rev_beta",
								address: "https://mcp.beta.example/rpc",
								callback_url: `https://callbacks.example.com/v1/incoming/${subB}`,
								event: "issues.created",
								arguments_json: '{"repo":"beta"}',
								reconcile_by_subscribe: true,
							},
						}),
					)
					yield* fireMcp.send(
						new FireAuthorizedMcpEvent({
							receipt_id: firingA,
							automation_id,
							workspace_id: wsA,
							delivery_digest: "digest-alpha-1",
							delivery: {
								source: "mcp",
								event: "issues.created",
								body: '{"secret":"alpha-payload"}',
							},
						}),
					)
					yield* fireMcp.send(
						new FireAuthorizedMcpEvent({
							receipt_id: firingB,
							automation_id: betaAutomationId,
							workspace_id: wsB,
							delivery_digest: "digest-beta-1",
							delivery: {
								source: "mcp",
								event: "issues.created",
								body: '{"secret":"beta-payload"}',
							},
						}),
					)
					// Let projections index the new MCP subscription and firing records before erasure.
					yield* Effect.sleep("50 millis")

					// Now erase the entire Alpha workspace
					const wsErase = yield* call(
						"POST",
						"/v1/erasure_jobs",
						{ scope_kind: "workspace" },
						wsAHeaders,
					)
					expect(wsErase.status).toBe(201)
					expect(wsErase.body).toMatchObject({
						scope_kind: "workspace",
						status: "completed",
					})

					// Alpha MCP event subscription and firing receipt are sealed and cannot fire again; Beta is untouched.
					expect(yield* mcpSubscriptions.get(subA)).toMatchObject({
						sealed: true,
						status: "revoked",
						configuration: null,
						lease: null,
						cleanup: "removed",
					})
					expect(yield* mcpFirings.get(firingA)).toEqual({ receipt: null, sealed: true })
					expect(
						(yield* mcpSubscriptions.send(
							new ClaimMcpEventLease({ subscription_id: subA, expected_attempt: 1 }),
						)).events,
					).toEqual([])
					expect(yield* mcpSubscriptions.get(subB)).toMatchObject({
						sealed: false,
						configuration: { workspace_id: wsB, address: "https://mcp.beta.example/rpc" },
					})
					expect(yield* mcpFirings.get(firingB)).toMatchObject({
						sealed: false,
						receipt: { workspace_id: wsB, automation_id: betaAutomationId },
					})

					expect(yield* states.get(automation_id)).toMatchObject({ sealed: true, values: "{}" })
					const pins = yield* AutomationSamplePin
					expect(yield* pins.get(automation_id)).toEqual({ status: "sealed", revision: 2 })
					expect(yield* drafts.get(automation_id)).toEqual({ status: "sealed", revision: 2 })
					expect((yield* call("GET", draftPath, undefined, wsAHeaders)).status).toBe(404)
					const lateCommit = yield* states
						.send(
							new CommitAutomationState({
								automation_id,
								expected_revision: 1,
								values: '{"n":99}',
							}),
						)
						.pipe(Effect.flip)
					expect(lateCommit._tag).toBe("AutomationStateConflict")

					// Erased workspace returns 404 on retrieval
					const erasedWsGet = yield* call("GET", `/v1/workspaces/${wsA}`)
					expect(erasedWsGet.status).toBe(404)
				}).pipe(Effect.scoped, Effect.provide(harness.layer)),
			)
		} finally {
			await harness.closeAll()
		}
	}, 30_000)

	it("erases harness runtime state and deletes session history on session and workspace erasure jobs, blocking and retrying if harness erasure fails", async () => {
		const harness = makePiDurableTestLayer(
			async (model) => makeAssistantReply(model, null, "ok", 1, 1),
			{
				env: {
					CHECKFU_API_KEY: TEST_API_KEY,
					OPENAI_API_KEY: "sk-openai-test",
					ANTHROPIC_API_KEY: "sk-anthropic-test",
				},
			},
		)
		const erasedCalls: Array<{ readonly session_id: string; readonly generation: number }> = []
		let failNextErase = true
		const spyHarnessLayer = Layer.effect(
			Harness,
			Effect.map(Harness, (underlying) => ({
				...underlying,
				eraseSession: (args) => {
					erasedCalls.push(args)
					if (failNextErase) {
						failNextErase = false
						return Effect.fail({ _tag: "HarnessUnavailable" as const })
					}
					return underlying.eraseSession(args)
				},
			})),
		).pipe(Layer.provide(harness.layer))
		const layer = Layer.merge(harness.layer, spyHarnessLayer)

		try {
			await Effect.runPromise(
				Effect.gen(function* () {
					const { fetch: apiFetch } = yield* makeApiHandler
					const call = callApi(apiFetch)
					const sessions = yield* Session

					const wsRes = yield* call("POST", "/v1/workspaces", { name: "Runtime Erase" })
					expect(wsRes.status).toBe(201)
					const wsId = (wsRes.body as { readonly id: string }).id
					const wsHeaders = { ...AUTH_HEADERS, [WORKSPACE_HEADER]: wsId }

					const agentRes = yield* call(
						"POST",
						"/v1/agents",
						{ name: "Switchable", model: "gpt-4o-mini" },
						wsHeaders,
					)
					expect(agentRes.status).toBe(201)
					const agentId = (agentRes.body as { readonly id: string }).id

					const envRes = yield* call("POST", "/v1/environments", { name: "Env" }, wsHeaders)
					expect(envRes.status).toBe(201)
					const envId = (envRes.body as { readonly id: string }).id

					const createSession = () =>
						call("POST", "/v1/sessions", { agent: agentId, environment_id: envId }, wsHeaders).pipe(
							Effect.map((res) => {
								expect(res.status, JSON.stringify(res.body)).toBe(201)
								return (res.body as { readonly id: string }).id
							}),
						)

					const sessionOne = yield* createSession()
					const switched = yield* call(
						"POST",
						`/v1/sessions/${sessionOne}/runtime`,
						{ harness: "opencode", model: "claude-sonnet-4-6" },
						wsHeaders,
					)
					expect(switched.status, JSON.stringify(switched.body)).toBe(200)

					// Attempt 1 fails in harness.eraseSession -> job is marked blocked, session is NOT deleted yet so generation is preserved for retry.
					const blockedJob = yield* call(
						"POST",
						"/v1/erasure_jobs",
						{ scope_kind: "session", session_id: sessionOne },
						wsHeaders,
					)
					expect(blockedJob.status).toBe(201)
					expect(blockedJob.body).toMatchObject({
						scope_kind: "session",
						status: "blocked",
					})
					expect(erasedCalls).toEqual([{ session_id: sessionOne, generation: 1 }])
					const stateWhileBlocked = yield* sessions.get(DomainSessionId.make(sessionOne))
					expect(stateWhileBlocked._tag).toBe("Terminated")

					// Retry succeeds and erases generation 1 + deletes session history.
					const jobId = (blockedJob.body as { readonly id: string }).id
					const retriedJob = yield* call(
						"POST",
						`/v1/erasure_jobs/${jobId}/retry`,
						undefined,
						wsHeaders,
					)
					expect(retriedJob.status).toBe(200)
					expect(retriedJob.body).toMatchObject({
						id: jobId,
						status: "completed",
					})
					expect(erasedCalls).toEqual([
						{ session_id: sessionOne, generation: 1 },
						{ session_id: sessionOne, generation: 1 },
					])
					const stateAfterRetry = yield* sessions.get(DomainSessionId.make(sessionOne))
					expect(stateAfterRetry._tag).toBe("Deleted")

					// Workspace-scoped erasure also calls harness.eraseSession and deletes session history for remaining sessions.
					const sessionTwo = yield* createSession()
					const wsJob = yield* call(
						"POST",
						"/v1/erasure_jobs",
						{ scope_kind: "workspace" },
						wsHeaders,
					)
					expect(wsJob.status).toBe(201)
					expect(wsJob.body).toMatchObject({
						scope_kind: "workspace",
						status: "completed",
					})
					expect(erasedCalls).toContainEqual({ session_id: sessionTwo, generation: 0 })
					expect((yield* sessions.get(DomainSessionId.make(sessionTwo)))._tag).toBe("Deleted")
				}).pipe(Effect.scoped, Effect.provide(layer)),
			)
		} finally {
			await harness.closeAll()
		}
	}, 30_000)
})
