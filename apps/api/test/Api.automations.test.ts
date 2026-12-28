import * as Deferred from "effect/Deferred"
import * as Fiber from "effect/Fiber"
import { McpEventRunner } from "../src/Incoming/McpEventRunner.ts"
import {
	withRuntimeDrivers,
	automationDrivers,
	SessionPlatformEvents,
} from "../src/RuntimeDrivers.ts"

import * as TestClock from "effect/testing/TestClock"
import { makeTestDoSql } from "./helpers/DoSqlite.ts"
import { makeAutomationStore } from "../src/Workflow/AutomationStore.ts"
import { parseDecisionAnswers } from "../src/Workflow/DecisionAnswers.ts"
import { makeAlarmJobs } from "../src/Sqlite/AlarmJobs.ts"
import { PlatformPage, PlatformDriver } from "../src/Workflow/PlatformDispatch.ts"
import { ARCHIVED } from "@checkfu/domain/Listing"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { makeAutomationListingRow } from "../src/Workflow/AutomationArchive.ts"
import { makeAutomationRunExecutor } from "../src/Workflow/AutomationRunExecutor.ts"

import { openApiEachPreviewGraph, openApiPreviewGraph } from "./helpers/OpenApiPreviewGraph.ts"
import { Checkfu } from "@checkfu/sdk"
import { CheckfuApi } from "../src/Http/Api.ts"
import * as OpenApi from "effect/http-api/OpenApi"
import {
	MAX_LIVE_AUTOMATIONS,
	AutomationId,
	AutomationRunDeadline,
	PAUSED_MANUALLY,
	SessionAutomationCustody,
	SCHEDULE_EXHAUSTED,
} from "@checkfu/domain/Automation"
import type { SessionAutomationOwner } from "@checkfu/domain/Automation"
import { AgentId } from "@checkfu/domain/Agent"
import { EnvironmentId } from "@checkfu/domain/Environment"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { describe, expect, it } from "@effect/vitest"
import * as Cause from "effect/Cause"
import * as Exit from "effect/Exit"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import { credentialRefused } from "../src/Connection/CredentialResolver.ts"
import { makeVaultApi } from "../src/Connection/VaultApi.ts"
import { makeVaultMcp } from "../src/Connection/VaultMcp.ts"
import * as Effect from "effect/Effect"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import type * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { makeApiHandler } from "../src/Http/Router.ts"
import { RepoClient } from "../src/Repo/RepoClient.ts"
import {
	DEFAULT_WORKSPACE_ID,
	MAX_AUTOMATION_DESCRIPTION_LENGTH,
	MAX_AUTOMATION_NAME_LENGTH,
	WORKSPACE_HEADER,
} from "@checkfu/sdk/Schemas"
import type { AutomationGraph, AutomationRunStep } from "@checkfu/sdk/Schemas"
import { SessionId } from "@checkfu/domain/Session"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import { fireScheduleTick } from "../src/Workflow/AutomationScheduleFiring.ts"
import { SessionClient } from "../src/Session/SessionClient.ts"
import { makeSessionAutomationMcp } from "../src/Workflow/SessionAutomationMcp.ts"
import { refuseWorkflowResource } from "../src/Workflow/WorkflowResourceAccess.ts"
import { makeWorkflowSessions, WorkflowSessionAccess } from "../src/Workflow/WorkflowSessions.ts"
import {
	SESSION_AUTOMATION_MCP_NAME,
	SESSION_AUTOMATION_MCP_URL,
} from "../src/Workflow/SessionAutomationConnector.ts"
import * as Option from "effect/Option"
import * as Layer from "effect/Layer"
import type * as Scope from "effect/Scope"
import {
	AUTH_HEADERS,
	TEST_API_KEY,
	extractLastUserText,
	makeAssistantReply,
	makePiDurableTestLayer,
	sendAndSettle,
	sendRequest,
	waitForSession,
} from "./helpers/ApiHarness.ts"
import { archiveUsedAgent } from "./helpers/ArchiveUsedAgent.ts"

type ApiFetch = Effect.Effect<
	HttpServerResponse.HttpServerResponse,
	never,
	HttpServerRequest.HttpServerRequest | RuntimeContext
>

interface AutomationBody {
	readonly id: string
	readonly type: string
	readonly name: string
	readonly description: string | null
	readonly updated_at: string
	readonly agent: { readonly id: string; readonly version: number | null }
	readonly environment_id: string
	readonly initial_events: ReadonlyArray<unknown>
	readonly schedule: {
		readonly type: string
		readonly expression: string
		readonly timezone: string
	}
	readonly status: string
	readonly pause_reason: string | null
	readonly revision: number
	readonly run_count: number
	readonly last_run_at: string | null
	readonly last_run?: { readonly id: string; readonly run: number; readonly outcome: string }
	readonly upcoming_runs_at: ReadonlyArray<string>
	readonly archived_at: string | null
}

interface RunBody {
	readonly id: string
	readonly type: string
	readonly automation_id: string
	readonly run: number
	readonly status: string
	readonly trigger: { readonly type: string }
	readonly agent: { readonly id: string; readonly version: number | null }
	readonly session_id: string | null
	readonly error: { readonly type: string; readonly message: string } | null
	readonly created_at?: string
	readonly result?: string
	readonly steps?: ReadonlyArray<AutomationRunStep>
	readonly first_turn?: { readonly status: string; readonly event_seq: number }
	readonly wait?: { readonly message: string | null }
}

interface ErrorBody {
	readonly error: { readonly type: string; readonly message: string; readonly code?: string }
}

const weekdayMornings = { type: "cron", expression: "0 9 * * 1-5", timezone: "America/New_York" }
const message = (text: string) => [{ type: "user.message", content: [{ type: "text", text }] }]

let createKeys = 0

const callWithHeaders = <A>(
	apiFetch: ApiFetch,
	method: string,
	path: string,
	body?: unknown,
	headers: Record<string, string> = {},
) =>
	Effect.gen(function* () {
		const keyed =
			method === "POST" && path === "/v1/automations" && !("idempotency-key" in headers)
				? { "idempotency-key": `test-create-${++createKeys}` }
				: {}
		const response = yield* sendRequest(apiFetch, {
			method,
			path,
			headers: { ...AUTH_HEADERS, ...keyed, ...headers },
			...(body === undefined ? {} : { body }),
		})
		return {
			status: response.status,
			headers: response.headers,
			body: (yield* Effect.promise(() => response.json())) as A,
		}
	})

const call = <A>(...args: Parameters<typeof callWithHeaders>) =>
	Effect.map(callWithHeaders<A>(...args), ({ status, body }) => ({ status, body }))

const readSettledRun = (read: ReturnType<typeof call<RunBody>>) =>
	read.pipe(
		Effect.repeat({
			while: ({ status, body }) =>
				status === 503 ||
				(status === 200 && (body.status === "queued" || body.status === "running")),
			schedule: Schedule.spaced("50 millis"),
			times: 5,
		}),
	)

const prerequisites = (apiFetch: ApiFetch) =>
	Effect.gen(function* () {
		const agent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
			name: "Reporter",
			model: "gpt-4o-mini",
		})
		const environment = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
			name: "Cloud",
		})
		return { agentId: agent.body.id, environmentId: environment.body.id }
	})

const NOW = "2026-01-05T12:00:00.000Z"

const atTime = <A, E, R>(
	effect: Effect.Effect<A, E, R>,
	at: number | (() => number) = () => Date.parse(NOW),
): Effect.Effect<A, E, R> => {
	const current = typeof at === "function" ? at : () => at
	return Effect.clockWith((clock) =>
		Effect.provideService(effect, Clock.Clock, {
			currentTimeMillisUnsafe: () => current(),
			currentTimeMillis: Effect.sync(current),
			currentTimeNanosUnsafe: () => BigInt(current()) * 1_000_000n,
			currentTimeNanos: Effect.sync(() => BigInt(current()) * 1_000_000n),
			monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
			monotonicTimeNanos: clock.monotonicTimeNanos,
			sleep: (duration) => clock.sleep(duration),
		}),
	)
}

type Hosted = Layer.Success<ReturnType<typeof makePiDurableTestLayer>["layer"]>

const run = async <A>(
	body: (
		apiFetch: ApiFetch,
		fireRunAlarm: ReturnType<typeof makePiDurableTestLayer>["automationClient"]["fireRunAlarm"],
		fireSessionAlarm: (sessionId: string) => Effect.Effect<void>,
	) => Effect.Effect<A, never, Hosted | Scope.Scope>,
	now: () => number = () => Date.parse(NOW),
	systemOneNetwork?: typeof fetch,
	automationHttpNetwork?: typeof fetch,
	deadlineSeconds?: number,
	{
		respond = async (model, context) =>
			makeAssistantReply(model, null, `Done: ${extractLastUserText(context)}`, 4, 2),
		...harness
	}: Pick<
		NonNullable<Parameters<typeof makePiDurableTestLayer>[1]>,
		"mcpTools" | "wrapAutomationClient" | "workflowHost"
	> & {
		readonly respond?: Parameters<typeof makePiDurableTestLayer>[0]
	} = {},
): Promise<A> => {
	const { layer, closeAll, automationClient, sessionClient } = makePiDurableTestLayer(respond, {
		...harness,
		...(automationHttpNetwork === undefined ? {} : { automationHttpNetwork }),
		...(systemOneNetwork === undefined
			? {}
			: {
					systemOneNetwork,
					env: {
						CHECKFU_API_KEY: TEST_API_KEY,
						OPENAI_API_KEY: "sk-openai-test",
						TYPESAFE_API_KEY: "workflow-fixture",
					},
				}),
	})
	const live =
		deadlineSeconds === undefined
			? layer
			: layer.pipe(Layer.provideMerge(Layer.succeed(AutomationRunDeadline, deadlineSeconds)))
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				return yield* body(apiFetch, automationClient.fireRunAlarm, (sessionId) =>
					Effect.promise(() =>
						sessionClient
							.controllerFor(sessionId)
							.fireAlarm(sessionClient.scheduledAlarms.get(sessionId)),
					),
				)
			}).pipe(
				(eff) =>
					deadlineSeconds === undefined
						? eff
						: Effect.provideService(eff, AutomationRunDeadline, deadlineSeconds),
				Effect.scoped,
				Effect.provide(live),
				(eff) => atTime(eff, now),
			),
		)
	} finally {
		await closeAll()
	}
}

it(
	"retries fresh and retained Automation candidates after a failed Session read",
	{ timeout: 20_000 },
	() =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const {
					body: { id },
				} = yield* call<{ id: string }>(apiFetch, "POST", "/v1/sessions", {
					agent: agentId,
					environment_id: environmentId,
				})
				const sessions = yield* SessionClient
				const query = {
					type: "sessions",
					agent_id: agentId,
					status: "idle",
					limit: 10,
					then: { out: null, none: null, error: null },
				} as const
				const healthy = yield* makeWorkflowSessions
				const pending = yield* healthy(DEFAULT_WORKSPACE_ID, { ...query, status: "terminated" })
				expect(pending.position.pending).toEqual([id])
				const retry = { _tag: "RpcCallError", cause: { retryable: true } }
				const bug = new Error("unexpected")
				let failure: typeof retry | Error | "interrupt" | null | undefined = retry
				let snapshots = 0
				const list = yield* makeWorkflowSessions.pipe(
					Effect.provideService(SessionClient, {
						forSession: (key) => {
							const stub = sessions.forSession(key)
							return {
								...stub,
								getMeta: () => Effect.die(retry),
								getSnapshot: () => {
									snapshots++
									if (failure === "interrupt") {
										return Effect.interrupt
									}
									if (failure === null) {
										return Effect.succeed(null)
									}
									return failure === undefined ? stub.getSnapshot() : Effect.die(failure)
								},
							}
						},
					}),
				)
				for (const previous of [undefined, pending.position]) {
					const read = () => list(DEFAULT_WORKSPACE_ID, query, previous)
					failure = retry
					expect(yield* Effect.result(read())).toMatchObject({
						_tag: "Failure",
						failure: { error_type: "workflow_sessions_unavailable", unrecoverable: false },
					})
					failure = bug
					const defect = yield* Effect.exit(read())
					expect(Exit.isFailure(defect) && Cause.squash(defect.cause)).toBe(bug)
					failure = "interrupt"
					expect(Exit.hasInterrupts(yield* Effect.exit(read()))).toBe(true)
					failure = null
					expect(yield* read()).toMatchObject({ exit: "none", position: { pending: [] } })
					failure = undefined
					snapshots = 0
					const page = yield* read()
					expect(page.output).toMatchObject({ sessions: [{ id }], count: 1 })
					expect(snapshots).toBe(1)
					expect((yield* list(DEFAULT_WORKSPACE_ID, query, page.position)).exit).toBe("none")
				}
			}).pipe(Effect.orDie),
		),
)

it(
	"reads the Sessions of an Automation step together, in order and none past its limit",
	{ timeout: 20_000 },
	() =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				for (let index = 0; index < 5; index += 1) {
					const created = yield* call(apiFetch, "POST", "/v1/sessions", {
						agent: agentId,
						environment_id: environmentId,
					})
					expect(created.status).toBe(201)
				}
				const query = {
					type: "sessions",
					agent_id: agentId,
					status: "idle",
					limit: 3,
					then: { out: null, none: null, error: null },
				} as const
				const idsOf = (page: { readonly output: unknown }) =>
					(
						page.output as { readonly sessions: ReadonlyArray<{ readonly id: string }> }
					).sessions.map(({ id }) => id)
				const sessions = yield* SessionClient
				const read: Array<string> = []
				let reading = 0
				let most = 0
				const list = yield* makeWorkflowSessions.pipe(
					Effect.provideService(SessionClient, {
						forSession: (key) => {
							const stub = sessions.forSession(key)
							return {
								...stub,
								getSnapshot: () =>
									Effect.gen(function* () {
										read.push(key)
										most = Math.max(most, ++reading)
										yield* Effect.yieldNow
										reading -= 1
										return yield* stub.getSnapshot()
									}),
							}
						},
					}),
				)
				const all = idsOf(yield* list(DEFAULT_WORKSPACE_ID, { ...query, limit: 10 }))
				expect(all).toHaveLength(5)
				expect(most).toBe(5)
				expect((yield* call(apiFetch, "POST", `/v1/sessions/${all[0]}/archive`)).status).toBe(200)

				read.length = 0
				const first = yield* list(DEFAULT_WORKSPACE_ID, query)
				expect(idsOf(first)).toEqual(all.slice(1, 4))
				expect(read).toEqual(all.slice(0, 4))
				expect(idsOf(yield* list(DEFAULT_WORKSPACE_ID, query, first.position))).toEqual([all[4]])
			}).pipe(Effect.orDie),
		),
)

it(
	"rechecks hosted Session transcript access for IDs retained by an Automation cursor",
	{ timeout: 20_000 },
	() =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const session = yield* call<{ id: string }>(apiFetch, "POST", "/v1/sessions", {
					agent: agentId,
					environment_id: environmentId,
				})
				expect(session.status).toBe(201)
				const id = session.body.id
				const text = "retained cursor fixture transcript"
				yield* sendAndSettle(apiFetch, id, [text], 1)
				const list = yield* makeWorkflowSessions
				const query = {
					type: "sessions",
					agent_id: agentId,
					status: "terminated",
					limit: 10,
					then: { out: null, none: null, error: null },
				} as const
				const pending = yield* list(DEFAULT_WORKSPACE_ID, query)
				expect(pending).toMatchObject({ exit: "none", position: { pending: [id] } })
				expect((yield* call(apiFetch, "POST", `/v1/sessions/${id}/archive`)).status).toBe(200)
				const retained = yield* list(DEFAULT_WORKSPACE_ID, query, pending.position)
				expect(JSON.stringify(retained.output)).toContain(text)

				const denied = yield* list(DEFAULT_WORKSPACE_ID, query, pending.position).pipe(
					Effect.provideService(WorkflowSessionAccess, (requested, workspace) => {
						expect(requested).toBe(id)
						expect(workspace).toBe(DEFAULT_WORKSPACE_ID)
						return Effect.succeed(false)
					}),
				)
				expect(denied).toMatchObject({
					exit: "none",
					output: { sessions: [], count: 0 },
					position: { pending: [] },
				})

				let checks = 0
				const interrupted = yield* list(DEFAULT_WORKSPACE_ID, query, pending.position).pipe(
					Effect.provideService(WorkflowSessionAccess, () => Effect.sync(() => ++checks === 1)),
				)
				expect(checks).toBe(2)
				expect(interrupted).toEqual(denied)

				const unavailable = yield* list(DEFAULT_WORKSPACE_ID, query, pending.position).pipe(
					Effect.provideService(WorkflowSessionAccess, () =>
						Effect.fail(
							refuseWorkflowResource(
								"workflow_sessions_unavailable",
								"Session custody is unavailable.",
							),
						),
					),
					Effect.result,
				)
				expect(unavailable).toMatchObject({
					_tag: "Failure",
					failure: { error_type: "workflow_sessions_unavailable", unrecoverable: false },
				})
				expect(yield* list(DEFAULT_WORKSPACE_ID, query, pending.position)).toEqual(retained)
			}).pipe(Effect.orDie),
		),
)

const followUpIdOf = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ id: Schema.String })),
)
const followUpListOf = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
	),
)

it(
	"limits scheduled follow-ups to the creating Session and archives them when it is deleted",
	{ timeout: 60_000 },
	() => {
		const turnGate = Promise.withResolvers<void>()
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const custodyAttempts: Array<SessionAutomationOwner> = []
					const automations = yield* AutomationClient
					const responds = yield* makeSessionAutomationMcp.pipe(
						Effect.provideService(SessionAutomationCustody, {
							confirm: (owner) =>
								Effect.gen(function* () {
									custodyAttempts.push(owner)
									if (custodyAttempts.length === 1) {
										return "unavailable" as const
									}
									if (custodyAttempts.length === 2) {
										const stub = automations.forAutomation(owner.automationId)
										const config = yield* stub.getConfig()
										if (config !== null) {
											yield* stub.upsertConfig({
												automationId: config.automationId,
												tenantId: config.tenantId,
												name: config.name,
												status: "paused",
												graphJson: config.graphJson,
												maxConcurrency: config.maxConcurrency,
												scheduleCron: config.scheduleCron,
											})
											yield* stub.patchDetails({ pause_reason: PAUSED_MANUALLY })
										}
									}
									return "confirmed" as const
								}),
							close: () => Effect.void,
						}),
					)
					const standaloneResponds = yield* makeSessionAutomationMcp
					const sessions = yield* SessionClient
					const statusUrl = "https://status.example.com/mcp"
					const token = "scoped-resolution-fixture"
					const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
						display_name: "Follow-up status Vault",
					})
					const credential = yield* call<{ id: string }>(
						apiFetch,
						"POST",
						`/v1/vaults/${vault.body.id}/credentials`,
						{
							display_name: "Status lookup",
							auth: {
								type: "static_secret",
								token,
								scope: { match: "exact", targets: [statusUrl] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							},
						},
					)
					expect(credential.status).toBe(201)
					const startSession = Effect.fn(function* (optIn: boolean, withCredential = false) {
						const agent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
							name: "Follow-up author",
							model: "gpt-4o-mini",
							...(optIn
								? {
										mcp_servers: [
											{
												type: "url",
												name: SESSION_AUTOMATION_MCP_NAME,
												url: SESSION_AUTOMATION_MCP_URL,
											},
											{ type: "url", name: "status", url: statusUrl },
										],
										tools: [
											{
												type: "mcp_toolset",
												mcp_server_name: "status",
												default_config: { permission_policy: { type: "always_allow" } },
												configs: [
													{ name: "requires_review", permission_policy: { type: "always_ask" } },
												],
											},
										],
									}
								: {}),
						})
						expect(agent.status).toBe(201)
						const environment = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
							name: "Follow-up environment",
						})
						expect(environment.status).toBe(201)
						const created = yield* call<{ id: string }>(apiFetch, "POST", "/v1/sessions", {
							agent: agent.body.id,
							environment_id: environment.body.id,
							...(withCredential
								? {
										vault_ids: [vault.body.id],
										mcp_server_credentials: [
											{ mcp_server_name: "status", credential_id: credential.body.id },
										],
									}
								: {}),
							initial_events: [
								{ type: "user.message", content: [{ type: "text", text: "Check back on this." }] },
							],
						})
						expect(created.status).toBe(201)
						const id = SessionId.make(created.body.id)
						const state = yield* sessions
							.forSession(id)
							.getState()
							.pipe(
								Effect.repeat({
									schedule: Schedule.spaced("20 millis"),
									until: (session) => session.status === "running",
									times: 200,
								}),
							)
						if (state.status !== "running") {
							return yield* Effect.die("Expected a running Session.")
						}
						return { id, turn: state.turn }
					})
					const first = yield* startSession(true, true)
					const second = yield* startSession(true)
					const disabled = yield* startSession(false)

					const invoke = (
						{ id, turn }: typeof first,
						name: string,
						args: unknown = {},
						handler = responds,
					) =>
						handler(
							id,
							turn,
							JSON.stringify({
								jsonrpc: "2.0",
								id: 1,
								method: "tools/call",
								params: { name, arguments: args },
							}),
						).pipe(
							Effect.map(
								({ body }) =>
									Schema.decodeUnknownSync(
										Schema.fromJsonString(
											Schema.Struct({
												result: Schema.Struct({
													isError: Schema.Boolean,
													content: Schema.Tuple([Schema.Struct({ text: Schema.String })]),
												}),
											}),
										),
									)(body).result,
							),
						)
					const definition = (key: string, target = first.id) => ({
						idempotency_key: key,
						name: "Follow up on CI",
						schedule: { type: "cron", expression: "*/5 * * * *", timezone: "UTC" },
						start: "check",
						nodes: {
							check: { type: "code", script: "return true", then: { out: "message", error: null } },
							message: {
								type: "message",
								session_id: target,
								text: "CI needs attention.",
								then: { out: "done", error: null },
							},
							done: { type: "end" },
						},
					})

					expect((yield* invoke(disabled, "list_follow_ups")).content[0].text).toContain(
						"has not enabled",
					)
					const toolRequest = { toolset: "status", name: "get_status" }
					const resolved = yield* invoke(first, "resolve_follow_up_tool", toolRequest)
					expect(resolved.isError, resolved.content[0].text).toBe(false)
					expect(resolved.content[0].text).toBe(
						JSON.stringify({
							target: { type: "mcp", url: statusUrl, name: "get_status" },
							vault_id: vault.body.id,
							credential_id: credential.body.id,
						}),
					)
					expect((yield* invoke(second, "resolve_follow_up_tool", toolRequest)).isError).toBe(true)
					expect(
						(yield* invoke(first, "resolve_follow_up_tool", {
							...toolRequest,
							name: "requires_review",
						})).isError,
					).toBe(true)
					expect(
						(yield* invoke(first, "create_follow_up", definition("wrong", second.id))).content[0]
							.text,
					).toContain("creating Session")
					const recursive = definition("recursive")
					const denied = yield* invoke(first, "create_follow_up", {
						...recursive,
						nodes: {
							...recursive.nodes,
							check: {
								...recursive.nodes.check,
								tools: {
									create: {
										target: {
											type: "mcp",
											url: SESSION_AUTOMATION_MCP_URL,
											name: "create_follow_up",
										},
										vault_id: "vlt_unused",
										credential_id: "vcrd_unused",
									},
								},
							},
						},
					})
					expect(denied.isError).toBe(true)
					expect(denied.content[0].text).toContain("cannot access Automations")
					expect(custodyAttempts).toEqual([])
					const unconfirmed = yield* invoke(first, "create_follow_up", definition("first"))
					expect(unconfirmed.isError).toBe(true)
					expect(unconfirmed.content[0].text).toContain("same idempotency key")
					const beforeConfirmation = yield* call<{ data: ReadonlyArray<{ type: string }> }>(
						apiFetch,
						"GET",
						`/v1/sessions/${first.id}/events`,
					)
					expect(
						beforeConfirmation.body.data.filter(({ type }) => type === "agent.mcp_tool_result"),
					).toEqual([])
					const [premature] = custodyAttempts
					if (premature === undefined) {
						throw new Error("Missing ownership confirmation attempt.")
					}
					const beforeConfirmationRun = yield* call(
						apiFetch,
						"POST",
						`/v1/automations/${premature.automationId}/run`,
					)
					expect(beforeConfirmationRun.status).toBe(404)
					const pendingList = yield* invoke(first, "list_follow_ups")
					expect(pendingList.isError, pendingList.content[0].text).toBe(false)
					expect(followUpListOf(pendingList.content[0].text).data).toEqual([])
					const pendingRead = yield* invoke(first, "get_follow_up", {
						automation_id: premature.automationId,
					})
					expect(pendingRead.content[0].text).toContain("still being confirmed")
					const changed = yield* invoke(first, "create_follow_up", {
						...definition("first"),
						name: "Replacement that was not admitted",
					})
					expect(changed.isError).toBe(true)
					expect(changed.content[0].text).toContain("original arguments")
					expect(custodyAttempts).toEqual([premature])
					const created = yield* invoke(first, "create_follow_up", definition("first"))
					expect(created.isError, created.content[0].text).toBe(false)
					expect(created.content[0].text).toContain('"status":"paused"')
					const { id } = followUpIdOf(created.content[0].text)
					const repeated = yield* invoke(first, "create_follow_up", definition("first"))
					expect(repeated.isError).toBe(false)
					expect(followUpIdOf(repeated.content[0].text).id).toBe(id)
					expect(custodyAttempts).toEqual(
						Array.from({ length: 2 }, () => ({
							automationId: id,
							sessionId: first.id,
							workspaceId: DEFAULT_WORKSPACE_ID,
							name: "Follow up on CI",
						})),
					)
					const receipt = yield* call<{ data: ReadonlyArray<{ type: string }> }>(
						apiFetch,
						"GET",
						`/v1/sessions/${first.id}/events`,
					)
					expect(receipt.body.data.filter(({ type }) => type === "agent.mcp_tool_use")).toEqual([
						expect.objectContaining({
							name: "create_follow_up",
							mcp_server_name: SESSION_AUTOMATION_MCP_NAME,
						}),
					])
					expect(receipt.body.data.filter(({ type }) => type === "agent.mcp_tool_result")).toEqual([
						expect.objectContaining({
							is_error: false,
							content: [{ type: "text", text: id }],
						}),
					])
					for (const operation of ["get_follow_up", "archive_follow_up"]) {
						const response = yield* invoke(second, operation, { automation_id: id })
						expect(response.isError).toBe(true)
						expect(response.content[0].text).toContain("did not create")
					}
					const attempts = yield* Effect.forEach(
						["second", "third", "fourth"],
						(key) => invoke(first, "create_follow_up", definition(key)),
						{ concurrency: 3 },
					)
					expect(attempts.filter(({ isError }) => !isError)).toHaveLength(2)
					expect(attempts.find(({ isError }) => isError)?.content[0].text).toContain("up to 3")
					const listed = yield* invoke(first, "list_follow_ups")
					expect(listed.isError, listed.content[0].text).toBe(false)
					expect(followUpListOf(listed.content[0].text).data).toHaveLength(3)

					const standalone = yield* invoke(
						second,
						"create_follow_up",
						definition("standalone", second.id),
						standaloneResponds,
					)
					expect(standalone.isError, standalone.content[0].text).toBe(false)
					const hostedReplay = yield* invoke(
						second,
						"create_follow_up",
						definition("standalone", second.id),
					)
					expect(hostedReplay.isError, hostedReplay.content[0].text).toBe(false)
					expect(followUpIdOf(hostedReplay.content[0].text)).toEqual(
						followUpIdOf(standalone.content[0].text),
					)
					const tenants = yield* TenantClient
					// a workspace object on the release before this one, whose listing write answers nothing
					const laggingResponds = yield* makeSessionAutomationMcp.pipe(
						Effect.provideService(TenantClient, {
							...tenants,
							forTenant: (workspaceId) => {
								const tenant = tenants.forTenant(workspaceId)
								return {
									...tenant,
									recordListingRows: (rows, links) =>
										Effect.as(
											tenant.recordListingRows(rows, links),
											undefined as unknown as boolean,
										),
								}
							},
						}),
					)
					const lagging = yield* invoke(
						second,
						"create_follow_up",
						definition("lagging", second.id),
						laggingResponds,
					)
					expect(lagging.isError, lagging.content[0].text).toBe(false)
					const laggingReplay = yield* invoke(
						second,
						"create_follow_up",
						definition("lagging", second.id),
						standaloneResponds,
					)
					expect(laggingReplay.isError, laggingReplay.content[0].text).toBe(false)
					expect(followUpIdOf(laggingReplay.content[0].text)).toEqual(
						followUpIdOf(lagging.content[0].text),
					)
					const standaloneReceipts = yield* call<{ data: ReadonlyArray<{ type: string }> }>(
						apiFetch,
						"GET",
						`/v1/sessions/${second.id}/events`,
					)
					expect(
						standaloneReceipts.body.data.filter(({ type }) => type === "agent.mcp_tool_result"),
					).toHaveLength(2)

					const automation = yield* call(apiFetch, "GET", `/v1/automations/${id}`)
					expect(automation.body).toMatchObject({
						creator_session_id: first.id,
						agent: null,
						status: "paused",
					})
					const archived = yield* invoke(first, "archive_follow_up", { automation_id: id })
					expect(archived.isError, archived.content[0].text).toBe(false)
					const replay = yield* invoke(first, "create_follow_up", definition("first"))
					expect(replay.isError, replay.content[0].text).toBe(false)
					expect(replay.content[0].text).toContain('"status":"archived"')
					yield* Effect.sync(turnGate.resolve)
					const idle = yield* sessions
						.forSession(first.id)
						.getState()
						.pipe(
							Effect.repeat({
								schedule: Schedule.spaced("20 millis"),
								until: (session) => session.status === "idle",
								times: 200,
							}),
						)
					expect(idle.status).toBe("idle")
					const removed = yield* call(apiFetch, "DELETE", `/v1/sessions/${first.id}`)
					expect(removed.status, JSON.stringify(removed.body)).toBe(200)
					for (const followUp of followUpListOf(listed.content[0].text).data) {
						const after = yield* call(apiFetch, "GET", `/v1/automations/${followUp.id}`)
						expect(after.body).toMatchObject({ status: "archived" })
					}
					const closed = yield* invoke(first, "create_follow_up", definition("after-delete"))
					expect(closed.content[0].text).toContain("no longer running")
				}).pipe(Effect.ensuring(Effect.sync(turnGate.resolve))),
			undefined,
			undefined,
			undefined,
			undefined,
			{
				mcpTools: [],
				respond: async (model, context) => {
					await turnGate.promise
					return makeAssistantReply(model, null, `Done: ${extractLastUserText(context)}`, 3, 1)
				},
			},
		)
	},
)

const workflow = {
	start: "relevant",
	nodes: {
		relevant: {
			type: "decide",
			input: "{{trigger.body.summary}}",
			question: { type: "yes_no", ask: "Is this worth reviewing?" },
			then: { yes: "agent", no: null, unsure: "agent" },
		},
		agent: { type: "agent" },
	},
} satisfies AutomationGraph

it("refuses a body on run before queuing and tells callers where to send input", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Manual",
				start: "done",
				nodes: { done: { type: "end", result: "Done" } },
			})
			expect(saved.status).toBe(201)
			const path = `/v1/automations/${saved.body.id}/run`
			for (const body of [{ input: { list: [1] } }, { bogus: 1 }, {}]) {
				const refused = yield* call<ErrorBody>(apiFetch, "POST", path, body)
				expect(refused.status).toBe(400)
				expect(refused.body.error.message).toContain("run_with_input")
			}
			const runs = yield* call<{ readonly data: ReadonlyArray<unknown> }>(
				apiFetch,
				"GET",
				`${path}s`,
			)
			expect(runs.body.data).toEqual([])
			expect((yield* call(apiFetch, "POST", path)).status).toBe(201)
		}),
	))

it("tests a workflow on as much data as a run accepts", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const graph = {
				start: "rows",
				nodes: {
					rows: {
						type: "transform",
						items: "{{trigger.body.rows}}",
						operation: {
							type: "map",
							fields: { id: "{{trigger.item.id}}", note: "{{trigger.item.note}}" },
						},
						then: { out: "done", error: "refused" },
					},
					done: { type: "end", result: "Selected" },
					refused: { type: "end", result: "Refused" },
				},
			}
			const input = {
				rows: Array.from({ length: 40 }, (_, id) => ({ id, note: "n".repeat(600) })),
			}
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Select rows",
				...graph,
			})
			expect(saved.status, JSON.stringify(saved.body)).toBe(201)
			const queued = yield* call<RunBody>(
				apiFetch,
				"POST",
				`/v1/automations/${saved.body.id}/run_with_input`,
				{ input },
			)
			const settled = yield* readSettledRun(
				call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`),
			)
			expect(settled.body).toMatchObject({ status: "succeeded", result: "Selected" })
			expect(
				yield* call(apiFetch, "POST", `/v1/automation_runs/${queued.body.id}/cancel`),
			).toMatchObject({
				status: 409,
				body: { error: { message: expect.stringContaining("finished") } },
			})
			const tested = yield* call(apiFetch, "POST", "/v1/automations/test", {
				...graph,
				trigger: { body: input },
			})
			expect(tested.status, JSON.stringify(tested.body)).toBe(200)
			expect(tested.body).toMatchObject({ verdict: "completed", result: "Selected" })
		}),
	))

it("runs a workflow without Automation defaults", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const graph = {
				start: "choose",
				nodes: {
					choose: {
						type: "if",
						cases: [
							{
								when: { all: [{ value: "{{trigger.body.ok}}", op: "equals", to: true }] },
								then: "done",
							},
						],
						else: "done",
					},
					done: { type: "end", result: "Finished" },
				},
			}
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Model-free workflow",
				...graph,
			})
			expect(saved.status).toBe(201)
			expect(saved.body).toMatchObject({ agent: null, environment_id: null, initial_events: null })
			const queued = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${saved.body.id}/run`)
			expect(queued.status).toBe(201)
			const settled = yield* readSettledRun(
				call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`),
			)
			expect(settled.body).toMatchObject({
				status: "succeeded",
				session_id: null,
				agent: null,
				result: "Finished",
			})
			const missing = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
				name: "Incomplete workflow",
				start: "delegate",
				nodes: { delegate: { type: "agent" } },
			})
			expect(missing.status).toBe(400)
			expect(missing.body.error.message).toContain("delegate:")
		}),
	))

it("previews only the selected workflow step using sample outputs", { timeout: 30_000 }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const graph = {
				start: "source",
				nodes: {
					source: {
						type: "http",
						method: "POST",
						url: "https://example.com/receipts",
						guard: { ask: "Is this receipt ready to send?" },
						then: { out: "check", error: null, refused: null },
					},
					check: {
						type: "if",
						cases: [
							{
								when: { all: [{ value: "{{nodes.source.output.ready}}", op: "equals", to: true }] },
								then: "review",
							},
						],
						else: null,
					},
					review: {
						type: "decide",
						input: "May we send {{trigger.body.title}}?",
						question: { type: "yes_no", ask: "Is it ready?" },
						then: { yes: null, no: null, unsure: null },
					},
				},
			}
			const trigger = { body: { title: "Inventory" } }
			const selected = yield* call(apiFetch, "POST", "/v1/automations/test", {
				...graph,
				trigger,
				step: { node: "check", samples: { source: { output: { ready: true } } } },
			})
			expect(selected.status).toBe(200)
			expect(selected.body).toMatchObject({
				verdict: "completed",
				steps: [{ node: "check", type: "if", exit: "case_1" }],
			})
			const model = yield* call(apiFetch, "POST", "/v1/automations/test", {
				...graph,
				trigger,
				step: { node: "review" },
			})
			expect(model.body).toMatchObject({
				verdict: "waiting",
				steps: [{ node: "review", type: "decide", exit: null }],
			})
			const guarded = yield* call(apiFetch, "POST", "/v1/automations/test", {
				...graph,
				trigger,
				step: { node: "source" },
			})
			expect(guarded.body).toMatchObject({
				verdict: "waiting",
				steps: [{ node: "source", type: "http", exit: null }],
			})
			const absent = yield* call(apiFetch, "POST", "/v1/automations/test", {
				...graph,
				trigger,
				step: { node: "removed" },
			})
			expect(absent.status).toBe(400)

			const absentIn = Effect.fnUntraced(function* (body: unknown) {
				const { status, body: preview } = yield* call<{
					readonly absent_references?: ReadonlyArray<unknown>
				}>(apiFetch, "POST", "/v1/automations/test", body)
				expect(status, JSON.stringify(preview)).toBe(200)
				return preview.absent_references
			})
			expect(selected.body).not.toHaveProperty("absent_references")
			expect(yield* absentIn({ ...graph, trigger, step: { node: "check" } })).toEqual([
				{ node: "check", path: "nodes.source.output.ready" },
			])
			expect(
				yield* absentIn({
					start: "pick",
					nodes: {
						pick: {
							type: "transform",
							items: "{{trigger.body.rows}}",
							operation: {
								type: "map",
								fields: { some: "{{trigger.item.note}}", none: "{{trigger.item.nmae}}" },
							},
							then: { out: "route", error: null },
						},
						route: {
							type: "if",
							cases: [
								{ when: { all: [{ value: "{{trigger.body.vip}}", op: "exists" }] }, then: null },
							],
							else: "done",
						},
						done: {
							type: "end",
							result:
								"{{ trigger.body.ordr }} {{trigger.body.ordr}} {{trigger#/body/a~1b}} {{trigger.body.empty}} {{trigger.body.nothing}} {{trigger.body.rows.0.note}} {{trigger.body.rows.5}} {{nodes.pick.output.0.none}}",
						},
					},
					trigger: {
						body: { order: 7, empty: "", nothing: null, rows: [{ note: "a" }, { name: "b" }] },
					},
				}),
			).toEqual([
				{ node: "pick", path: "trigger.item.nmae" },
				{ node: "done", path: "trigger.body.ordr" },
				{ node: "done", path: "trigger#/body/a~1b" },
				{ node: "done", path: "trigger.body.rows.5" },
			])
			expect(
				yield* absentIn({
					start: "ask",
					nodes: { ask: { type: "agent" } },
					text: "Look at {{trigger.body.tilte}}",
					trigger,
				}),
			).toEqual([{ node: "ask", path: "trigger.body.tilte" }])
		}),
	),
)

it("reports the Automation revision selected at each firing", { timeout: 30_000 }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const original = {
				name: "Released workflow",
				start: "done",
				nodes: { done: { type: "end", result: "Original result" } },
			}
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", original)
			expect(created.status).toBe(201)
			const path = `/v1/automations/${created.body.id}`
			const before = yield* call<RunBody>(apiFetch, "POST", `${path}/run`)
			expect(before.status).toBe(201)
			yield* readSettledRun(call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${before.body.id}`))
			const edited = yield* call(apiFetch, "POST", path, {
				start: "done",
				nodes: { done: { type: "end", result: "Revised result" } },
			})
			expect(edited.status, JSON.stringify(edited.body)).toBe(200)
			const after = yield* call<RunBody>(apiFetch, "POST", `${path}/run`)
			expect(after.status).toBe(201)
			const updated = yield* readSettledRun(
				call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${after.body.id}`),
			)
			const unchanged = yield* call(apiFetch, "GET", `/v1/automation_runs/${before.body.id}`)
			expect(unchanged.body).toMatchObject({ automation_revision: 1, result: "Original result" })
			expect(updated.body).toMatchObject({ automation_revision: 2, result: "Revised result" })
			const listed = yield* call<{ data: Array<{ run: number }> }>(apiFetch, "GET", `${path}/runs`)
			expect([...listed.body.data].sort((left, right) => left.run - right.run)).toMatchObject([
				{ run: 1, automation_revision: 1 },
				{ run: 2, automation_revision: 2 },
			])
		}),
	),
)

it(
	"recovers a failed step on its original revision without repeating an earlier write",
	{ timeout: 30_000 },
	() => {
		const requests: Array<string> = []
		const resumed = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		const network = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init)
			const { pathname } = new URL(request.url)
			requests.push(`${request.method} ${pathname}`)
			if (request.method === "POST") {
				return Response.json({ id: "created-article" })
			}
			if (requests.length === 2) {
				return new Response(null, { status: 503 })
			}
			resumed.resolve()
			await release.promise
			return Response.json({ state: "published" })
		}) as typeof fetch
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Publish an article",
						start: "publish",
						nodes: {
							publish: {
								type: "http",
								method: "POST",
								url: "https://publisher.example.com/articles",
								then: { out: "check", error: null },
							},
							check: {
								type: "http",
								method: "GET",
								url: "https://publisher.example.com/articles/{{nodes.publish.output.body.id}}",
								then: { out: "done", error: null },
							},
							done: {
								type: "end",
								result: "{{trigger.body.title}} is {{nodes.check.output.body.state}}",
							},
						},
					})
					expect(created.status, JSON.stringify(created.body)).toBe(201)
					const automation = `/v1/automations/${created.body.id}`
					const fired = yield* call<RunBody>(apiFetch, "POST", `${automation}/run_with_input`, {
						input: { title: "Article 42" },
					})
					const source = `/v1/automation_runs/${fired.body.id}`
					const failure = yield* readSettledRun(call<RunBody>(apiFetch, "GET", source))
					expect(failure.body).toMatchObject({
						status: "failed",
						recoverable_step: { node: "check", position: 2 },
						steps: [
							{ node: "publish", exit: "out" },
							{ node: "check", exit: "error" },
						],
					})
					const changed = yield* call(apiFetch, "POST", automation, {
						start: "updated",
						nodes: { updated: { type: "end", result: "A new revision" } },
					})
					expect(changed.status).toBe(200)
					const recover = callWithHeaders<RunBody>(
						apiFetch,
						"POST",
						`${source}/recover`,
						undefined,
						{
							"idempotency-key": "resume-article",
						},
					)
					const queued = yield* recover
					expect(queued.status, JSON.stringify(queued.body)).toBe(201)
					expect((yield* recover).body.id).toBe(queued.body.id)
					yield* Effect.promise(() => resumed.promise)
					expect(yield* call(apiFetch, "DELETE", `${source}/delivery`)).toMatchObject({
						status: 409,
						body: {
							error: {
								message: "Wait for the recovery run to finish before deleting its source delivery.",
							},
						},
					})
					release.resolve()
					const replay = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`),
					)
					expect(replay.body).toMatchObject({
						status: "succeeded",
						automation_revision: 1,
						recovered_from: { run_id: fired.body.id, node: "check", position: 2 },
						result: "Article 42 is published",
						steps: [{ node: "check", exit: "out" }, { node: "done" }],
					})
					expect((yield* call(apiFetch, "POST", `${source}/recover`)).status).toBe(409)
					const claimed = yield* call(apiFetch, "GET", source)
					expect(claimed.body).not.toHaveProperty("recoverable_step")
					expect((yield* call(apiFetch, "DELETE", `${source}/delivery`)).status).toBe(200)
					expect(yield* call(apiFetch, "POST", `${source}/recover`)).toMatchObject({
						status: 409,
						body: { error: { message: "The original run’s delivery was deleted." } },
					})
					expect(requests).toEqual([
						"POST /articles",
						"GET /articles/created-article",
						"GET /articles/created-article",
					])
				}).pipe(Effect.ensuring(Effect.sync(() => release.resolve()))),
			undefined,
			undefined,
			network,
		)
	},
)

it.each(["is there", "is archived"] as const)(
	"resumes a failed run with the settings it started with, when their Environment %s",
	(old) => {
		let down = true
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Report on an article",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write the original report."),
						start: "check",
						nodes: {
							check: {
								type: "http",
								method: "GET",
								url: "https://publisher.example.com/articles",
								then: { out: "write", error: null },
							},
							write: { type: "agent", then: { done: null, needs_action: null, error: null } },
						},
					})
					expect(created.status, JSON.stringify(created.body)).toBe(201)
					const path = `/v1/automations/${created.body.id}`
					const fired = yield* call<RunBody>(apiFetch, "POST", `${path}/run`)
					const source = `/v1/automation_runs/${fired.body.id}`
					expect(
						(yield* readSettledRun(call<RunBody>(apiFetch, "GET", source))).body,
					).toMatchObject({ status: "failed", recoverable_step: { node: "check" } })
					down = false
					const later = yield* prerequisites(apiFetch)
					const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
						display_name: "Later",
					})
					const edited = yield* call(apiFetch, "POST", path, {
						agent: later.agentId,
						environment_id: later.environmentId,
						initial_events: message("Write the revised report."),
						vault_ids: [vault.body.id],
					})
					expect(edited.status).toBe(200)
					if (old === "is archived") {
						const archive = `/v1/environments/${environmentId}/archive`
						expect((yield* call(apiFetch, "POST", archive)).status).toBe(200)
					}
					const queued = yield* call<RunBody>(apiFetch, "POST", `${source}/recover`)
					expect(queued.status, JSON.stringify(queued.body)).toBe(201)
					const resumed = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`),
					)
					if (old === "is archived") {
						expect(resumed.body).toMatchObject({
							status: "failed",
							steps: [
								{ node: "check", exit: "out" },
								{ node: "write", exit: "error" },
							],
							error: { type: "environment_unavailable" },
						})
						return
					}
					expect(resumed.body).toMatchObject({ status: "succeeded", automation_revision: 1 })
					const session = `/v1/sessions/${resumed.body.steps?.at(-1)?.session_id}`
					expect((yield* call(apiFetch, "GET", session)).body).toMatchObject({
						agent: { id: agentId },
						environment_id: environmentId,
						vault_ids: [],
					})
					const events = yield* call<{ data: ReadonlyArray<{ type: string }> }>(
						apiFetch,
						"GET",
						`${session}/events`,
					)
					expect(events.body.data.filter((event) => event.type === "user.message")).toEqual([
						expect.objectContaining({
							content: [{ type: "text", text: "Write the original report." }],
						}),
					])
				}),
			undefined,
			undefined,
			async () => Response.json({}, { status: down ? 503 : 200 }),
		)
	},
)

it("says to rerun a failed run with no recoverable step, and that a run which did not fail has none", () =>
	run(
		(apiFetch) =>
			Effect.gen(function* () {
				const recoverRunOf = Effect.fnUntraced(function* (nodes: unknown, status: string) {
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Send an article",
						start: "send",
						nodes,
					})
					expect(created.status, JSON.stringify(created.body)).toBe(201)
					const fired = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${created.body.id}/run`,
					)
					const source = `/v1/automation_runs/${fired.body.id}`
					const settled = yield* readSettledRun(call<RunBody>(apiFetch, "GET", source))
					expect(settled.body).toMatchObject({ status })
					expect(settled.body).not.toHaveProperty("recoverable_step")
					return yield* call(apiFetch, "POST", `${source}/recover`)
				})
				const send = {
					type: "http",
					method: "POST",
					url: "https://publisher.example.com/articles",
					then: { out: null, error: null },
				}
				expect(yield* recoverRunOf({ send }, "failed")).toMatchObject({
					status: 409,
					body: {
						error: {
							message:
								"This run has no recoverable failed step. Rerun it to run the current workflow again with the same delivery.",
						},
					},
				})
				expect(
					yield* recoverRunOf({ send: { type: "end", result: "Sent" } }, "succeeded"),
				).toMatchObject({
					status: 409,
					body: { error: { message: "This run did not fail, so it has no step to recover." } },
				})
			}),
		undefined,
		undefined,
		async () => new Response(null, { status: 503 }),
	))

it(
	"resumes past finished agent steps, inline ones included, without running or paying for them again",
	{ timeout: 45_000 },
	() => {
		let reads = 0
		const network = (async () =>
			(reads += 1) === 1
				? new Response(null, { status: 503 })
				: Response.json({ state: "published" })) as typeof fetch
		const prompts: Array<string> = []
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const agentStep = (prompt: string, done: string) => ({
						type: "agent",
						agent: { type: "agent", id: agentId, version: 1 },
						environment_id: environmentId,
						prompt,
						then: { done, needs_action: null, error: null },
					})
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Write, review and verify",
						start: "write",
						nodes: {
							write: agentStep("Write it", "checks"),
							checks: {
								type: "parallel",
								branches: {
									review: { type: "inline", start: "review" },
									live: { type: "inline", start: "check" },
								},
								then: { out: "done", error: null },
							},
							review: agentStep("Review it", "reviewed"),
							reviewed: { type: "end", result: "{{nodes.review.output.text}}" },
							check: {
								type: "http",
								method: "GET",
								url: "https://publisher.example.com/articles/42",
								then: { out: "checked", error: null },
							},
							checked: { type: "end", result: "{{nodes.check.output.body.state}}" },
							done: {
								type: "end",
								result:
									"{{nodes.write.output.text}}; {{nodes.checks.output.review.result}}; {{nodes.checks.output.live.result}}",
							},
						},
					})
					expect(created.status, JSON.stringify(created.body)).toBe(201)
					const fired = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${created.body.id}/run`,
					)
					const source = `/v1/automation_runs/${fired.body.id}`
					const failed = yield* readSettledRun(call<RunBody>(apiFetch, "GET", source))
					expect(failed.body, JSON.stringify(failed.body)).toMatchObject({
						status: "failed",
						recoverable_step: { node: "checks", branch: { node: "check" } },
					})
					const spent = () =>
						Effect.gen(function* () {
							const sessions = yield* call<{ data: ReadonlyArray<{ id: string }> }>(
								apiFetch,
								"GET",
								"/v1/sessions",
							)
							const usage = yield* call(apiFetch, "GET", "/v1/usage")
							expect(usage.status, JSON.stringify(usage.body)).toBe(200)
							return { sessions: sessions.body.data.length, usage: usage.body }
						})
					const before = yield* spent()
					expect(before.sessions).toBe(2)
					const queued = yield* call<RunBody>(apiFetch, "POST", `${source}/recover`)
					expect(queued.status, JSON.stringify(queued.body)).toBe(201)
					const resumed = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`),
					)
					expect(resumed.body, JSON.stringify(resumed.body)).toMatchObject({
						status: "succeeded",
						steps: [{ node: "checks", reused_branches: ["review"] }, { node: "done" }],
						result: "Done: Write it; Done: Review it; published",
					})
					expect([...prompts].sort()).toEqual(["Review it", "Write it"])
					expect(yield* spent()).toEqual(before)
				}),
			undefined,
			undefined,
			network,
			undefined,
			{
				respond: async (model, context) => {
					const prompt = extractLastUserText(context)
					prompts.push(prompt)
					return makeAssistantReply(model, null, `Done: ${prompt}`, 4, 2)
				},
			},
		)
	},
)

it(
	"joins an inline branch that ends at an end node with its result, and one that stops at a null exit as skipped",
	{ timeout: 30_000 },
	() => {
		const network = (async () => Response.json({ id: "receipt-7" })) as typeof fetch
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Two branches, one without an end",
						start: "fan",
						nodes: {
							fan: {
								type: "parallel",
								branches: {
									stops: { type: "inline", start: "write" },
									ends: { type: "inline", start: "read" },
								},
								then: { out: "done", error: null },
							},
							write: {
								type: "http",
								method: "POST",
								url: "https://publisher.example.com/receipts",
								then: { out: null, error: null },
							},
							read: {
								type: "http",
								method: "GET",
								url: "https://publisher.example.com/receipts/7",
								then: { out: "read_end", error: null },
							},
							read_end: { type: "end", result: "{{nodes.read.output.body.id}}" },
							done: { type: "end", result: "{{nodes.fan.output}}" },
						},
					})
					expect(created.status, JSON.stringify(created.body)).toBe(201)
					const fired = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${created.body.id}/run_with_input`,
						{ input: {} },
					)
					expect(fired.status).toBe(201)
					const settled = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${fired.body.id}`),
					)
					expect(settled.body).toMatchObject({
						status: "succeeded",
						result: JSON.stringify({
							stops: { status: "skipped" },
							ends: { status: "succeeded", result: "receipt-7" },
						}),
					})
				}),
			undefined,
			undefined,
			network,
		)
	},
)

it(
	"recovers the failed read in a nested branch without repeating the settled sibling write",
	{ timeout: 45_000 },
	() => {
		const requests: Array<string> = []
		let reads = 0
		const network = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init)
			const { pathname } = new URL(request.url)
			requests.push(`${request.method} ${pathname}`)
			if (request.method === "POST") {
				return Response.json({ id: "receipt-42" })
			}
			reads += 1
			return reads === 1
				? new Response(null, { status: 503 })
				: Response.json({ state: "published" })
		}) as typeof fetch
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Publish and verify an article",
						start: "checks",
						nodes: {
							checks: {
								type: "parallel",
								branches: {
									review: { type: "inline", start: "verify" },
									inventory: { type: "inline", start: "available" },
								},
								then: { out: "done", error: null },
							},
							verify: {
								type: "parallel",
								branches: {
									receipt: { type: "inline", start: "write" },
									publication: { type: "inline", start: "check" },
								},
								then: { out: "summarize", error: null },
							},
							write: {
								type: "http",
								method: "POST",
								url: "https://publisher.example.com/receipts",
								then: { out: "written", error: null },
							},
							written: { type: "end", result: "{{nodes.write.output.body.id}}" },
							check: {
								type: "http",
								method: "GET",
								url: "https://publisher.example.com/articles/{{trigger.body.slug}}",
								then: { out: "checked", error: null },
							},
							checked: { type: "end", result: "{{nodes.check.output.body.state}}" },
							summarize: {
								type: "end",
								result:
									"{{nodes.verify.output.publication.result}} ({{nodes.verify.output.receipt.result}})",
							},
							available: { type: "end", result: "available" },
							done: {
								type: "end",
								result:
									"{{nodes.checks.output.review.result}} and {{nodes.checks.output.inventory.result}}",
							},
						},
					})
					expect(created.status, JSON.stringify(created.body)).toBe(201)
					const automation = `/v1/automations/${created.body.id}`
					const fired = yield* call<RunBody>(apiFetch, "POST", `${automation}/run_with_input`, {
						input: { slug: "article-42" },
					})
					expect(fired.status).toBe(201)
					const source = `/v1/automation_runs/${fired.body.id}`
					expect(
						(yield* readSettledRun(call<RunBody>(apiFetch, "GET", source))).body,
					).toMatchObject({
						status: "failed",
						recoverable_step: {
							node: "checks",
							position: 1,
							branch: { node: "check", position: 1 },
						},
					})
					const foreign = yield* call<{ id: string }>(apiFetch, "POST", "/v1/workspaces", {
						name: "Another publisher",
					})
					expect(foreign.status).toBe(201)
					expect(
						(yield* callWithHeaders(apiFetch, "POST", `${source}/recover`, undefined, {
							[WORKSPACE_HEADER]: foreign.body.id,
						})).status,
					).toBe(404)
					expect(
						(yield* call(apiFetch, "POST", automation, {
							start: "updated",
							nodes: { updated: { type: "end", result: "A new revision" } },
						})).status,
					).toBe(200)
					const recover = callWithHeaders<RunBody>(
						apiFetch,
						"POST",
						`${source}/recover`,
						undefined,
						{
							"idempotency-key": "resume-publication",
						},
					)
					const queued = yield* recover
					expect(queued.status, JSON.stringify(queued.body)).toBe(201)
					expect((yield* recover).body.id).toBe(queued.body.id)
					const recovered = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`),
					)
					expect(recovered.body).toMatchObject({
						status: "succeeded",
						automation_revision: 1,
						recovered_from: { run_id: fired.body.id, branch: { node: "check", position: 1 } },
						result: "published (receipt-42) and available",
						steps: [
							{ node: "checks", exit: "out", reused_branches: ["inventory"] },
							{ node: "done" },
						],
					})
					expect(requests.filter((request) => request.startsWith("POST"))).toEqual([
						"POST /receipts",
					])
					expect(requests.filter((request) => request.startsWith("GET"))).toEqual([
						"GET /articles/article-42",
						"GET /articles/article-42",
					])
				}),
			undefined,
			undefined,
			network,
		)
	},
)

it("lists only ids in a run whose session matches two credentials", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { environmentId } = yield* prerequisites(apiFetch)
			const url = "https://tracker.example.com/v1"
			const agent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
				name: "Tracker",
				model: "gpt-4o-mini",
				tools: [
					{
						type: "openapi_toolset",
						name: "tracker",
						document: {
							openapi: "3.1.0",
							info: { title: "Tracker", version: "1" },
							servers: [{ url }],
							paths: {
								"/issues": {
									get: { operationId: "listIssues", responses: { "200": { description: "ok" } } },
								},
							},
						},
					},
				],
			})
			expect(agent.status, JSON.stringify(agent.body)).toBe(201)
			const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
				display_name: "Tracker",
			})
			const save = (display_name: string) =>
				call<{ id: string }>(apiFetch, "POST", `/v1/vaults/${vault.body.id}/credentials`, {
					display_name,
					auth: {
						type: "static_secret",
						scope: { match: "prefix", targets: [url] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						token: "tracker-fixture",
					},
				})
			const first = yield* save("Private account")
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Read the tracker",
				agent: agent.body.id,
				environment_id: environmentId,
				initial_events: message("Read the open issues."),
				vault_ids: [vault.body.id],
			})
			expect(created.status, JSON.stringify(created.body)).toBe(201)
			const second = yield* save("Work account")
			const fired = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${created.body.id}/run`)
			const settled = yield* readSettledRun(
				call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${fired.body.id}`),
			)
			expect(settled.body).toMatchObject({
				status: "failed",
				error: { type: "mcp_server_credentials_ambiguous" },
			})
			const told = settled.body.error?.message ?? ""
			expect(told).toContain(first.body.id)
			expect(told).toContain(second.body.id)
			expect(told).not.toContain("account")
		}),
	))

it("says in a step why its credential was refused before anything was sent", async () => {
	const reconnect =
		"needs to be reconnected: its sign-in does not work. Replace its tokens, or sign in again and choose the credential you get in this step."
	const busy = "The connection could not be refreshed. Try again."
	const refusal = (type: string, message: string) => ({
		type,
		message: expect.stringContaining(message),
	})
	const sent: Array<string> = []
	const network: typeof fetch = async (input) => {
		sent.push(new Request(input).url)
		throw new Error("connect ECONNREFUSED private-relay")
	}
	const resolve = async (_credential: string, url: string) =>
		url.includes("/ended")
			? credentialRefused("This connection needs authorization.", true)
			: credentialRefused(busy)
	const custody = {
		read: () => ({
			token: "step-refusal-fixture",
			auth: {
				type: "static_secret" as const,
				scope: { match: "prefix" as const, targets: ["https://tools.example.com/"] },
				send: { type: "header" as const, name: "Authorization", value: "Bearer {token}" },
			},
		}),
		ended: () => false,
	}
	const refused = makeVaultApi(custody, network, resolve)
	const reachable = makeVaultApi(custody, network)
	const mcp = makeVaultMcp(custody, network, resolve)
	await run(
		(apiFetch) =>
			Effect.gen(function* () {
				const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
					display_name: "Issue tracker",
				})
				const credential = yield* call<{ id: string }>(
					apiFetch,
					"POST",
					`/v1/vaults/${vault.body.id}/credentials`,
					{ auth: { ...custody.read().auth, token: custody.read().token } },
				)
				const pair = { vault_id: vault.body.id, credential_id: credential.body.id }
				const http = (path: string) => ({
					type: "http",
					method: "POST",
					url: `https://tools.example.com/${path}`,
					credential: pair,
				})
				const openApi = (path: string) => ({
					type: "tool",
					target: {
						type: "openapi",
						url: "https://tools.example.com/",
						operation: {
							name: "send_note",
							description: "Send a note.",
							method: "post",
							path: `/${path}`,
							parameters: [],
							input_schema: {},
						},
					},
					...pair,
					arguments: {},
				})
				const mcpTool = {
					type: "tool",
					target: { type: "mcp", url: "https://tools.example.com/ended", name: "send_note" },
					...pair,
					arguments: {},
				}
				const errorOf = (step: Readonly<Record<string, Schema.Json>>) =>
					Effect.gen(function* () {
						const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
							name: "Send a note",
							start: "call",
							nodes: {
								call: { ...step, then: { out: "done", error: null } },
								done: { type: "end" },
							},
						})
						expect(created.status, JSON.stringify(created.body)).toBe(201)
						const fired = yield* call<RunBody>(
							apiFetch,
							"POST",
							`/v1/automations/${created.body.id}/run_with_input`,
							{ input: {} },
						)
						const settled = yield* readSettledRun(
							call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${fired.body.id}`),
						)
						expect(settled.body.status).toBe("failed")
						return settled.body.steps?.[0]?.error
					})
				expect({
					http: yield* errorOf(http("ended")),
					openapi: yield* errorOf(openApi("ended")),
					mcp: yield* errorOf(mcpTool),
				}).toEqual({
					http: refusal("http_credential_reconnect_required", reconnect),
					openapi: refusal("tool_credential_reconnect_required", reconnect),
					mcp: refusal("tool_credential_reconnect_required", reconnect),
				})
				expect({
					http: yield* errorOf(http("busy")),
					openapi: yield* errorOf(openApi("busy")),
				}).toEqual({
					http: refusal("http_failed", busy),
					openapi: refusal("tool_failed", busy),
				})
				expect(sent).toEqual([])

				expect({
					http: yield* errorOf(http("down")),
					openapi: yield* errorOf(openApi("down")),
				}).toEqual({
					http: refusal("http_failed", "Check the destination before retrying."),
					openapi: refusal("tool_failed", "Check the tool before retrying."),
				})
				expect(sent).toHaveLength(2)
			}),
		undefined,
		undefined,
		undefined,
		undefined,
		{
			workflowHost: {
				apiCall: (_vault, id, request, _callId, authorization, limit) =>
					Effect.promise(() =>
						(request.url.endsWith("/down") ? reachable : refused)(
							id,
							request,
							undefined,
							authorization,
							limit,
						),
					),
				mcpList: (_vault, id, key, url, limit, callId) =>
					Effect.promise(() => mcp.list(id, key, url, limit, callId)),
				mcpCall: () => Effect.die("Unexpected MCP call"),
			},
		},
	)
})

it("returns resolved tool arguments from Preview without admitting a run", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
				display_name: "Issue tracker",
			})
			const credential = yield* call<{ id: string }>(
				apiFetch,
				"POST",
				`/v1/vaults/${vault.body.id}/credentials`,
				{
					auth: {
						type: "static_secret",
						token: "workflow-preview-fixture",
						scope: { match: "exact", targets: ["https://tools.example.com/mcp"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					},
				},
			)
			const graph = {
				start: "notify",
				nodes: {
					notify: {
						type: "tool",
						target: { type: "mcp", url: "https://tools.example.com/mcp", name: "notify" },
						vault_id: vault.body.id,
						credential_id: credential.body.id,
						arguments: { labels: "{{trigger.body.labels}}" },
						then: { out: "done", error: null },
					},
					done: { type: "end" },
				},
			} satisfies AutomationGraph
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Notify on an issue",
				...graph,
			})
			expect(saved.status).toBe(201)
			const preview = yield* call(apiFetch, "POST", "/v1/automations/test", {
				...graph,
				automation_id: saved.body.id,
				trigger: { body: { labels: ["bug", "urgent"] } },
			})
			expect(preview.status).toBe(200)
			expect(preview.body).toEqual({
				verdict: "waiting",
				steps: [{ node: "notify", type: "tool", exit: null }],
				action: {
					type: "tool",
					node: "notify",
					name: "notify",
					arguments: { labels: ["bug", "urgent"] },
				},
				text: null,
				error: null,
			})
			const runs = yield* call(apiFetch, "GET", `/v1/automations/${saved.body.id}/runs`)
			expect(runs.body).toMatchObject({ data: [] })
		}),
	))

it("validates saved MCP field types in a selected step without dispatching", () => {
	const requests: Array<string> = []
	const network = (async (input) => {
		requests.push(String(input))
		throw new Error("Preview dispatched an MCP operation.")
	}) as typeof fetch
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const url = "https://tools.example.com/mcp"
				const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
					display_name: "Order tools",
				})
				const credential = yield* call<{ id: string }>(
					apiFetch,
					"POST",
					`/v1/vaults/${vault.body.id}/credentials`,
					{
						auth: {
							type: "static_secret",
							token: "mcp-preview-fixture",
							scope: { match: "exact", targets: [url] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						},
					},
				)
				const tool = {
					type: "tool" as const,
					target: { type: "mcp" as const, url, name: "summarize" },
					vault_id: vault.body.id,
					credential_id: credential.body.id,
					argument_fields: {
						count: ["integer"],
						label: ["string", "null"],
						details: [],
						optional: ["string"],
					},
					arguments: { count: "{{trigger.body.count}}", label: null, details: {} },
					then: { out: "done", error: null },
				} satisfies AutomationGraph["nodes"][string]
				const graph = {
					start: "summarize",
					nodes: { summarize: tool, done: { type: "end" } },
				} satisfies AutomationGraph
				const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Summarize order items",
					...graph,
				})
				expect(saved.status).toBe(201)
				const preview = (
					definition: AutomationGraph,
					body: Schema.JsonObject,
					selected = true,
					item?: number,
				) =>
					call(apiFetch, "POST", "/v1/automations/test", {
						...definition,
						automation_id: saved.body.id,
						trigger: { body },
						...(selected
							? { step: { node: "summarize", ...(item === undefined ? {} : { item }) } }
							: {}),
					})
				const error = {
					type: "tool_arguments_invalid",
					message: 'The saved MCP field "count" expects integer.',
				}
				expect(yield* preview(graph, { count: 1.5 })).toMatchObject({
					status: 200,
					body: {
						verdict: "failed",
						action: { node: "summarize", arguments: { count: 1.5 } },
						error,
						steps: [{ node: "summarize", type: "tool", exit: "error", error }],
					},
				})
				expect(yield* preview(graph, { count: 4 })).toMatchObject({
					status: 200,
					body: { verdict: "waiting", error: null },
				})
				expect(yield* preview(graph, { count: 1.5 }, false)).toMatchObject({
					status: 200,
					body: { verdict: "waiting", error: null },
				})
				const { then, ...inline } = tool
				const batch = {
					...graph,
					nodes: {
						...graph.nodes,
						summarize: {
							type: "each",
							items: "{{trigger.body.items}}",
							do: { ...inline, arguments: { count: "{{trigger.item.count}}" } },
							then,
						},
					},
				} satisfies AutomationGraph
				const itemError = { ...error, message: `Item 2: ${error.message}` }
				expect(
					yield* preview(batch, { items: [{ count: 4 }, { count: "7" }, { count: 1.5 }] }),
				).toMatchObject({
					status: 200,
					body: {
						verdict: "failed",
						error: itemError,
						steps: [{ node: "summarize", type: "each", exit: "error", error: itemError }],
					},
				})
				const validItems = { items: [{ count: 4 }, { count: 7 }] }
				expect(yield* preview(batch, validItems)).toMatchObject({
					status: 200,
					body: {
						verdict: "waiting",
						error: null,
						action: {
							node: "summarize",
							name: "summarize",
							arguments: { count: 4 },
							item: { number: 1, count: 2 },
						},
					},
				})
				expect(yield* preview(batch, validItems, true, 2)).toMatchObject({
					status: 200,
					body: {
						verdict: "waiting",
						error: null,
						action: { arguments: { count: 7 }, item: { number: 2, count: 2 } },
					},
				})
				expect(requests).toEqual([])
				const runs = yield* call(apiFetch, "GET", `/v1/automations/${saved.body.id}/runs`)
				expect(runs.body).toMatchObject({ data: [] })
			}),
		undefined,
		undefined,
		network,
	)
})

it("validates resolved OpenAPI arguments in a selected step without dispatching", () => {
	const requests: Array<string> = []
	const network = (async (input) => {
		requests.push(String(input))
		throw new Error("Preview dispatched an OpenAPI operation.")
	}) as typeof fetch
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const url = "https://tools.example.com"
				const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
					display_name: "Issue tracker",
				})
				const credential = yield* call<{ id: string }>(
					apiFetch,
					"POST",
					`/v1/vaults/${vault.body.id}/credentials`,
					{
						auth: {
							type: "static_secret",
							token: "openapi-preview-fixture",
							scope: { match: "prefix", targets: [url] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						},
					},
				)
				const graph = openApiPreviewGraph(url, vault.body.id, credential.body.id)
				const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Update an issue",
					...graph,
				})
				expect(saved.status).toBe(201)
				const preview = (id: Schema.Json, workflow: AutomationGraph = graph) =>
					call<{ readonly http_request?: unknown }>(apiFetch, "POST", "/v1/automations/test", {
						...workflow,
						automation_id: saved.body.id,
						trigger: { body: { id } },
						step: { node: "update" },
					})
				const invalidId = { number: 42 }
				expect(yield* preview(invalidId)).toMatchObject({
					status: 200,
					body: {
						verdict: "failed",
						action: { node: "update", arguments: { path: { id: invalidId } } },
						error: { type: "tool_arguments_invalid" },
						steps: [{ node: "update", exit: "error", error: { type: "tool_arguments_invalid" } }],
					},
				})
				expect(yield* preview(42)).toMatchObject({
					status: 200,
					body: {
						verdict: "waiting",
						action: { node: "update", arguments: { path: { id: 42 } } },
						http_request: {
							method: "POST",
							url: `${url}/issues/42`,
							header_names: ["accept"],
							body: null,
						},
						error: null,
					},
				})
				const tool = graph.nodes.update
				const operation = tool.target.operation
				const withInputs = {
					...graph,
					nodes: {
						update: {
							...tool,
							target: {
								...tool.target,
								operation: {
									...operation,
									parameters: [
										...operation.parameters,
										{ name: "label", in: "query", required: true, style: "form", explode: true },
										{
											name: "x-review",
											in: "header",
											required: true,
											style: "simple",
											explode: false,
										},
									],
									body: { content_type: "application/json", required: true },
								},
							},
							arguments: {
								...tool.arguments,
								query: { label: "needs review" },
								headers: { "x-review": "private-preview-header-value" },
								body: { state: "open" },
							},
						},
					},
				} satisfies AutomationGraph
				const encoded = yield* preview("new issue", withInputs)
				expect(encoded.status).toBe(200)
				expect(encoded.body.http_request).toEqual({
					method: "POST",
					url: `${url}/issues/new%20issue?label=needs%20review`,
					header_names: ["x-review", "content-type", "accept"],
					body: '{"state":"open"}',
				})
				expect(JSON.stringify(encoded.body)).not.toContain("openapi-preview-fixture")
				const options = {
					...graph,
					nodes: {
						update: {
							...tool,
							target: { ...tool.target, operation: { ...operation, method: "options" } },
						},
					},
				} satisfies AutomationGraph
				expect((yield* preview(42, options)).body.http_request).toMatchObject({
					method: "OPTIONS",
					url: `${url}/issues/42`,
				})
				const iteration = openApiEachPreviewGraph(url, vault.body.id, credential.body.id)
				const previewItems = (items: ReadonlyArray<Schema.Json>, item?: number) =>
					call(apiFetch, "POST", "/v1/automations/test", {
						...iteration,
						automation_id: saved.body.id,
						trigger: { body: { items } },
						step: { node: "update", ...(item === undefined ? {} : { item }) },
					})
				const itemError = {
					type: "tool_arguments_invalid",
					message: "Item 2: The arguments do not fit this OpenAPI operation.",
				}
				expect(yield* previewItems([{ id: 42 }, { id: invalidId }])).toMatchObject({
					status: 200,
					body: {
						verdict: "failed",
						error: itemError,
						steps: [{ node: "update", type: "each", exit: "error", error: itemError }],
					},
				})
				expect(yield* previewItems([{ id: 42 }, { id: 43 }], 2)).toMatchObject({
					status: 200,
					body: {
						verdict: "waiting",
						http_request: {
							method: "POST",
							url: `${url}/issues/43`,
							item: { number: 2, count: 2 },
						},
						error: null,
					},
				})
				expect(requests).toEqual([])
				const runs = yield* call(apiFetch, "GET", `/v1/automations/${saved.body.id}/runs`)
				expect(runs.body).toMatchObject({ data: [] })
			}),
		undefined,
		undefined,
		network,
	)
})

it("retrieves immutable workflow definitions by revision after a live edit", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Publish changes",
				start: "done",
				nodes: { done: { type: "end", result: "first version" } },
			})
			expect(saved.status).toBe(201)
			const path = `/v1/automations/${saved.body.id}`
			const updated = yield* call<AutomationBody>(apiFetch, "POST", path, {
				name: "Publish an update",
				start: "updated",
				nodes: { updated: { type: "end", result: "second version" } },
			})
			expect(updated.status).toBe(200)
			expect(updated.body.revision).toBe(2)

			const first = yield* call(apiFetch, "GET", `${path}/versions/1`)
			expect(first.status).toBe(200)
			expect(first.body).toMatchObject({
				type: "automation_version",
				automation_id: saved.body.id,
				revision: 1,
				name: "Publish changes",
				start: "done",
				nodes: { done: { type: "end", result: "first version" } },
				initial_events: null,
			})
			const second = yield* call(apiFetch, "GET", `${path}/versions/2`)
			expect(second.status).toBe(200)
			expect(second.body).toMatchObject({
				revision: 2,
				name: "Publish an update",
				start: "updated",
				nodes: { updated: { type: "end", result: "second version" } },
			})
			const missing = yield* call(apiFetch, "GET", `${path}/versions/3`)
			expect(missing.status).toBe(404)
		}),
	))

it(
	"runs the published workflow until its saved draft is explicitly published",
	{ timeout: 30_000 },
	() =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const original = {
					name: "Published workflow",
					metadata: { project: "inventory" },
					start: "done",
					nodes: { done: { type: "end", result: "first revision" } },
				}
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", original)
				expect(created.status).toBe(201)
				const path = `/v1/automations/${created.body.id}`
				const empty = yield* call(apiFetch, "GET", `${path}/draft`)
				expect(empty.status).toBe(200)
				expect(empty.body).toMatchObject({ revision: 0, draft: { status: "empty" } })
				const definition = {
					name: "Draft workflow",
					description: "Use the new inventory result.",
					start: "after",
					nodes: { after: { type: "end", result: "second revision" } },
				}
				const saved = yield* call(apiFetch, "PUT", `${path}/draft`, {
					revision: 0,
					base_revision: 1,
					definition,
				})
				expect(saved.status, JSON.stringify(saved.body)).toBe(200)
				expect(saved.body).toMatchObject({
					revision: 1,
					draft: { status: "saved", base_revision: 1, definition },
				})
				const live = yield* call(apiFetch, "GET", path)
				expect(live.body).toMatchObject({ revision: 1, ...original })
				expect((yield* call(apiFetch, "POST", `${path}/run`)).status).toBe(201)
				const first = yield* settledRuns(apiFetch, created.body.id, 1)
				expect(first.body.data).toMatchObject([
					{ run: 1, status: "succeeded", result: "first revision", session_id: null },
				])
				const stale = yield* call(apiFetch, "POST", `${path}/draft/publish`, { revision: 0 })
				expect(stale.status).toBe(409)
				const published = yield* call(apiFetch, "POST", `${path}/draft/publish`, { revision: 1 })
				expect(published.status).toBe(200)
				expect(published.body).toEqual({
					automation_id: created.body.id,
					revision: 2,
					draft_revision: 2,
				})
				const revised = yield* call(apiFetch, "GET", path)
				expect(revised.body).toMatchObject({
					...definition,
					revision: 2,
					metadata: original.metadata,
				})
				const consumed = yield* call(apiFetch, "GET", `${path}/draft`)
				expect(consumed.body).toMatchObject({ revision: 2, draft: { status: "empty" } })
				expect((yield* call(apiFetch, "POST", `${path}/run`)).status).toBe(201)
				const after = yield* settledRuns(apiFetch, created.body.id, 2)
				expect([...after.body.data].sort((left, right) => left.run - right.run)).toMatchObject([
					{ run: 1, status: "succeeded", result: "first revision", session_id: null },
					{ run: 2, status: "succeeded", result: "second revision", session_id: null },
				])
			}),
		),
)

it("says why a draft request is refused and what to send instead", { timeout: 30_000 }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const definition = {
				name: "Workflow",
				start: "done",
				nodes: { done: { type: "end", result: "first" } },
			}
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", definition)
			const { id } = created.body
			const path = `/v1/automations/${id}`
			const refusal = (method: string, route: string, body?: unknown) =>
				Effect.map(call<ErrorBody>(apiFetch, method, `${path}/${route}`, body), (answer) => {
					expect(answer.status, JSON.stringify(answer.body)).toBe(409)
					return answer.body.error
				})
			const save = (revision: number, base_revision: number) => ({
				revision,
				base_revision,
				definition,
			})

			expect((yield* refusal("POST", "draft/publish", { revision: 0 })).message).toBe(
				`Automation ${id} has no draft to publish. Save one first.`,
			)
			expect((yield* call(apiFetch, "PUT", `${path}/draft`, save(0, 1))).status).toBe(200)
			expect((yield* refusal("PUT", "draft", save(0, 1))).message).toBe(
				"The draft is at revision 1, not 0. Read it and try again.",
			)

			const edited = yield* call(apiFetch, "POST", path, { name: "Edited workflow" })
			expect(edited.status).toBe(200)
			const moved =
				"The published workflow is at revision 2, not 1. Compare it with the draft, then save or restore the draft with base_revision 2."
			expect((yield* refusal("POST", "draft/publish", { revision: 1 })).message).toBe(moved)
			expect((yield* refusal("PUT", "draft", save(1, 1))).message).toBe(moved)
			expect((yield* call(apiFetch, "PUT", `${path}/draft`, save(1, 2))).status).toBe(200)

			expect((yield* call(apiFetch, "POST", `${path}/archive`)).status).toBe(200)
			for (const [method, route, body] of [
				["GET", "draft", undefined],
				["PUT", "draft", save(2, 2)],
				["POST", "draft/publish", { revision: 2 }],
				["POST", "draft/restore", { revision: 2, base_revision: 2, source_revision: 1 }],
			] as const) {
				expect(yield* refusal(method, route, body)).toMatchObject({
					code: "resource_archived",
					message: `Automation ${id} is archived.`,
				})
			}
		}),
	),
)

it("restores an earlier published Automation into an empty draft", { timeout: 30_000 }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const first = {
				name: "First workflow",
				start: "done",
				nodes: { done: { type: "end", result: "original result" } },
			}
			const second = {
				name: "Second workflow",
				start: "done",
				nodes: { done: { type: "end", result: "updated result" } },
			}
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", first)
			expect(created.status).toBe(201)
			const path = `/v1/automations/${created.body.id}`
			expect((yield* call(apiFetch, "POST", path, second)).status).toBe(200)
			const restore = { revision: 0, base_revision: 2, source_revision: 1 }
			const restored = yield* call(apiFetch, "POST", `${path}/draft/restore`, restore)
			expect(restored.status, JSON.stringify(restored.body)).toBe(200)
			expect(restored.body).toMatchObject({
				revision: 1,
				draft: { status: "saved", base_revision: 2, source_revision: 1, definition: first },
			})
			expect((yield* call(apiFetch, "GET", `${path}/draft`)).body).toEqual(restored.body)
			expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ revision: 2, ...second })
			const occupied = yield* call(apiFetch, "POST", `${path}/draft/restore`, {
				...restore,
				revision: 1,
			})
			expect(occupied.status).toBe(409)
			const receipt = yield* call(apiFetch, "POST", `${path}/draft/publish`, { revision: 1 })
			expect(receipt.status, JSON.stringify(receipt.body)).toBe(200)
			expect(receipt.body).toMatchObject({ revision: 3, draft_revision: 2 })
			const stale = yield* call(apiFetch, "POST", `${path}/draft/restore`, {
				...restore,
				revision: 2,
			})
			expect(stale.status).toBe(409)
			const current = yield* call(apiFetch, "POST", `${path}/draft/restore`, {
				revision: 2,
				base_revision: 3,
				source_revision: 3,
			})
			expect(current.status).toBe(409)
			for (const [revision, expected] of [
				[1, first],
				[2, second],
				[3, first],
			] as const) {
				const version = yield* call(apiFetch, "GET", `${path}/versions/${revision}`)
				expect(version.status).toBe(200)
				expect(version.body).toMatchObject({ revision, ...expected })
			}
			expect((yield* call(apiFetch, "POST", `${path}/run`)).status).toBe(201)
			expect((yield* settledRuns(apiFetch, created.body.id, 1)).body.data).toMatchObject([
				{
					automation_revision: 3,
					status: "succeeded",
					result: "original result",
					session_id: null,
				},
			])
		}),
	),
)

it("publishes a draft with both pinned default resources", { timeout: 30_000 }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const original = {
				name: "Inventory workflow",
				start: "done",
				nodes: { done: { type: "end", result: "Ready" } },
			}
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", original)
			expect(created.status).toBe(201)
			const path = `/v1/automations/${created.body.id}`
			const draft = {
				revision: 0,
				base_revision: 1,
				definition: {
					...original,
					name: "📦".repeat(MAX_AUTOMATION_NAME_LENGTH),
					description: "📦".repeat(MAX_AUTOMATION_DESCRIPTION_LENGTH),
					agent: { type: "agent", id: agentId, version: 1 },
					environment_id: environmentId,
				},
			}
			for (const field of ["name", "description"] as const) {
				const oversized = yield* call(apiFetch, "PUT", `${path}/draft`, {
					...draft,
					definition: { ...draft.definition, [field]: draft.definition[field] + "📦" },
				})
				expect(oversized.status).toBe(400)
			}
			const saved = yield* call(apiFetch, "PUT", `${path}/draft`, draft)
			expect(saved.status, JSON.stringify(saved.body)).toBe(200)
			const published = yield* call(apiFetch, "POST", `${path}/draft/publish`, { revision: 1 })
			expect(published.status, JSON.stringify(published.body)).toBe(200)
			expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({
				...original,
				revision: 2,
				name: draft.definition.name,
				description: draft.definition.description,
				agent: { id: agentId, version: 1 },
				environment_id: environmentId,
			})
		}),
	),
)

it("clears workflow defaults and removes the Automation from the default Agent filter", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const base = {
				name: "Optional defaults",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Review."),
			}
			const shortcut = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
				name: "Incomplete shortcut",
			})
			expect(shortcut.status).toBe(400)
			const delegated = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Independent Agent node",
				start: "delegate",
				nodes: {
					delegate: {
						type: "agent",
						agent: { type: "agent", id: agentId, version: 1 },
						environment_id: environmentId,
						prompt: "Review.",
					},
				},
			})
			expect(delegated.status).toBe(201)
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				...base,
				start: "done",
				nodes: { done: { type: "end", result: "Finished" } },
			})
			expect(saved.status).toBe(201)
			const byAgent = `/v1/automations?agent_id=${agentId}`
			const list = (path: string) =>
				call<{ data: ReadonlyArray<AutomationBody> }>(apiFetch, "GET", path)
			expect((yield* list(byAgent)).body.data.map(({ id }) => id)).toEqual([saved.body.id])
			const updated = yield* call<AutomationBody>(
				apiFetch,
				"POST",
				`/v1/automations/${saved.body.id}`,
				{
					agent: null,
					environment_id: null,
					initial_events: null,
				},
			)
			expect(updated.status).toBe(200)
			expect(updated.body).toMatchObject({
				agent: null,
				environment_id: null,
				initial_events: null,
			})
			expect((yield* list(byAgent)).body.data).toEqual([])
			expect((yield* list("/v1/automations")).body.data.map(({ id }) => id)).toEqual(
				expect.arrayContaining([saved.body.id, delegated.body.id]),
			)
			const route = `/v1/automations/${saved.body.id}`
			const withAgent = yield* call<AutomationBody>(apiFetch, "POST", route, { agent: agentId })
			expect(withAgent).toMatchObject({
				status: 200,
				body: { agent: { id: agentId, version: 1 }, environment_id: null },
			})
			const withBoth = yield* call<AutomationBody>(apiFetch, "POST", route, {
				environment_id: environmentId,
			})
			expect(withBoth).toMatchObject({
				status: 200,
				body: { agent: { id: agentId, version: 1 }, environment_id: environmentId },
			})
			const replacement = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
				name: "Replacement workflow Environment",
			})
			const switched = yield* call<AutomationBody>(apiFetch, "POST", route, {
				agent: null,
				environment_id: replacement.body.id,
			})
			expect(switched).toMatchObject({
				status: 200,
				body: { agent: null, environment_id: replacement.body.id },
			})
		}),
	))

it("refuses a node of no known type, or of none, naming the node types", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			for (const check of [{ type: "condition", if: "x" }, { if: "x" }]) {
				const refused = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					name: "Workflow",
					start: "check",
					nodes: { check, done: { type: "end" } },
				})
				expect(refused.status).toBe(400)
				expect(refused.body.error.message).toContain(
					"Expected a workflow node whose type is one of: model,",
				)
				expect(refused.body.error.message).toContain(", if, decide")
				expect(refused.body.error.message).not.toContain("AutomationNode")
			}
		}),
	))

it("refuses incomplete graphs, invalid references and decisions without a configured provider", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const base = {
				name: "Workflow",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Review."),
			}
			const missingNodes = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
				...base,
				start: "agent",
			})
			expect(missingNodes.status).toBe(400)
			expect(missingNodes.body.error.code).toBe("automation_graph_unusable")
			const invalidMessage = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
				...base,
				initial_events: message("{{nodes.missing.answer}}"),
			})
			expect(invalidMessage.status).toBe(400)
			expect(invalidMessage.body.error.message).toContain('"missing" is not a node')
			const noProvider = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
				...base,
				...workflow,
			})
			expect(noProvider.status).toBe(400)
			expect(noProvider.body.error.code).toBe("decision_model_unavailable")
			expect(noProvider.body.error.message).toContain("TYPESAFE_API_KEY")
			expect(noProvider.body.error.message).toContain("provider_credential_id")
		}),
	))

it(
	"previews typed gates, routes saved deliveries, and exposes filtered run history",
	{ timeout: 20_000 },
	() => {
		const sent: Array<string> = []
		const network: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			expect(request.url).toBe("https://api.typesafe.ai/v1/systemone")
			expect(request.headers.get("authorization")).toBe("Bearer workflow-fixture")
			const body = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }))(
				await request.json(),
			)
			sent.push(body.state)
			if (body.state === "expired") {
				return new Response(null, { status: 401 })
			}
			const probability = body.state === "noise" ? 0.04 : body.state === "maybe" ? 0.58 : 0.94
			return Response.json({
				answers: { answer: { type: "noul", noul: probability } },
				usage: { input_tokens: 27 },
			})
		}
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const text = "Review {{trigger.body.summary}} ({{nodes.relevant.answer}})."
					const fixture = (summary: string) => ({
						summary,
						private_value: "never sent to the judgment model",
					})
					const preview = yield* call<{
						readonly text: string
						readonly verdict: string
						readonly steps: ReadonlyArray<AutomationRunStep>
					}>(apiFetch, "POST", "/v1/automations/test", {
						...workflow,
						text,
						trigger: { source: "webhook", body: fixture("maybe") },
					})
					expect(preview.status).toBe(200)
					expect(preview.body).toMatchObject({
						verdict: "agent",
						text: "Review maybe (unsure).",
						steps: [{ exit: "unsure", input_tokens: 27 }, { type: "agent" }],
					})
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Gate",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message(text),
						...workflow,
					})
					expect(created.status).toBe(201)
					expect(created.body).toMatchObject({
						...workflow,
						run_count: 0,
						started_count: 0,
						skipped_count: 0,
					})
					const id = created.body.id
					const executor = yield* AutomationRunExecutor
					const fire = (summary: string) =>
						executor.startRun({
							automation_id: AutomationId.make(id),
							workspace_id: DEFAULT_WORKSPACE_ID,
							trigger_type: "webhook",
							delivery: { source: "webhook", body: JSON.stringify(fixture(summary)) },
						})
					for (const [index, summary] of ["noise", "action", "maybe", "expired"].entries()) {
						expect((yield* fire(summary)).status).toBe("started")
						const number = index + 1
						const path = `/v1/automation_runs/arun_${id}_${number}`
						const outcome = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
						expect(outcome.status).toBe(200)
						const status =
							summary === "noise" ? "skipped" : summary === "expired" ? "failed" : "started"
						expect(outcome.body.status).toBe(status)
						if (status === "started") {
							expect(outcome.body.steps?.at(-1)).toMatchObject({
								node: "agent",
								agent: { id: agentId, version: 1 },
								session_id: `sess_${id}_${number}`,
							})
							const session = yield* waitForSession(
								apiFetch,
								`sess_${id}_${number}`,
								(snapshot) => snapshot.status === "idle",
							)
							expect(session.status).toBe("idle")
							const events = yield* call<{ readonly data: ReadonlyArray<unknown> }>(
								apiFetch,
								"GET",
								`/v1/sessions/sess_${id}_${number}/events`,
							)
							expect(events.body.data).toContainEqual(
								expect.objectContaining({
									type: "user.message",
									content: [
										{
											type: "text",
											text: `Review ${summary} (${summary === "action" ? "yes" : "unsure"}).`,
										},
									],
								}),
							)
						} else {
							expect(outcome.body.session_id).toBeNull()
							expect(
								(yield* call(apiFetch, "GET", `/v1/sessions/sess_${id}_${number}`)).status,
							).toBe(404)
						}
						const delivery = yield* call(apiFetch, "GET", `${path}/delivery`)
						expect(delivery.status).toBe(200)
						expect(delivery.body).toEqual({
							source: "webhook",
							event: null,
							body: fixture(summary),
						})
					}
					const get = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
					expect(get.body).toMatchObject({
						run_count: 4,
						started_count: 2,
						skipped_count: 1,
						workflow_usage: { metered_runs: 4, steps: 6, tool_calls: 0 },
						status: "paused",
						pause_reason: "judgment_credential_rejected",
					})
					for (const path of [
						`/v1/automations/${id}/runs?status=skipped`,
						`/v1/automation_runs?automation_id=${id}&status=skipped`,
					]) {
						const list = yield* call<{ readonly data: ReadonlyArray<RunBody> }>(
							apiFetch,
							"GET",
							path,
						)
						expect(list.status).toBe(200)
						expect(list.body.data).toHaveLength(1)
						expect(list.body.data[0]).toMatchObject({
							run: 1,
							status: "skipped",
							steps: [{ exit: "no", input_tokens: 27 }],
						})
					}
					const original = `arun_${id}_1`
					const replayPath = `/v1/automation_runs/${original}/rerun?start=agent`
					const runOnce = { "idempotency-key": "replay-noise" }
					const callsBefore = sent.length
					const replay = yield* call<RunBody>(apiFetch, "POST", replayPath, undefined, runOnce)
					expect(replay.status).toBe(201)
					expect(
						(yield* call<RunBody>(apiFetch, "POST", replayPath, undefined, runOnce)).body,
					).toEqual(replay.body)
					const repeated = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${replay.body.id}`),
					)
					expect(repeated.body).toMatchObject({
						status: "started",
						rerun_of: original,
						steps: [{ node: "agent" }],
					})
					const replayedDelivery = yield* call(
						apiFetch,
						"GET",
						`/v1/automation_runs/${replay.body.id}/delivery`,
					)
					expect(replayedDelivery.body).toMatchObject({ body: fixture("noise") })
					expect(sent).toHaveLength(callsBefore)
					const same = yield* call<AutomationBody>(
						apiFetch,
						"POST",
						`/v1/automations/${id}`,
						workflow,
					)
					expect(same.body.revision).toBe(created.body.revision)
					const replaced = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
						start: "agent",
						nodes: { agent: { type: "agent" } },
						initial_events: message("Review directly."),
					})
					expect(replaced.body).toMatchObject({
						revision: created.body.revision + 1,
						start: "agent",
						nodes: { agent: { type: "agent" } },
					})
					expect(sent).toEqual(["maybe", "noise", "action", "maybe", "expired"])
				}),
			undefined,
			network,
		)
	},
)

it(
	"pins a run delivery for authoring and loses access when the delivery is erased",
	{ timeout: 30_000 },
	() =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const graph = { start: "done", nodes: { done: { type: "end" } } }
				const create = (name: string) =>
					call<AutomationBody>(apiFetch, "POST", "/v1/automations", { name, ...graph })
				const workflow = yield* create("Sample mapping")
				const unrelated = yield* create("Unrelated sample")
				expect(workflow.status).toBe(201)
				expect(unrelated.status).toBe(201)
				const path = `/v1/automations/${workflow.body.id}`
				const input = { accepted: false, count: 0, entries: [{ name: "example" }] }
				const firing = yield* call<RunBody>(apiFetch, "POST", `${path}/run_with_input`, { input })
				expect(firing.status).toBe(201)
				yield* readSettledRun(
					call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${firing.body.id}`),
				)
				const initial = yield* call(apiFetch, "GET", `${path}/sample`)
				expect(initial).toMatchObject({ status: 200, body: { revision: 0, sample: null } })
				const request = { revision: 0, run_id: firing.body.id }
				const pinned = yield* call(apiFetch, "PUT", `${path}/sample`, request)
				expect(pinned).toMatchObject({
					status: 200,
					body: {
						revision: 1,
						sample: { run_id: firing.body.id, run: 1, delivery: { source: "manual", body: input } },
					},
				})
				expect(yield* call(apiFetch, "GET", `${path}/sample`)).toEqual(pinned)
				expect((yield* call(apiFetch, "PUT", `${path}/sample`, request)).status).toBe(409)
				expect(
					(yield* call(apiFetch, "PUT", `/v1/automations/${unrelated.body.id}/sample`, request))
						.status,
				).toBe(404)
				expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({
					revision: 1,
					run_count: 1,
				})
				expect(
					(yield* call(apiFetch, "DELETE", `/v1/automation_runs/${firing.body.id}/delivery`))
						.status,
				).toBe(200)
				expect(yield* call(apiFetch, "GET", `${path}/sample`)).toMatchObject({
					status: 200,
					body: { revision: 1, sample: null },
				})
				expect(
					(yield* call(apiFetch, "PUT", `${path}/sample`, { revision: 1, run_id: firing.body.id }))
						.status,
				).toBe(409)
			}),
		),
)

it("takes the exhausted route of a failed decision in preview and in a saved run", () => {
	const graph = {
		start: "decide",
		nodes: {
			decide: {
				type: "decide",
				input: "{{trigger.body.summary}}",
				question: { type: "yes_no", ask: "Does the request need review?" },
				then: { yes: null, no: null, unsure: null, error: "decide" },
				repeat: { exit: "error", max_attempts: 2, exhausted: "unavailable" },
			},
			unavailable: { type: "end", result: "Decision unavailable" },
		},
	} satisfies AutomationGraph
	const step = {
		node: "decide",
		exit: "error",
		error: { type: "judgment_credential_rejected" },
	}
	const outcome = {
		result: "Decision unavailable",
		steps: [
			{ ...step, repeat: { attempt: 1, exhausted: false } },
			{ ...step, visit: 2, repeat: { attempt: 2, exhausted: true } },
			{ node: "unavailable", type: "end" },
		],
	}
	const input = { summary: "Request a review" }
	let calls = 0
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const preview = yield* call(apiFetch, "POST", "/v1/automations/test", {
					...graph,
					text: "Review.",
					trigger: { source: "webhook", body: input },
				})
				expect(preview.status).toBe(200)
				expect(preview.body).toMatchObject({ verdict: "completed", ...outcome })
				expect(calls).toBe(2)

				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					...graph,
					name: "Bounded decision retry",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Review."),
				})
				expect(saved.status).toBe(201)
				const admitted = yield* call<RunBody>(
					apiFetch,
					"POST",
					`/v1/automations/${saved.body.id}/run_with_input`,
					{ input },
				)
				expect(admitted.status).toBe(201)
				const settled = yield* readSettledRun(
					call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${admitted.body.id}`),
				)
				expect(settled.status).toBe(200)
				expect(settled.body).toMatchObject({ status: "succeeded", session_id: null, ...outcome })
				expect(calls).toBe(4)
			}),
		undefined,
		async () => {
			calls += 1
			return new Response(null, { status: 401 })
		},
	)
})

it(
	"durably waits and returns an explicit workflow result from manual input",
	{ timeout: 20_000 },
	() => {
		const now = Date.parse(NOW)
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const graph = {
						start: "hold",
						nodes: {
							hold: { type: "wait", for: 1, then: { out: "ack" } },
							ack: { type: "end", result: "{{trigger.type}} input {{trigger.body.item}}" },
						},
					} satisfies AutomationGraph
					const preview = yield* call(apiFetch, "POST", "/v1/automations/test", {
						...graph,
						trigger: { body: { item: 7 } },
					})
					expect(preview.body).toMatchObject({
						verdict: "waiting",
						steps: [{ node: "hold", exit: null }],
					})
					for (const [sample, expectedType] of [
						[{ source: "manual" }, "manual"],
						[{ source: "manual", type: "schedule" }, "schedule"],
					] as const) {
						const preview = yield* call(apiFetch, "POST", "/v1/automations/test", {
							start: "ack",
							nodes: { ack: graph.nodes.ack },
							trigger: { ...sample, body: { item: 7 } },
						})
						expect(preview.status).toBe(200)
						expect(preview.body).toMatchObject({
							verdict: "completed",
							result: `${expectedType} input 7`,
						})
					}
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Timer",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Would only open if selected."),
						...graph,
					})
					expect(created.status).toBe(201)
					const path = `/v1/automations/${created.body.id}/run_with_input`
					const key = { "idempotency-key": "timer-input" }
					const input = { input: { item: 7 } }
					const first = yield* call<RunBody>(apiFetch, "POST", path, input, key)
					expect(first.status).toBe(201)
					expect((yield* call<RunBody>(apiFetch, "POST", path, input, key)).body).toEqual(
						first.body,
					)
					const reused = yield* call<ErrorBody>(apiFetch, "POST", path, { input: { item: 8 } }, key)
					expect(reused.status).toBe(409)
					expect(reused.body.error.code).toBe("idempotency_key_reused")
					const pending = yield* call<RunBody>(
						apiFetch,
						"GET",
						`/v1/automation_runs/${first.body.id}`,
					)
					expect(pending.body).toMatchObject({
						status: "waiting",
						wait: {
							node: "hold",
							kind: "delay",
							expires_at: DateTime.formatIso(DateTime.makeUnsafe(now + 1000)),
						},
					})
					expect(
						yield* call(apiFetch, "POST", `/v1/automation_runs/${first.body.id}/approval`, {
							node: "hold",
							resolution: "approved",
						}),
					).toMatchObject({
						status: 409,
						body: { error: { message: expect.stringContaining("and then goes on by itself.") } },
					})
					const activeDelivery = `/v1/automation_runs/${first.body.id}/delivery`
					expect((yield* call(apiFetch, "DELETE", activeDelivery)).status).toBe(409)
					expect((yield* call(apiFetch, "GET", activeDelivery)).body).toMatchObject({
						body: { item: 7 },
					})
					const finish = yield* call<RunBody>(
						apiFetch,
						"GET",
						`/v1/automation_runs/${first.body.id}`,
					).pipe(
						Effect.repeat({
							until: ({ status, body }) =>
								status === 200 &&
								body.status !== "queued" &&
								body.status !== "running" &&
								body.status !== "waiting",
							schedule: Schedule.spaced("100 millis"),
							times: 30,
						}),
					)
					expect(finish.status).toBe(200)
					expect(finish.body).toMatchObject({
						status: "succeeded",
						session_id: null,
						result: "manual input 7",
						steps: [
							{
								node: "hold",
								exit: "out",
								started_at: expect.any(Number),
								finished_at: expect.any(Number),
							},
							{ node: "ack", type: "end" },
						],
					})
					const sessions = yield* call<{ readonly data: ReadonlyArray<unknown> }>(
						apiFetch,
						"GET",
						"/v1/sessions",
					)
					expect(sessions.body.data).toEqual([])
				}),
			() => now,
		)
	},
)

it(
	"records one approval outcome and cancels only the named waiting step",
	{ timeout: 30_000 },
	() =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const graph = {
					start: "review",
					nodes: {
						review: {
							type: "approve",
							message: "Review item {{trigger.body.item}}",
							then: { approved: "accepted", declined: "declined", timed_out: "declined" },
						},
						accepted: { type: "end", result: "accepted" },
						declined: { type: "end", result: "declined" },
					},
				} satisfies AutomationGraph
				const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Approval",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Session."),
					...graph,
				})
				expect(saved.status).toBe(201)
				const automationPath = `/v1/automations/${saved.body.id}`
				const fire = call<RunBody>(apiFetch, "POST", `${automationPath}/run_with_input`, {
					input: { item: "alpha" },
				})
				const queued = yield* fire
				const path = `/v1/automation_runs/${queued.body.id}`
				const pending = yield* call<RunBody>(apiFetch, "GET", path)
				expect(pending.body).toMatchObject({
					status: "waiting",
					wait: { node: "review", kind: "approval", message: "Review item alpha" },
				})
				const history = yield* call(apiFetch, "GET", `${automationPath}/runs?status=waiting`)
				expect(history.body).toMatchObject({ data: [{ id: queued.body.id, status: "waiting" }] })
				const globalHistory = `/v1/automation_runs?automation_id=${saved.body.id}&status=waiting`
				const noErrors = yield* call<{ data: ReadonlyArray<RunBody> }>(
					apiFetch,
					"GET",
					`${globalHistory}&has_error=false`,
				).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("5 millis"),
						times: 100,
						until: (page) => page.status === 200 && page.body.data.length === 1,
					}),
				)
				expect(noErrors.body.data).toMatchObject([
					{ id: queued.body.id, status: "waiting", error: null },
				])
				expect(
					(yield* call(apiFetch, "GET", `${globalHistory}&has_error=true`)).body,
				).toMatchObject({
					data: [],
				})
				const answer = (runPath: string, resolution: string, node = "review") =>
					call(apiFetch, "POST", `${runPath}/approval`, { node, resolution })
				expect(yield* answer(path, "approved", "wrong")).toMatchObject({
					status: 409,
					body: {
						error: { message: expect.stringContaining("for an approval at step review until") },
					},
				})
				const workspace = "/v1/workspaces/ws_default"
				yield* call(apiFetch, "POST", workspace, { admission: { new_work: "paused" } })
				expect(yield* answer(path, "declined")).toMatchObject({
					status: 409,
					body: {
						error: {
							code: "workspace_paused",
							message: expect.stringContaining("Answer again after the workspace resumes"),
						},
					},
				})
				yield* call(apiFetch, "POST", workspace, { admission: { new_work: "allowed" } })
				expect((yield* answer(path, "declined")).status).toBe(200)
				expect(yield* answer(path, "approved")).toMatchObject({
					status: 409,
					body: {
						error: {
							message: expect.stringContaining("The approval at step review was already declined."),
						},
					},
				})
				const decided = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
				expect(decided.body).toMatchObject({
					status: "succeeded",
					result: "declined",
					steps: [{ type: "approve", exit: "declined" }, { node: "declined" }],
				})
				const later = yield* fire
				const laterPath = `/v1/automation_runs/${later.body.id}`
				expect((yield* call<RunBody>(apiFetch, "GET", laterPath)).body.status).toBe("waiting")
				expect((yield* call(apiFetch, "POST", `${laterPath}/cancel?node=review`)).status).toBe(200)
				const cancelled = yield* call<RunBody>(apiFetch, "GET", laterPath)
				expect(cancelled.body).toMatchObject({
					status: "cancelled",
					steps: [{ type: "approve", exit: "cancelled" }],
				})
				expect(yield* answer(laterPath, "approved")).toMatchObject({
					status: 409,
					body: { error: { message: expect.stringContaining("The run was cancelled.") } },
				})
			}),
		),
)

it(
	"runs agent nodes in order and exposes their outputs and workflow links",
	{ timeout: 60_000 },
	() =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const verifier = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
					name: "Verifier",
					model: "gpt-4o-mini",
				})
				const graph = {
					start: "review",
					nodes: {
						review: {
							type: "agent",
							prompt: "Review {{trigger.body.item}}.",
							then: { done: "verify", needs_action: null, error: null },
						},
						verify: {
							type: "agent",
							agent: { type: "agent", id: verifier.body.id, version: 1 },
							custom_tools: "wait",
							prompt: "Verify this result: {{nodes.review.output.text}}",
							then: { done: "finish", needs_action: null, error: null },
						},
						finish: { type: "end", result: "{{nodes.verify.output.text}}" },
					},
				} satisfies AutomationGraph
				const preview = yield* call(apiFetch, "POST", "/v1/automations/test", {
					...graph,
					trigger: { body: { item: "invoice" } },
				})
				expect(preview.body).toMatchObject({ verdict: "agent", text: "Review invoice." })
				const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					...graph,
					name: "Two-agent workflow",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Unused default prompt."),
				})
				expect(saved.status).toBe(201)
				for (const id of [agentId, verifier.body.id]) {
					const agent = yield* call(apiFetch, "POST", `/v1/agents/${id}`, {
						version: 1,
						system: "This is the newer configuration.",
					})
					expect(agent.status).toBe(200)
					expect(agent.body).toMatchObject({ version: 2 })
				}
				const queued = yield* call<RunBody>(
					apiFetch,
					"POST",
					`/v1/automations/${saved.body.id}/run_with_input`,
					{
						input: { item: "invoice" },
					},
				)
				expect(queued.status).toBe(201)
				const runPath = `/v1/automation_runs/${queued.body.id}`
				const complete = yield* readSettledRun(call<RunBody>(apiFetch, "GET", runPath))
				const first = `sess_${queued.body.automation_id}_${queued.body.run}_review`
				const second = `sess_${queued.body.automation_id}_${queued.body.run}_verify`
				expect(complete.status).toBe(200)
				expect(complete.body).toMatchObject({
					status: "succeeded",
					result: "Done: Verify this result: Done: Review invoice.",
					steps: [
						{
							node: "review",
							exit: "done",
							session_id: first,
							agent: { id: agentId, version: 1 },
						},
						{
							node: "verify",
							exit: "done",
							session_id: second,
							agent: { id: verifier.body.id, version: 1 },
						},
						{ node: "finish", type: "end" },
					],
				})
				const list = yield* call<{ readonly data: ReadonlyArray<RunBody> }>(
					apiFetch,
					"GET",
					`/v1/automations/${saved.body.id}/runs`,
				)
				expect(list.body.data[0]?.steps).toEqual(complete.body.steps)
				const firstSession = yield* call(apiFetch, "GET", `/v1/sessions/${first}`)
				expect(firstSession.body).toMatchObject({ agent: { id: agentId, version: 1 } })
				const session = yield* call(apiFetch, "GET", `/v1/sessions/${second}`)
				expect(session.body).toMatchObject({
					agent: { id: verifier.body.id, version: 1 },
					automation_run: {
						run_id: queued.body.id,
						automation_id: saved.body.id,
						node: "verify",
					},
				})
			}),
		),
)

it("routes only the completion of a Session still owned by the workflow", { timeout: 20_000 }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Owned workflow Session",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Complete the workflow request."),
				start: "review",
				nodes: {
					review: {
						type: "agent",
						then: { done: "approval", needs_action: null, error: null },
					},
					approval: {
						type: "approve",
						message: "Keep the original reply?",
						then: { approved: "finish", declined: null, timed_out: null },
					},
					finish: { type: "end", result: "{{nodes.review.output.text}}" },
				},
			})
			expect(created.status).toBe(201)
			const accepted = yield* call<RunBody>(
				apiFetch,
				"POST",
				`/v1/automations/${created.body.id}/run`,
			)
			expect(accepted.status).toBe(201)
			const path = `/v1/automation_runs/${accepted.body.id}`
			const original = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
			expect(original.body).toMatchObject({
				status: "waiting",
				wait: { node: "approval" },
			})
			const finishedSession = original.body.steps?.find(
				(step) => step.node === "review",
			)?.session_id
			if (finishedSession === undefined) {
				throw new Error("The approval did not retain its completed Agent Session.")
			}
			const sessionPath = `/v1/sessions/${finishedSession}`
			expect(
				(yield* call(apiFetch, "POST", `${sessionPath}/events`, {
					events: message("This is a new request for the Session."),
				})).status,
			).toBe(200)
			yield* waitForSession(
				apiFetch,
				finishedSession,
				(state) => state.turn === 2 && state.status === "idle",
			)
			expect((yield* call<RunBody>(apiFetch, "GET", path)).body).toEqual(original.body)
			const approved = yield* call(apiFetch, "POST", `${path}/approval`, {
				node: "approval",
				resolution: "approved",
			})
			expect(approved.status).toBe(200)
			const finished = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
			expect(finished.body).toMatchObject({
				status: "succeeded",
				result: "Done: Complete the workflow request.",
			})
		}),
	),
)

it(
	"previews HTTP requests without dispatching and uses their bounded response in a live workflow",
	{ timeout: 20_000 },
	() => {
		const requested: Array<string> = []
		const network: typeof fetch = async (input, init) => {
			const request = new Request(input, init)
			expect(request.redirect).toBe("manual")
			expect(request.headers.get("x-order")).toBe("A-42")
			requested.push(request.url)
			if (request.url.endsWith("/declared")) {
				return new Response("large response", { headers: { "Content-Length": "4096" } })
			}
			if (request.url.endsWith("/streamed")) {
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							const chunk = new TextEncoder().encode("é".repeat(700))
							controller.enqueue(chunk)
							controller.enqueue(chunk)
							controller.close()
						},
					}),
				)
			}
			return Response.json({ state: "reviewed" })
		}
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const graph = {
						start: "request",
						nodes: {
							request: {
								type: "http",
								method: "GET",
								url: "{{trigger.body.url}}",
								headers: { "x-order": "{{trigger.body.reference}}" },
								then: { out: "done", error: "refused" },
							},
							done: { type: "end", result: "Result: {{nodes.request.output.body.state}}" },
							refused: { type: "end", result: "Destination refused" },
						},
					} satisfies AutomationGraph
					const url = "https://example.com/public"
					const preview = yield* call(apiFetch, "POST", "/v1/automations/test", {
						...graph,
						trigger: { body: { url } },
					})
					expect(preview.body).toMatchObject({
						verdict: "waiting",
						steps: [{ type: "http", exit: null }],
					})
					const previewStep = (workflow: AutomationGraph, body: Schema.JsonObject, item?: number) =>
						call(apiFetch, "POST", "/v1/automations/test", {
							...workflow,
							trigger: { body },
							step: { node: "request", ...(item === undefined ? {} : { item }) },
						})
					const selected = yield* previewStep(graph, {
						url: "https://EXAMPLE.COM/public",
						reference: "private-header-value",
					})
					expect(selected.body).toMatchObject({
						verdict: "waiting",
						http_request: { method: "GET", url, header_names: ["x-order"], body: null },
					})
					expect(JSON.stringify(selected.body)).not.toContain("private-header-value")
					const nonHttps = "http://example.com/public"
					const malformed = "line one\nline two"
					const headerPreview = yield* previewStep(graph, { url, reference: malformed })
					expect(headerPreview.body).toMatchObject({
						verdict: "failed",
						error: { type: "http_headers_refused" },
						steps: [{ node: "request", type: "http", exit: "error" }],
					})
					expect(JSON.stringify(headerPreview.body)).not.toContain("line one")
					expect((yield* previewStep(graph, { url: nonHttps })).body).toMatchObject({
						verdict: "failed",
						error: { type: "http_url_refused" },
						steps: [{ node: "request", type: "http", exit: "error" }],
					})
					const { then, ...request } = graph.nodes.request
					const iteration = {
						...graph,
						nodes: {
							...graph.nodes,
							request: {
								type: "each",
								items: "{{trigger.body.items}}",
								do: {
									...request,
									method: "POST",
									url: "{{trigger.item.url}}",
									body: "{{trigger.item.order}}",
									headers: { "x-order": "{{trigger.item.reference}}" },
								},
								then,
							},
						},
					} satisfies AutomationGraph
					expect(
						(yield* previewStep(iteration, { items: [{ url }, { url: nonHttps }] })).body,
					).toMatchObject({
						verdict: "failed",
						error: {
							type: "http_url_refused",
							message: "Item 2: Use a public HTTPS URL without embedded credentials.",
						},
						steps: [{ node: "request", type: "each", exit: "error" }],
					})
					expect(
						(yield* previewStep(iteration, {
							items: [
								{ url, reference: "A-42" },
								{ url, reference: malformed },
							],
						})).body,
					).toMatchObject({
						verdict: "failed",
						error: {
							type: "http_headers_refused",
							message: "Item 2: A rendered request header is invalid.",
						},
					})
					const batch = {
						items: [
							{ url, order: { id: 1 } },
							{ url: url + "/second", order: { id: 2 }, reference: "private-item-header" },
						],
					}
					expect((yield* previewStep(iteration, batch)).body).toMatchObject({
						verdict: "waiting",
						http_request: { url, body: '{"id":1}', item: { number: 1, count: 2 } },
					})
					const second = yield* previewStep(iteration, batch, 2)
					expect(second.body).toMatchObject({
						verdict: "waiting",
						http_request: {
							method: "POST",
							url: url + "/second",
							body: '{"id":2}',
							header_names: ["x-order"],
							item: { number: 2, count: 2 },
						},
					})
					expect(JSON.stringify(second.body)).not.toContain("private-item-header")
					expect((yield* previewStep(iteration, batch, 3)).body).toMatchObject({
						verdict: "failed",
						error: { type: "workflow_preview_item_unavailable" },
					})
					expect((yield* previewStep(graph, { url }, 1)).status).toBe(400)
					expect((yield* previewStep(iteration, { items: [] }, 1)).body).toMatchObject({
						verdict: "failed",
						error: { type: "workflow_preview_item_unavailable" },
					})
					expect(
						(yield* previewStep(iteration, { items: [{ url }, { url: nonHttps }] }, 1)).body,
					).toMatchObject({
						verdict: "failed",
						error: { type: "http_url_refused" },
					})
					const posting = {
						...graph,
						nodes: {
							...graph.nodes,
							request: {
								...graph.nodes.request,
								method: "POST",
								body: "{{trigger.body.chunk}}{{trigger.body.chunk}}",
							},
						},
					} satisfies AutomationGraph
					expect(
						(yield* previewStep(posting, { url, chunk: "x".repeat(33_000) })).body,
					).toMatchObject({ verdict: "failed", error: { type: "http_input_too_large" } })
					expect(requested).toEqual([])
					const automation = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "External check",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Review this."),
						...graph,
					})
					expect(automation.status).toBe(201)
					const trigger = (url: string, reference = "A-42") =>
						call<RunBody>(
							apiFetch,
							"POST",
							`/v1/automations/${automation.body.id}/run_with_input`,
							{ input: { url, reference } },
						)
					const first = yield* trigger(url)
					const complete = yield* call<RunBody>(
						apiFetch,
						"GET",
						`/v1/automation_runs/${first.body.id}`,
					)
					expect(complete.body).toMatchObject({
						status: "succeeded",
						result: "Result: reviewed",
						steps: [
							{ exit: "out", output: { status: 200, body: { state: "reviewed" } } },
							{ node: "done" },
						],
					})
					const invalid = yield* trigger("https://127.0.0.1/admin")
					const refusal = yield* call<RunBody>(
						apiFetch,
						"GET",
						`/v1/automation_runs/${invalid.body.id}`,
					)
					expect(refusal.body).toMatchObject({
						status: "succeeded",
						result: "Destination refused",
						steps: [{ exit: "error", error: { type: "http_url_refused" } }, { node: "refused" }],
					})
					const invalidHeader = yield* trigger(url, malformed)
					const refusedHeader = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${invalidHeader.body.id}`),
					)
					expect(refusedHeader.body).toMatchObject({
						status: "succeeded",
						result: "Destination refused",
						steps: [
							{ exit: "error", error: { type: "http_headers_refused" } },
							{ node: "refused" },
						],
					})
					expect(JSON.stringify(refusedHeader.body)).not.toContain("line one")
					const oversized = ["https://example.com/declared", "https://example.com/streamed"]
					for (const target of oversized) {
						const queued = yield* trigger(target)
						const run = yield* readSettledRun(
							call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`),
						)
						expect(run.body).toMatchObject({
							status: "succeeded",
							result: "Destination refused",
							steps: [
								{ exit: "error", error: { type: "http_result_too_large" } },
								{ node: "refused" },
							],
						})
						expect(run.body.steps?.[0]).not.toHaveProperty("output")
					}
					expect(requested).toEqual([url, ...oversized])
				}),
			undefined,
			undefined,
			network,
		)
	},
)

it(
	"runs a bounded group of HTTP actions and returns results in input order",
	{ timeout: 60_000 },
	() => {
		let active = 0
		let peak = 0
		const finished: Array<string> = []
		const firstStarted = Promise.withResolvers<void>()
		const secondFinished = Promise.withResolvers<void>()
		const network: typeof fetch = async (input) => {
			const [, index, name] = new URL(String(input)).pathname.split("/")
			active += 1
			peak = Math.max(peak, active)
			if (index === "0") {
				firstStarted.resolve()
				await secondFinished.promise
			} else if (index === "1") {
				await firstStarted.promise
			}
			finished.push(index ?? "missing")
			active -= 1
			if (index === "1") {
				secondFinished.resolve()
			}
			return Response.json({ name })
		}
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const graph = {
						start: "collect",
						nodes: {
							collect: {
								type: "each",
								items: "{{trigger.body.items}}",
								max_items: 3,
								concurrency: 2,
								do: {
									type: "http",
									method: "GET",
									url: "https://example.com/{{trigger.index}}/{{trigger.item.name}}",
								},
								then: { out: "complete", error: "invalid" },
							},
							complete: {
								type: "end",
								result:
									"{{nodes.collect.output.0.body.name}}, {{nodes.collect.output.1.body.name}}, {{nodes.collect.output.2.body.name}}",
							},
							invalid: { type: "end", result: "Invalid items" },
						},
					} satisfies AutomationGraph
					const items = [{ name: "first" }, { name: "second" }, { name: "third" }]
					const unsupportedGuard = yield* call(apiFetch, "POST", "/v1/automations/test", {
						...graph,
						nodes: {
							...graph.nodes,
							collect: {
								...graph.nodes.collect,
								do: { ...graph.nodes.collect.do, guard: { ask: "Should this request run?" } },
							},
						},
						trigger: { body: { items } },
					})
					expect(unsupportedGuard.status).toBe(400)
					const preview = yield* call(apiFetch, "POST", "/v1/automations/test", {
						...graph,
						trigger: { body: { items } },
					})
					expect(preview.body).toMatchObject({
						verdict: "waiting",
						steps: [{ node: "collect", type: "each", exit: null }],
					})
					expect(finished).toEqual([])
					const automation = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...graph,
						name: "Collection workflow",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Collect the results."),
					})
					expect(automation.status).toBe(201)
					const start = (value: ReadonlyArray<unknown>) =>
						call<RunBody>(
							apiFetch,
							"POST",
							`/v1/automations/${automation.body.id}/run_with_input`,
							{ input: { items: value } },
						)
					const result = (id: string) => call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${id}`)
					const overflow = yield* start([...items, { name: "fourth" }])
					expect((yield* result(overflow.body.id)).body).toMatchObject({
						status: "succeeded",
						result: "Invalid items",
						steps: [
							{ exit: "error", error: { type: "workflow_each_items_invalid" } },
							{ node: "invalid" },
						],
					})
					expect(finished).toEqual([])
					const queued = yield* start(items)
					const complete = yield* result(queued.body.id)
					expect(complete.body).toMatchObject({
						status: "succeeded",
						result: "first, second, third",
					})
					expect([...finished].sort()).toEqual(["0", "1", "2"])
					expect(finished.indexOf("1")).toBeLessThan(finished.indexOf("0"))
					expect(peak).toBe(2)
				}),
			undefined,
			undefined,
			network,
		)
	},
)

it("reads out-of-order run results", { timeout: 60_000, tags: ["acceptance"] }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const graph = {
				start: "check",
				nodes: {
					check: {
						type: "if",
						cases: [
							{
								when: { all: [{ value: "{{trigger.body.review}}", op: "equals", to: true }] },
								then: "review",
							},
						],
						else: "finish",
					},
					review: {
						type: "approve",
						message: "Approve the original request",
						then: { approved: "finish", declined: null, timed_out: null },
					},
					finish: { type: "end", result: "{{trigger.body.name}}" },
				},
			} satisfies AutomationGraph
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				...graph,
				name: "Separate run outcomes",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Review the request."),
			})
			expect(saved.status).toBe(201)
			const automation = `/v1/automations/${saved.body.id}`
			const start = (name: string, review: boolean) =>
				call<RunBody>(apiFetch, "POST", `${automation}/run_with_input`, {
					input: { name, review },
				})
			const get = (id: string) => call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${id}`)
			const first = yield* start("first", true)
			expect((yield* get(first.body.id)).body).toMatchObject({
				status: "waiting",
				wait: { node: "review" },
			})
			const second = yield* start("second", false)
			const history = yield* call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
				apiFetch,
				"GET",
				`${automation}/runs?order=desc&limit=1`,
			).pipe(
				Effect.repeat({
					schedule: Schedule.spaced("10 millis"),
					times: 100,
					until: ({ body }) => body.data?.[0]?.status === "succeeded",
				}),
			)
			expect(history.status).toBe(200)
			expect(history.body).toMatchObject({
				data: [{ id: second.body.id, run: 2, status: "succeeded", result: "second" }],
				next_page: "2",
			})
			const waiting = yield* call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
				apiFetch,
				"GET",
				`${automation}/runs?order=desc&page=2`,
			)
			expect(waiting.body).toMatchObject({
				data: [{ run: 1, status: "waiting" }],
				next_page: null,
			})
			const settled = yield* get(second.body.id)
			expect(settled.status).toBe(200)
			expect(settled.body).toEqual(history.body.data[0])
			expect(yield* call<RunBody>(apiFetch, "GET", `${automation}/runs/2`)).toEqual(settled)
			const resolved = yield* call(
				apiFetch,
				"POST",
				`/v1/automation_runs/${first.body.id}/approval`,
				{ node: "review", resolution: "approved" },
			)
			expect(resolved.status).toBe(200)
			expect((yield* readSettledRun(get(first.body.id))).body).toMatchObject({
				status: "succeeded",
				result: "first",
				run: 1,
			})
			const numbered = yield* call<RunBody>(apiFetch, "GET", `${automation}/runs/2`)
			expect(numbered.body).toMatchObject({ status: "succeeded", result: "second", run: 2 })
			const all = yield* call<{ data: ReadonlyArray<RunBody> }>(
				apiFetch,
				"GET",
				`${automation}/runs?status=succeeded`,
			)
			expect(all.body.data.map(({ run }) => run)).toEqual([2, 1])
		}),
	),
)

it(
	"passes typed input to a child, waits for its result, and stops a cycle",
	{ timeout: 60_000 },
	() => {
		const exercise = (apiFetch: ApiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const create = (name: string, graph: AutomationGraph) =>
					call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...graph,
						name,
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Process the request."),
					})
				const child = yield* create("Child approval", {
					start: "approve",
					nodes: {
						approve: {
							type: "approve",
							message: "Approve child input",
							then: { approved: "finish", declined: null, timed_out: null },
						},
						finish: { type: "end", result: "Received {{trigger.body.value}}" },
					},
				})
				expect(child.status).toBe(201)
				const graph = (target: string) =>
					({
						start: "child",
						nodes: {
							child: {
								type: "run",
								automation_id: AutomationId.make(target),
								input: { value: "{{trigger.body.value}}" },
								then: { out: "done", error: "refused" },
							},
							done: { type: "end", result: "Child result: {{nodes.child.output.result}}" },
							refused: { type: "end", result: "Child refused" },
						},
					}) satisfies AutomationGraph
				const parent = yield* create("Parent workflow", graph(child.body.id))
				expect(parent.status).toBe(201)
				const preview = yield* call(apiFetch, "POST", "/v1/automations/test", {
					...graph(child.body.id),
					trigger: { body: { value: 42 } },
				})
				expect(preview.body).toMatchObject({
					verdict: "waiting",
					steps: [{ type: "run", exit: null }],
				})
				const childPath = `/v1/automations/${child.body.id}/runs/1`
				expect((yield* call(apiFetch, "GET", childPath)).status).toBe(404)
				const parentPath = `/v1/automations/${parent.body.id}`
				const start = call<RunBody>(apiFetch, "POST", `${parentPath}/run_with_input`, {
					input: { value: 42 },
				})
				const parentRun = yield* start
				const pending = yield* call<RunBody>(apiFetch, "GET", childPath).pipe(
					Effect.repeat({
						while: (response) => response.status !== 200 || response.body.status !== "waiting",
						schedule: Schedule.spaced("50 millis"),
						times: 20,
					}),
				)
				expect(pending.body).toMatchObject({ status: "waiting", parent_run_id: parentRun.body.id })
				const captured = yield* call(
					apiFetch,
					"GET",
					`/v1/automation_runs/${pending.body.id}/delivery`,
				)
				expect(captured.body).toMatchObject({ body: { value: 42 } })
				const sibling = yield* call<RunBody>(
					apiFetch,
					"POST",
					`/v1/automations/${child.body.id}/run`,
				)
				expect(sibling.status).toBe(201)
				const siblingApproved = yield* call(
					apiFetch,
					"POST",
					`/v1/automation_runs/${sibling.body.id}/approval`,
					{ node: "approve", resolution: "approved" },
				)
				expect(siblingApproved.status).toBe(200)
				const awaitingChild = yield* call<RunBody>(
					apiFetch,
					"GET",
					`/v1/automation_runs/${parentRun.body.id}`,
				)
				expect({
					status: awaitingChild.body.status,
					result: awaitingChild.body.result,
				}).toEqual({ status: "running", result: undefined })
				const resolved = yield* call(
					apiFetch,
					"POST",
					`/v1/automation_runs/${pending.body.id}/approval`,
					{ node: "approve", resolution: "approved" },
				)
				expect(resolved.status).toBe(200)
				const finished = yield* readSettledRun(
					call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${parentRun.body.id}`),
				)
				expect(finished.body).toMatchObject({
					status: "succeeded",
					result: "Child result: Received 42",
					steps: [
						{
							type: "run",
							exit: "out",
							child_run_id: pending.body.id,
							output: { run_id: pending.body.id, status: "succeeded" },
						},
						{ type: "end" },
					],
				})
				const updated = yield* call(apiFetch, "POST", parentPath, graph(parent.body.id))
				expect(updated.status).toBe(200)
				const loop = yield* start
				const refused = yield* readSettledRun(
					call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${loop.body.id}`),
				)
				expect(refused.body).toMatchObject({
					result: "Child refused",
					steps: [
						{ exit: "error", error: { type: "workflow_child_cycle_or_depth" } },
						{ type: "end" },
					],
				})
				expect((yield* call(apiFetch, "GET", `${parentPath}/runs/3`)).status).toBe(404)
			})
		return run(exercise)
	},
)

it("retries an unavailable platform origin without starting a new chain", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const session = yield* call<{ id: string }>(apiFetch, "POST", "/v1/sessions", {
				agent: agentId,
				environment_id: environmentId,
			})
			const sid = session.body.id
			const create = Effect.fnUntraced(function* (name: string) {
				const automation = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name,
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Observe."),
					platform_triggers: [
						"session.status_idled",
						"automation_run.succeeded",
						"file.created",
						"artifact.created",
					].map((event) => ({ event })),
					start: "finish",
					nodes: { finish: { type: "end", result: "{{trigger.body.automation_id}}" } },
				})
				expect(automation.status).toBe(201)
				return automation.body.id
			})
			const a = yield* create("Ancestor")
			const b = yield* create("Producer")
			const c = yield* create("Independent")
			const workspaceId = DEFAULT_WORKSPACE_ID
			const sessions = yield* SessionClient
			const clients = yield* AutomationClient
			let unavailable = "session"
			const runId = "arun_origin"
			const context = JSON.stringify({ automation_run: { automation_id: b, run_id: runId } })
			let triggerJson = JSON.stringify({
				run: 1,
				trigger_type: "platform",
				platform_origin: { depth: 2, ancestors: [a] },
			})
			const executor = yield* makeAutomationRunExecutor.pipe(
				Effect.provideService(SessionClient, {
					forSession: (id) => {
						const stub = sessions.forSession(id)
						if (id !== sid) {
							return stub
						}
						return {
							...stub,
							getSnapshot: () =>
								unavailable === "session"
									? Effect.die(new Error("offline"))
									: stub.getSnapshot().pipe(
											Effect.map(
												(snapshot) =>
													snapshot && {
														...snapshot,
														details: { ...snapshot.details, system_context_json: context },
													},
											),
										),
						}
					},
				}),
				Effect.provideService(AutomationClient, {
					...clients,
					forRun: (id) => {
						const stub = clients.forRun(id)
						if (id !== runId) {
							return stub
						}
						return {
							...stub,
							getRun: () =>
								unavailable === "run"
									? Effect.die(new Error("offline"))
									: Effect.succeed({
											runId,
											automationId: b,
											tenantId: workspaceId,
											status: "completed" as const,
											triggerJson,
											graphJson: "",
											outputsJson: "",
											error: null,
											strikeTimestamps: [],
											createdAt: 1,
											updatedAt: 1,
											finishedAt: 1,
										}),
						}
					},
				}),
			)
			const event = {
				workspaceId,
				eventId: "origin",
				eventType: "session.status_idled",
				resourceType: "session",
				resourceId: sid,
				occurredAt: Date.parse(NOW),
			}
			const page = {
				event,
				attempt: "same",
				after: "",
				first: [a, b, c].map((id) => ({ id, epoch: null })),
			}
			const counts = () =>
				Effect.forEach([a, b, c], (id) =>
					clients
						.forAutomation(id)
						.getDetails()
						.pipe(Effect.map((d) => d.runs_count)),
				)
			const failed = yield* Effect.exit(executor.dispatchPlatformPage(page))
			expect(yield* counts()).toEqual([0, 0, 0])
			expect(Exit.isFailure(failed)).toBe(true)
			for (const id of [a, b, c]) {
				expect(
					yield* clients
						.forAutomation(id)
						.getPollingCursor("$internal:platform_event:session.status_idled:delivery:origin"),
				).toBeNull()
			}
			unavailable = "run"
			expect(Exit.isFailure(yield* Effect.exit(executor.dispatchPlatformPage(page)))).toBe(true)
			expect(yield* counts()).toEqual([0, 0, 0])
			unavailable = ""
			yield* executor.dispatchPlatformPage(page)
			yield* executor.dispatchPlatformPage(page)
			expect(yield* counts()).toEqual([0, 0, 1])
			const result = yield* readSettledRun(
				call<RunBody>(apiFetch, "GET", `/v1/automations/${c}/runs/1`),
			)
			expect(result.body).toMatchObject({ status: "succeeded", result: b })
			const fromRun = {
				...event,
				eventId: "direct",
				eventType: "automation_run.succeeded",
				resourceType: "automation_run",
				resourceId: runId,
				automationId: b,
			}
			const fromFile = {
				...event,
				eventId: "file",
				eventType: "file.created",
				resourceType: "file",
				resourceId: "file_1",
				originSessionId: sid,
			}
			const fromArtifact = {
				...fromFile,
				eventId: "artifact",
				eventType: "artifact.created",
				resourceType: "artifact",
				resourceId: "art_1",
			}
			const durable = { event: fromRun, attempt: "later", after: b, retry: c }
			const graph = Layer.mergeAll(
				Layer.effect(PlatformDriver, PlatformDriver),
				Layer.succeed(AutomationRunExecutor, executor),
				Layer.mock(McpEventRunner, {}),
			)
			const { sql, close } = makeTestDoSql()
			try {
				makeAutomationStore(sql)
				const reopen = () => makeAlarmJobs(sql, { setAlarm: () => {} })
				const alarms = reopen()
				yield* Effect.promise(() =>
					alarms.schedule({
						jobId: "platform:later:retry:" + c,
						kind: "platform",
						policy: "retry",
						payload: durable,
						dueAt: 1,
					}),
				)
				const deliver = Effect.gen(function* () {
					const driver = yield* PlatformDriver
					const runtime = yield* Effect.context<never>()
					return (now: number) =>
						Effect.promise(() =>
							reopen().runDue(now, {
								platform: async (job) => {
									const saved = Schema.decodeSync(Schema.fromJsonString(PlatformPage))(
										job.payloadJson,
									)
									expect(saved).toEqual(durable)
									await Effect.runPromiseWith(runtime)(driver(saved))
								},
							}),
						)
				})
				yield* Effect.gen(function* () {
					const fire = yield* deliver
					unavailable = "run"
					expect(yield* fire(1)).toMatchObject({ retried: 1 })
					expect(yield* counts()).toEqual([0, 0, 1])
					unavailable = ""
					expect(yield* fire(5001)).toMatchObject({ succeeded: 1 })
					expect(reopen().list()).toEqual([])
				}).pipe(Effect.provide(withRuntimeDrivers(graph, automationDrivers)))
				yield* executor.dispatchPlatformPage(durable)
				expect(yield* counts()).toEqual([0, 0, 2])
			} finally {
				close()
			}

			const valid = triggerJson
			for (const raw of [
				"",
				"invalid",
				JSON.stringify({ run: 1, trigger_type: "platform" }),
				JSON.stringify({
					run: 1,
					trigger_type: "platform",
					platform_origin: { depth: 3, ancestors: [a] },
				}),
			]) {
				triggerJson = raw
				yield* executor.dispatchPlatformPage({ ...page, event: fromArtifact })
			}
			yield* executor.dispatchPlatformPage({
				...page,
				event: { ...fromFile, originSessionId: "missing" },
			})
			expect(yield* counts()).toEqual([0, 0, 2])
			triggerJson = valid
			yield* executor.dispatchPlatformPage({ ...page, event: fromArtifact })
			expect(yield* counts()).toEqual([0, 0, 3])
			yield* Effect.gen(function* () {
				unavailable = "session"
				yield* executor.dispatchPlatformEvent(fromFile)
				unavailable = ""
				yield* TestClock.adjust("4999 millis")
				expect(yield* counts()).toEqual([0, 0, 3])
				yield* TestClock.adjust("1 millis")
				expect(yield* counts()).toEqual([0, 0, 4])
			}).pipe(Effect.provide(TestClock.layer()))
		}),
	))

it("starts one run when the same Session lifecycle delivery is replayed", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const session = yield* call<{ id: string }>(apiFetch, "POST", "/v1/sessions", {
				agent: agentId,
				environment_id: environmentId,
			})
			const automation = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Observe an idle Session",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Observe."),
				platform_triggers: [{ event: "session.status_idled" }],
				start: "finish",
				nodes: { finish: { type: "end", result: "{{trigger.body.resource.id}}" } },
			})
			expect(automation.status).toBe(201)
			const executor = yield* AutomationRunExecutor
			const graph = Layer.mergeAll(
				Layer.effect(SessionPlatformEvents, SessionPlatformEvents),
				Layer.succeed(AutomationRunExecutor, executor),
				Layer.mock(McpEventRunner, {}),
			)
			const event = {
				workspace_id: DEFAULT_WORKSPACE_ID,
				event_type: "session.status_idled",
				event_id: "evt_replay_1",
				resource_type: "session",
				resource_id: session.body.id,
				occurred_at: yield* Clock.currentTimeMillis,
			} as const
			const replay = Effect.gen(function* () {
				const dispatch = yield* SessionPlatformEvents
				yield* dispatch(event)
			}).pipe(Effect.provide(withRuntimeDrivers(graph, automationDrivers)))
			yield* replay
			yield* replay
			const path = `/v1/automations/${automation.body.id}/runs`
			const first = yield* readSettledRun(call<RunBody>(apiFetch, "GET", `${path}/1`))
			expect(first.body).toMatchObject({ status: "succeeded", result: event.resource_id })
			expect((yield* call(apiFetch, "GET", `${path}/2`)).status).toBe(404)
		}),
	))

it("stores platform trigger config and runs platform deliveries with typed metadata", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const platform_triggers = [
				{ event: "memory_store.created", dedupe: "{{trigger.body.resource.type}}" },
				{ event: "automation_run.succeeded" },
			]
			const automation = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Observe a new memory store",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Observe."),
				platform_triggers,
				start: "finish",
				nodes: {
					finish: { type: "end", result: "{{trigger.body.type}} {{trigger.body.resource.id}}" },
				},
			})
			expect(automation.status).toBe(201)
			expect(automation.body).toMatchObject({ platform_triggers })
			const executor = yield* AutomationRunExecutor
			const started = yield* executor.startRun({
				automation_id: AutomationId.make(automation.body.id),
				workspace_id: DEFAULT_WORKSPACE_ID,
				trigger_type: "platform",
				delivery: {
					source: "platform",
					event: "memory_store.created",
					body: JSON.stringify({
						type: "memory_store.created",
						resource: { type: "memory_store", id: "mem_fixture_1" },
					}),
				},
			})
			expect(started.status).toBe("started")
			const path = `/v1/automations/${automation.body.id}`
			const fired = yield* readSettledRun(call<RunBody>(apiFetch, "GET", `${path}/runs/1`))
			expect(fired.body).toMatchObject({
				status: "succeeded",
				trigger: { type: "platform" },
				result: "memory_store.created mem_fixture_1",
			})
			expect(
				(yield* call(apiFetch, "GET", `/v1/automation_runs/${fired.body.id}/delivery`)).body,
			).toMatchObject({
				source: "platform",
				event: "memory_store.created",
				body: { resource: { type: "memory_store", id: "mem_fixture_1" } },
			})
			expect((yield* call(apiFetch, "POST", path, { platform_triggers: [] })).status).toBe(200)
			expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ run_count: 1 })
		}),
	))

it.each(["agent", "batch"])(
	"refuses a version the Agent of a workflow's %s step does not have",
	(type) =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const graph = (version: number) => ({
					start: "work",
					nodes: {
						work: {
							type,
							...(type === "batch" ? { items: "[1,2]" } : {}),
							prompt: "Handle the item",
							agent: { type: "agent", id: agentId, version },
							environment_id: environmentId,
							then:
								type === "batch"
									? { out: null, error: null }
									: { done: null, needs_action: null, error: null },
						},
					},
				})
				const save = (path: string, body: unknown) =>
					call<ErrorBody & { readonly id: string }>(apiFetch, "POST", path, body)
				const refused = yield* save("/v1/automations", { name: "Pinned", ...graph(2) })
				expect([refused.status, refused.body.error]).toMatchObject([
					404,
					{ message: `${type === "batch" ? "work: " : ""}Agent ${agentId} has no version 2.` },
				])
				const created = yield* save("/v1/automations", { name: "Pinned", ...graph(1) })
				expect(created.status).toBe(201)
				const updated = yield* save(`/v1/automations/${created.body.id}`, graph(2))
				expect([updated.status, updated.body.error]).toEqual([404, refused.body.error])
			}),
		),
)

it("renames, pauses and archives an automation stored with a batch step's version its Agent does not have", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const nodes = {
				work: {
					type: "batch",
					items: "[1,2]",
					prompt: "Handle the item",
					agent: { type: "agent", id: agentId, version: 1 },
					environment_id: environmentId,
					then: { out: null, error: null },
				},
			}
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Older",
				start: "work",
				nodes,
			})
			expect(created.status).toBe(201)
			// An earlier release saved the step without asking whether the Agent has the version.
			const stored = (yield* AutomationClient).forAutomation(created.body.id)
			const config = yield* stored.getConfig()
			if (config === null) {
				throw new Error("The automation has no configuration.")
			}
			yield* stored.upsertConfig({
				...config,
				graphJson: config.graphJson.replace('"version":1', '"version":7'),
			})

			const path = `/v1/automations/${created.body.id}`
			const renamed = yield* call<AutomationBody>(apiFetch, "POST", path, { name: "Newer" })
			expect([renamed.status, renamed.body.name]).toEqual([200, "Newer"])
			expect(renamed.body).toMatchObject({ nodes: { work: { agent: { version: 7 } } } })
			const schedule = { type: "cron", expression: "0 9 * * *", timezone: "UTC" }
			expect((yield* call(apiFetch, "POST", path, { schedule })).status).toBe(200)
			for (const action of ["pause", "unpause", "archive"]) {
				expect([action, (yield* call(apiFetch, "POST", `${path}/${action}`)).status]).toEqual([
					action,
					200,
				])
			}
		}),
	))

it("reads and renames an automation stored with a branch named by its full ref", () => {
	const repository = (name: string) => ({
		type: "github_repository",
		url: "https://github.com/acme/api",
		checkout: { type: "branch", name },
	})
	const byRef = (text: string) => text.replaceAll('"name":"main"', '"name":"refs/heads/main"')
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Older",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Go"),
					resources: [repository("main")],
					start: "work",
					nodes: { work: { type: "agent", resources: [repository("main")] } },
				})
				expect(created.status).toBe(201)

				const path = `/v1/automations/${created.body.id}`
				const kept = {
					resources: [repository("refs/heads/main")],
					nodes: { work: { resources: [repository("refs/heads/main")] } },
				}
				expect((yield* call(apiFetch, "GET", path)).body).toMatchObject(kept)
				expect((yield* call(apiFetch, "GET", "/v1/automations")).body).toMatchObject({
					data: [{ id: created.body.id }],
				})
				const renamed = yield* call<AutomationBody>(apiFetch, "POST", path, { name: "Newer" })
				expect([renamed.status, renamed.body.name]).toEqual([200, "Newer"])
				expect(renamed.body).toMatchObject(kept)
			}),
		undefined,
		undefined,
		undefined,
		undefined,
		{
			// An earlier release saved the full ref.
			wrapAutomationClient: (client) => ({
				...client,
				forAutomation: (id) => {
					const automation = client.forAutomation(id)
					return {
						...automation,
						create: (input) =>
							automation.create({
								...input,
								definition: {
									...input.definition,
									graph_json: byRef(input.definition.graph_json),
									session_inputs_json: byRef(input.definition.session_inputs_json),
								},
							}),
					}
				},
			}),
		},
	)
})

it("refuses to archive or delete an agent or environment only a batch step names, until the automation is archived", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const defaults = yield* prerequisites(apiFetch)
			const step = yield* prerequisites(apiFetch)
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Batch overrides",
				agent: defaults.agentId,
				environment_id: defaults.environmentId,
				start: "each_item",
				nodes: {
					each_item: {
						type: "batch",
						items: "[1,2]",
						prompt: "Handle the item",
						agent: { type: "agent", id: step.agentId, version: 1 },
						environment_id: step.environmentId,
						then: { out: null, error: null },
					},
				},
			})
			expect(created.status).toBe(201)
			const agent = `/v1/agents/${step.agentId}`
			const environment = `/v1/environments/${step.environmentId}`
			for (const [method, path] of [
				["POST", `${agent}/archive`],
				["POST", `${environment}/archive`],
				["DELETE", environment],
			] as const) {
				const refused = yield* call<ErrorBody>(apiFetch, method, path)
				expect([refused.status, refused.body.error]).toMatchObject([
					409,
					{ code: "automation_dependency_in_use", automation_id: created.body.id },
				])
			}
			const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
			expect(yield* tenant.deleteEnvironmentV2(step.environmentId)).toEqual({
				status: "in_use",
				automation_id: created.body.id,
			})
			yield* call(apiFetch, "POST", `/v1/automations/${created.body.id}/archive`)
			expect((yield* call(apiFetch, "POST", `${agent}/archive`)).status).toBe(200)
			expect((yield* call(apiFetch, "POST", `${environment}/archive`)).status).toBe(200)
			expect((yield* call(apiFetch, "DELETE", environment)).status).toBe(200)

			const missing = yield* call(apiFetch, "POST", "/v1/automations", {
				name: "Batch in a deleted environment",
				agent: defaults.agentId,
				environment_id: defaults.environmentId,
				start: "each_item",
				nodes: {
					each_item: {
						type: "batch",
						items: "[1,2]",
						prompt: "Handle the item",
						environment_id: step.environmentId,
						then: { out: null, error: null },
					},
				},
			})
			expect(missing.status).toBe(404)
		}),
	))

it("refuses to delete an environment while a live automation uses it, and deletes it after", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const defaults = yield* prerequisites(apiFetch)
			const node = yield* prerequisites(apiFetch)
			const { body: automation } = yield* call<AutomationBody>(
				apiFetch,
				"POST",
				"/v1/automations",
				{
					name: "Two environments",
					agent: defaults.agentId,
					environment_id: defaults.environmentId,
					initial_events: message("Write the report."),
					start: "worker",
					nodes: {
						worker: {
							type: "agent",
							agent: { type: "agent", id: node.agentId, version: 1 },
							environment_id: node.environmentId,
						},
					},
				},
			)
			const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
			const ids = [defaults.environmentId, node.environmentId]
			for (const id of ids) {
				const refused = yield* call<ErrorBody>(apiFetch, "DELETE", `/v1/environments/${id}`)
				expect([refused.status, refused.body.error]).toEqual([
					409,
					{
						type: "conflict_error",
						message: `Automation ${automation.id} still references this resource. Change or archive that Automation first.`,
						code: "automation_dependency_in_use",
						automation_id: automation.id,
					},
				])
				expect(yield* tenant.deleteEnvironmentV2(id)).toEqual({
					status: "in_use",
					automation_id: automation.id,
				})
				expect((yield* call(apiFetch, "GET", `/v1/environments/${id}`)).status).toBe(200)
			}
			yield* call(apiFetch, "POST", `/v1/automations/${automation.id}/archive`)
			for (const id of ids) {
				expect((yield* call(apiFetch, "DELETE", `/v1/environments/${id}`)).status).toBe(200)
			}
		}),
	))

it("archives an agent and environment after a create that wrote no automation", () =>
	run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const cut = yield* call(apiFetch, "POST", "/v1/automations", {
					name: "Cut",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Report."),
				})
				expect(cut.status).toBe(500)
				for (const target of [`agents/${agentId}`, `environments/${environmentId}`]) {
					const archived = yield* call(apiFetch, "POST", `/v1/${target}/archive?version=1`)
					expect(archived.status).toBe(200)
				}
			}),
		undefined,
		undefined,
		undefined,
		undefined,
		{
			wrapAutomationClient: (client) => ({
				...client,
				forAutomation: (id) => ({
					...client.forAutomation(id),
					create: () => Effect.die(new Error("Automation object offline")),
				}),
			}),
		},
	))

it(
	"dispatches bounded platform pages and skips unrelated automations after backfill",
	{ timeout: 60_000 },
	() =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const workspace = DEFAULT_WORKSPACE_ID
				const tenant = (yield* TenantClient).forTenant(workspace)
				const clients = yield* AutomationClient
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const create = Effect.fnUntraced(function* (name: string) {
					const target = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name,
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Observe."),
						platform_triggers: [{ event: "file.created" }],
						start: "finish",
						nodes: { finish: { type: "end", result: "{{trigger.body.id}}" } },
					})
					expect(target.status).toBe(201)
					return target.body.id
				})
				const a = yield* create("First")
				const b = yield* create("Second")
				const unrelated = Array.from(
					{ length: 103 },
					(_, i) => "auto_legacy_" + String(i).padStart(3, "0"),
				)
				for (const id of unrelated) {
					yield* clients.forAutomation(id).upsertConfig({
						automationId: id,
						tenantId: workspace,
						name: id,
						status: "active",
						graphJson: "",
					})
				}
				yield* tenant.recordListingRows(
					unrelated.map((id) =>
						makeAutomationListingRow({
							id,
							name: id,
							workspace_id: workspace,
							created_at: 0,
							revision: 1,
							agent_id: null,
							status: 0,
						}),
					),
					[],
				)
				const queue: Array<PlatformPage> = []
				let reads = 0
				let blocked = ""
				let lost = 0
				const measured = yield* makeAutomationRunExecutor.pipe(
					Effect.provideService(AutomationClient, {
						...clients,
						dispatchPlatform: (page) =>
							Effect.sync(() => {
								queue.push(page)
							}),
						forAutomation: (id) => {
							const stub = clients.forAutomation(id)
							return {
								...stub,
								admitRun: (input) =>
									stub.admitRun(input).pipe(
										Effect.flatMap((result) => {
											if (id === b && lost > 0) {
												lost--
												return Effect.die(new Error("lost response"))
											}
											return Effect.succeed(result)
										}),
									),
								getConfig: () =>
									Effect.suspend(() => {
										reads++
										return blocked === id ? Effect.die(new Error("offline")) : stub.getConfig()
									}),
								getDetails: () =>
									Effect.suspend(() => {
										reads++
										return stub.getDetails()
									}),
							}
						},
					}),
				)
				const dispatch = (eventId: string, resourceType: string) =>
					measured.dispatchPlatformEvent({
						workspaceId: workspace,
						eventId,
						eventType: resourceType + ".created",
						resourceType,
						resourceId: "resource",
						occurredAt: Date.parse(NOW),
					})
				const step = () =>
					Effect.gen(function* () {
						const page = queue.shift()
						if (!page) {
							throw new Error("missing page")
						}
						queue.push(...(yield* measured.dispatchPlatformPage(page)))
						return page
					})
				yield* dispatch("warm", "memory_store")
				yield* step()
				expect(reads).toBe(16)
				let pages = 1
				while (queue.length > 0) {
					yield* step()
					pages++
				}
				expect(pages).toBe(13)
				expect(reads).toBe(206)
				reads = 0
				yield* dispatch("zero", "memory_store")
				expect(queue).toHaveLength(0)
				expect(reads).toBe(0)
				// A writer can die after invalidating the old projection but before patching the owner.
				const stale = yield* tenant.editingPlatform(b, workspace)
				const fresh = yield* tenant.editingPlatform(b, workspace)
				yield* tenant.indexPlatform({ id: b, workspace, epoch: stale, events: [] })
				expect(yield* tenant.platformPage(workspace, "memory_store.created", "", 8)).toEqual([
					{ id: b, epoch: fresh },
				])
				yield* dispatch("repair", "memory_store")
				yield* step()
				expect(reads).toBe(2)
				yield* dispatch("repaired", "memory_store")
				expect(queue).toHaveLength(0)
				expect(
					(yield* call(apiFetch, "POST", `/v1/automations/${b}`, { name: "Renamed" })).status,
				).toBe(200)
				yield* tenant.indexPlatform({ id: b, workspace, epoch: stale, events: [] })
				expect(
					(yield* tenant.platformPage(workspace, "file.created", "", 8)).map((row) => row.id),
				).toEqual([a, b].sort())
				blocked = [a, b].sort()[0] ?? ""
				yield* dispatch("one", "file")
				const original = yield* step()
				expect(queue).toMatchObject([{ retry: blocked }])
				blocked = ""
				yield* step()
				expect(queue).toHaveLength(0)
				expect(yield* measured.dispatchPlatformPage(original)).toHaveLength(0)
				expect((yield* clients.forAutomation(a).getDetails()).runs_count).toBe(1)
				expect((yield* clients.forAutomation(b).getDetails()).runs_count).toBe(1)
				expect(
					(yield* call(apiFetch, "POST", `/v1/automations/${a}`, { platform_triggers: [] })).status,
				).toBe(200)
				reads = 0
				lost = 2
				yield* dispatch("lost", "file")
				yield* step()
				expect(queue).toMatchObject([{ retry: b }])
				expect(reads).toBe(4)
				yield* step()
				expect(queue).toHaveLength(0)
				const result = yield* readSettledRun(
					call<RunBody>(apiFetch, "GET", `/v1/automations/${b}/runs/2`),
				)
				expect(result.body).toMatchObject({ status: "succeeded", result: "lost" })
				expect((yield* clients.forAutomation(a).getDetails()).runs_count).toBe(1)
				const owner = clients.forAutomation(b)
				const capacity = (yield* owner.getConfig())?.maxConcurrency ?? 0
				for (let i = 0; i < capacity; i++) {
					yield* owner.admitRun({ runId: "held" + String(i) })
				}
				yield* dispatch("capacity", "file")
				yield* step()
				expect(queue).toMatchObject([{ retry: b }])
				yield* owner.releaseRun("held0", "completed")
				yield* step()
				expect(queue).toHaveLength(0)
				expect((yield* owner.getDetails()).runs_count).toBe(3)
			}),
		),
)

it("admits each platform trigger once after capacity returns", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const automation = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Observe a new memory store",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Observe."),
				platform_triggers: [
					{ event: "memory_store.created" },
					{ event: "file.created", dedupe: "{{trigger.body.resource.id}}" },
				],
				start: "finish",
				nodes: { finish: { type: "end", result: "{{trigger.body.id}}" } },
			})
			expect(automation.status).toBe(201)
			const target = (yield* AutomationClient).forAutomation(automation.body.id)
			const executor = yield* AutomationRunExecutor
			const capacity = (yield* target.getConfig())?.maxConcurrency ?? 0
			expect(capacity).toBeGreaterThan(0)
			for (let i = 0; i < capacity; i++) {
				expect((yield* target.admitRun({ runId: `held_${i}` })).admitted).toBe(true)
			}
			const dispatch = (eventId: string, resourceType = "memory_store") =>
				executor.dispatchPlatformEvent({
					workspaceId: DEFAULT_WORKSPACE_ID,
					eventId,
					eventType: `${resourceType}.created`,
					resourceType,
					resourceId: `${resourceType}_same`,
					occurredAt: Date.parse(NOW),
				})
			yield* dispatch("full")
			expect((yield* target.getDetails()).runs_count).toBe(0)
			for (let i = 0; i < capacity; i++) {
				yield* target.releaseRun(`held_${i}`, "completed")
			}
			yield* Effect.all([dispatch("full"), dispatch("full")], { concurrency: 2 })
			expect((yield* target.getDetails()).runs_count).toBe(1)
			yield* dispatch("new")
			expect((yield* target.getDetails()).runs_count).toBe(2)
			yield* target.setPollingCursor(
				"$internal:platform_event:memory_store.created:delivery:older",
				"1",
			)
			yield* dispatch("older")
			expect((yield* target.getDetails()).runs_count).toBe(2)
			yield* dispatch("first", "file")
			yield* dispatch("second", "file")
			expect((yield* target.getDetails()).runs_count).toBe(3)
			const fired = yield* readSettledRun(
				call<RunBody>(apiFetch, "GET", `/v1/automations/${automation.body.id}/runs/3`),
			)
			expect(fired.body).toMatchObject({ status: "succeeded", result: "first" })
		}),
	))

it("queues a workflow run whose receipt names no session, as the run does", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Receipt",
				start: "done",
				nodes: { done: { type: "end", result: "finished" } },
			})
			expect(saved.status).toBe(201)
			const queued = yield* call<RunBody>(
				apiFetch,
				"POST",
				`/v1/automations/${saved.body.id}/run_with_input`,
				{ input: { title: "receipt" } },
			)
			expect(queued.status).toBe(201)
			expect(queued.body.session_id).toBeNull()
			const read = yield* call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`)
			expect(read.body.session_id).toBe(queued.body.session_id)
		}),
	))

it("recovers a keyed run after a hundred newer keyed runs", { timeout: 120_000 }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Keyed runs",
				start: "done",
				nodes: { done: { type: "end", result: "finished" } },
			})
			expect(saved.status).toBe(201)
			const path = `/v1/automations/${saved.body.id}/run_with_input`
			const keyed = (key: string, title = "keyed") =>
				callWithHeaders<RunBody>(
					apiFetch,
					"POST",
					path,
					{ input: { title } },
					{ "idempotency-key": key },
				).pipe(
					Effect.repeat({
						until: ({ status }) => status !== 429,
						schedule: Schedule.spaced("50 millis"),
						times: 100,
					}),
				)
			const first = yield* keyed("first-key")
			expect(first.status).toBe(201)
			for (let index = 1; index <= 100; index++) {
				expect((yield* keyed(`fill-${index}`)).status).toBe(201)
			}
			const retried = yield* keyed("first-key")
			expect(retried.body).toEqual(first.body)
			expect((yield* keyed("first-key", "changed")).status).toBe(409)
		}),
	),
)

it("bounds concurrent firings and admits another run after a slot opens", { timeout: 60_000 }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Firing limits",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Wait for the signal."),
				start: "pause",
				nodes: {
					pause: {
						type: "wait",
						until: { signal: "ready", timeout: 3600 },
						then: { out: "done", timed_out: null },
					},
					done: { type: "end", result: "finished" },
				},
			})
			expect(saved.status).toBe(201)
			const path = `/v1/automations/${saved.body.id}`
			const request = (index: number) =>
				callWithHeaders<RunBody>(apiFetch, "POST", `${path}/run`, undefined, {
					"idempotency-key": `firing-limit-${index}`,
				})
			const original = yield* request(0)
			expect(original.status).toBe(201)
			const config = yield* (yield* AutomationClient).forAutomation(saved.body.id).getConfig()
			const limit = config?.maxConcurrency ?? 4
			const others = yield* Effect.forEach(
				Array.from({ length: limit + 2 }, (_, index) => index + 1),
				request,
				{ concurrency: 8 },
			)
			expect(others.filter(({ status }) => status === 201)).toHaveLength(limit - 1)
			const limited = others.filter(({ status }) => status === 429)
			expect(limited).toHaveLength(3)
			expect(limited.every(({ headers }) => Number(headers.get("retry-after")) >= 1)).toBe(true)
			const replayed = yield* request(0)
			expect(replayed.body).toEqual(original.body)
			const waitForRun = (runPath: string, status: string) =>
				call<RunBody>(apiFetch, "GET", runPath).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("100 millis"),
						until: ({ body }) => body.status === status,
						times: 100,
					}),
				)
			const originalRun = `/v1/automation_runs/${original.body.id}`
			expect((yield* call(apiFetch, "POST", `${originalRun}/cancel`)).status).toBe(200)
			expect((yield* waitForRun(originalRun, "cancelled")).body.status).toBe("cancelled")
			const next = yield* request(limit + 10)
			expect(next.status).toBe(201)
			expect(next.body.run).toBe(limit + 1)
		}),
	),
)

it(
	"bounds a repeated branch and rejects an approval from its previous visit",
	{ timeout: 60_000 },
	() => {
		const calls: Array<string> = []
		const network: typeof fetch = async (input) => {
			calls.push(String(input))
			return Response.json({ next: true })
		}
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Review and repeat",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Read the review."),
						start: "review",
						nodes: {
							review: {
								type: "approve",
								message: "Approve this pass",
								then: { approved: "send", declined: null, timed_out: null },
							},
							send: {
								type: "http",
								method: "GET",
								url: "https://example.com/status",
								then: { out: "check", error: null },
							},
							check: {
								type: "if",
								cases: [
									{
										when: {
											all: [{ value: "{{nodes.send.output.body.next}}", op: "equals", to: true }],
										},
										then: "review",
									},
								],
								else: "done",
								repeat: { exit: "case_1", max_attempts: 2, exhausted: "done" },
							},
							done: { type: "end", result: "Review limit reached" },
						},
					})
					expect(saved.status).toBe(201)
					const queued = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${saved.body.id}/run`,
					)
					const path = `/v1/automation_runs/${queued.body.id}`
					const waiting = call<{ wait?: { node: string; visit?: number } }>(apiFetch, "GET", path)
					expect((yield* waiting).body).toMatchObject({
						status: "waiting",
						wait: { node: "review" },
					})
					const approve = (visit?: number) =>
						call(apiFetch, "POST", `${path}/approval`, {
							node: "review",
							resolution: "approved",
							...(visit === undefined ? {} : { visit }),
						})
					expect((yield* approve()).status).toBe(200)
					const second = yield* waiting.pipe(
						Effect.repeat({
							until: ({ body }) => body.wait?.visit === 2,
							times: 5,
							schedule: Schedule.spaced("100 millis"),
						}),
					)
					expect(second.body).toMatchObject({
						status: "waiting",
						wait: { node: "review", visit: 2 },
					})
					expect((yield* approve()).status).toBe(409)
					expect(calls).toEqual(["https://example.com/status"])
					expect((yield* approve(2)).status).toBe(200)
					const complete = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
					expect(complete.body).toMatchObject({
						status: "succeeded",
						result: "Review limit reached",
						steps: [
							{ node: "review", exit: "approved" },
							{ node: "send", exit: "out" },
							{ node: "check", repeat: { attempt: 1, exhausted: false } },
							{ node: "review", visit: 2, exit: "approved" },
							{ node: "send", visit: 2, exit: "out" },
							{ node: "check", visit: 2, repeat: { attempt: 2, exhausted: true } },
							{ node: "done", type: "end" },
						],
					})
					expect(calls).toEqual(["https://example.com/status", "https://example.com/status"])
				}),
			undefined,
			undefined,
			network,
		)
	},
)

it(
	"reads a live workflow while the action after its approval is still running",
	{ timeout: 30_000 },
	() => {
		const entered = Promise.withResolvers<void>()
		const release = Promise.withResolvers<void>()
		let calls = 0
		const network: typeof fetch = async () => {
			calls += 1
			entered.resolve()
			await release.promise
			return Response.json({ ok: true })
		}
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Approval followed by a slow request",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Review the request."),
						start: "review",
						nodes: {
							review: {
								type: "approve",
								message: "Send the request?",
								then: { approved: "send", declined: null, timed_out: null },
							},
							send: {
								type: "http",
								method: "GET",
								url: "https://example.com/report",
								then: { out: "done", error: null },
							},
							done: { type: "end", result: "sent" },
						},
					})
					expect(saved.status).toBe(201)
					const automation = `/v1/automations/${saved.body.id}`
					const queued = yield* call<RunBody>(apiFetch, "POST", `${automation}/run`)
					const detail = `/v1/automation_runs/${queued.body.id}`
					const waiting = yield* readSettledRun(call<RunBody>(apiFetch, "GET", detail))
					expect(waiting.body).toMatchObject({ status: "waiting", wait: { node: "review" } })
					expect(
						(yield* call(apiFetch, "POST", `${detail}/approval`, {
							node: "review",
							resolution: "approved",
						})).status,
					).toBe(200)
					yield* Effect.promise(() => entered.promise)

					const active = yield* call<{ data: ReadonlyArray<RunBody> }>(
						apiFetch,
						"GET",
						`${automation}/runs?status=running`,
					)
					expect(active.body.data).toMatchObject([
						{
							id: queued.body.id,
							status: "running",
							steps: [{ node: "review", exit: "approved" }],
						},
					])

					for (const path of [detail, `${automation}/runs/${queued.body.run}`]) {
						const live = yield* call<RunBody>(apiFetch, "GET", path)
						expect(live.status).toBe(200)
						expect(live.body).toMatchObject({
							id: queued.body.id,
							status: "running",
							steps: [{ node: "review", exit: "approved" }],
						})
						expect(live.body).not.toHaveProperty("wait")
					}

					release.resolve()
					const finished = yield* readSettledRun(call<RunBody>(apiFetch, "GET", detail))
					expect(finished.body).toMatchObject({ status: "succeeded", result: "sent" })
					expect(calls).toBe(1)
				}).pipe(Effect.ensuring(Effect.sync(() => release.resolve()))),
			undefined,
			undefined,
			network,
		)
	},
)

it("cancels a running workflow without starting any later nodes", { timeout: 60_000 }, () => {
	const entered = Promise.withResolvers<void>()
	const interrupted = Promise.withResolvers<void>()
	const requests: Array<string> = []
	const fetch: typeof globalThis.fetch = (input, init) => {
		const request = new Request(input, init)
		requests.push(request.url)
		entered.resolve()
		return new Promise((_resolve, reject) => {
			const abort = () => {
				interrupted.resolve()
				reject(request.signal.reason)
			}
			if (request.signal.aborted) {
				abort()
			} else {
				request.signal.addEventListener("abort", abort, { once: true })
			}
		})
	}
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Cancelable network action",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Check the outbound request."),
					start: "first",
					nodes: {
						first: {
							type: "http",
							method: "GET",
							url: "https://example.com/first",
							then: { out: "second", error: "second" },
						},
						second: {
							type: "http",
							method: "GET",
							url: "https://example.com/should-not-run",
							then: { out: "done", error: null },
						},
						done: { type: "end" },
					},
				})
				expect(saved.status).toBe(201)
				const id = saved.body.id
				const queued = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
				yield* Effect.promise(() => entered.promise)
				const active = yield* call<{ data: ReadonlyArray<RunBody> }>(
					apiFetch,
					"GET",
					`/v1/automations/${id}/runs?status=running`,
				)
				expect(active.body.data).toMatchObject([{ id: queued.body.id, status: "running" }])
				const path = `/v1/automation_runs/${queued.body.id}`
				expect((yield* call(apiFetch, "POST", `${path}/cancel`)).status).toBe(200)
				yield* Effect.promise(() => interrupted.promise)
				const ended = yield* call(apiFetch, "GET", path)
				expect(ended.body).toMatchObject({ status: "cancelled" })
				expect(requests).toEqual(["https://example.com/first"])
				expect(yield* call(apiFetch, "POST", `${path}/cancel`)).toMatchObject({
					status: 200,
					body: { run_id: queued.body.id, resolution: "cancelled" },
				})
				expect((yield* call(apiFetch, "GET", path)).body).toEqual(ended.body)
				expect(yield* call(apiFetch, "POST", `${path}/cancel?node=first`)).toMatchObject({
					status: 409,
				})
			}),
		undefined,
		undefined,
		fetch,
	)
})

it("lists the references that left an approval message without a value", { timeout: 30_000 }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const review = (message: string) => ({
				type: "approve" as const,
				message,
				then: { approved: "done", declined: "done", timed_out: "done" },
			})
			const graph = {
				start: "review",
				nodes: {
					review: review(
						"Pay {{trigger.body.amount}} EUR, {{ trigger.body.amount }}, to {{trigger.body.customer.name}} for {{trigger.body.reason}}{{trigger.body.note}}?",
					),
					done: { type: "end" },
				},
			} satisfies AutomationGraph
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Refund",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Session."),
				...graph,
			})
			expect(saved.status).toBe(201)
			const automationPath = `/v1/automations/${saved.body.id}`
			const waitOf = Effect.fnUntraced(function* (input: Schema.Json) {
				const fired = yield* call<RunBody>(apiFetch, "POST", `${automationPath}/run_with_input`, {
					input,
				})
				const path = `/v1/automation_runs/${fired.body.id}`
				const read = yield* call<RunBody>(apiFetch, "GET", path)
				return { path, wait: read.body.wait }
			})

			const empty = yield* waitOf({ reason: null, note: "" })
			const wait = {
				node: "review",
				kind: "approval",
				message: "Pay  EUR, , to  for ?",
				absent_references: ["trigger.body.amount", "trigger.body.customer.name"],
			}
			expect(empty.wait).toMatchObject(wait)

			const complete = yield* waitOf({
				amount: 12,
				customer: { name: "Ada" },
				reason: "a late parcel",
				note: null,
			})
			expect(complete.wait?.message).toBe("Pay 12 EUR, 12, to Ada for a late parcel?")
			expect(complete.wait).not.toHaveProperty("absent_references")

			const edited = yield* call(apiFetch, "POST", automationPath, {
				start: "review",
				nodes: { ...graph.nodes, review: review("Pay {{trigger.body.other}}?") },
			})
			expect(edited.status).toBe(200)
			expect((yield* call<RunBody>(apiFetch, "GET", empty.path)).body.wait).toMatchObject(wait)

			const approved = yield* call(apiFetch, "POST", `${empty.path}/approval`, {
				node: "review",
				resolution: "approved",
			})
			expect(approved.status).toBe(200)
			const settled = yield* readSettledRun(call<RunBody>(apiFetch, "GET", empty.path))
			expect(settled.body.status).toBe("succeeded")
		}),
	),
)

it.each(["parent cancellation", "node timeout"] as const)(
	"stops the child waiting for approval on %s",
	{ timeout: 25_000 },
	(stop) =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const defaults = {
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Review the request."),
				}
				const child = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					...defaults,
					name: "Review",
					start: "review",
					nodes: {
						review: {
							type: "approve",
							message: "Approve",
							then: { approved: "end", declined: null, timed_out: null },
						},
						end: { type: "end" },
					},
				})
				expect(child.status).toBe(201)
				const parent = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					...defaults,
					name: "Delegate review",
					start: "child",
					nodes: {
						child: {
							type: "run",
							automation_id: child.body.id,
							timeout: 1,
							then: { out: "end", error: "end" },
						},
						end: { type: "end", result: "The parent routed past its child." },
					},
				})
				expect(parent.status).toBe(201)
				const queued = yield* call<RunBody>(
					apiFetch,
					"POST",
					`/v1/automations/${parent.body.id}/run`,
				)
				const childPath = `/v1/automations/${child.body.id}/runs/1`
				const waiting = yield* call<RunBody>(apiFetch, "GET", childPath).pipe(
					Effect.repeat({
						until: ({ body }) => body.status === "waiting",
						schedule: Schedule.spaced("50 millis"),
						times: 30,
					}),
				)
				expect(waiting.body).toMatchObject({ status: "waiting", parent_run_id: queued.body.id })
				const parentPath = `/v1/automation_runs/${queued.body.id}`
				if (stop === "parent cancellation") {
					expect((yield* call(apiFetch, "POST", `${parentPath}/cancel`)).status).toBe(200)
					expect((yield* call(apiFetch, "GET", parentPath)).body).toMatchObject({
						status: "cancelled",
						steps: [],
					})
				} else {
					const timedOut = yield* call<RunBody>(apiFetch, "GET", parentPath).pipe(
						Effect.repeat({
							until: ({ body }) => body.status === "succeeded",
							schedule: Schedule.spaced("100 millis"),
							times: 30,
						}),
					)
					expect(timedOut.body).toMatchObject({
						status: "succeeded",
						steps: [
							{
								node: "child",
								exit: "error",
								child_run_id: waiting.body.id,
								error: { type: "workflow_child_timeout" },
							},
							{ node: "end" },
						],
					})
				}
				const stopped = yield* call<RunBody>(apiFetch, "GET", childPath).pipe(
					Effect.repeat({
						until: ({ body }) => body.status === "cancelled",
						schedule: Schedule.spaced("50 millis"),
						times: 20,
					}),
				)
				expect(stopped.body).toMatchObject({ status: "cancelled", parent_run_id: queued.body.id })
				expect(
					(yield* call(apiFetch, "POST", `/v1/automation_runs/${waiting.body.id}/approval`, {
						node: "review",
						resolution: "approved",
					})).status,
				).toBe(409)
			}),
		),
)

it(
	"cancels the delegated turn while keeping later independent turns usable",
	{ timeout: 25_000 },
	() => {
		const entered = Promise.withResolvers<void>()
		const interrupted = Promise.withResolvers<void>()
		const prompts: Array<string> = []
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Interrupt delegated turn",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Hold this workflow turn."),
						start: "runner",
						nodes: {
							runner: { type: "agent", then: { done: "end", needs_action: "end", error: "end" } },
							end: { type: "end" },
						},
					})
					expect(created.status).toBe(201)
					const queued = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${created.body.id}/run`,
					)
					yield* Effect.promise(() => entered.promise)
					const sessionId = `sess_${queued.body.automation_id}_${queued.body.run}_runner`
					expect(
						(yield* call(apiFetch, "POST", `/v1/sessions/${sessionId}/events`, {
							events: message("Independent follow-up."),
						})).status,
					).toBe(200)
					const path = `/v1/automation_runs/${queued.body.id}`
					expect((yield* call(apiFetch, "POST", `${path}/cancel`)).status).toBe(200)
					const stopped = yield* Effect.promise(() => interrupted.promise).pipe(
						Effect.timeoutOption("2 seconds"),
					)
					expect(Option.isSome(stopped)).toBe(true)
					const settled = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
					expect(settled.body).toMatchObject({ status: "cancelled", steps: [] })
					const session = yield* waitForSession(
						apiFetch,
						sessionId,
						({ status, turn }) => status === "idle" && turn === 2,
					)
					expect(session).toMatchObject({ automation_run: { run_id: queued.body.id }, turn: 2 })
					expect(prompts).toEqual(["Hold this workflow turn.", "Independent follow-up."])
				}),
			undefined,
			undefined,
			undefined,
			undefined,
			{
				respond: async (model, context, signal) => {
					const prompt = extractLastUserText(context)
					prompts.push(prompt)
					if (prompt === "Independent follow-up.") {
						return makeAssistantReply(model, null, "Still available.", 4, 2)
					}
					entered.resolve()
					return new Promise((_resolve, reject) => {
						const stop = () => {
							interrupted.resolve()
							reject(signal?.reason)
						}
						if (signal?.aborted === true) {
							stop()
						} else {
							signal?.addEventListener("abort", stop, { once: true })
						}
					})
				},
			},
		)
	},
)

for (const timeout of [2, 86_400, undefined]) {
	it(
		`follows the timed_out exit after an unanswered approval with timeout ${timeout ?? "default"}`,
		{ timeout: 30_000 },
		() => {
			let now = Date.parse(NOW)
			return run(
				(apiFetch, fireRunAlarm) =>
					Effect.gen(function* () {
						const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
							name: "Approval deadline",
							start: "review",
							nodes: {
								review: {
									type: "approve",
									message: "Publish?",
									...(timeout === undefined ? {} : { timeout }),
									then: { approved: null, declined: null, timed_out: "hold" },
								},
								hold: { type: "end", result: "held" },
							},
						})
						expect(saved.status).toBe(201)
						const queued = yield* call<RunBody>(
							apiFetch,
							"POST",
							`/v1/automations/${saved.body.id}/run`,
						)
						const path = `/v1/automation_runs/${queued.body.id}`
						const waiting = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
						const expiry = now + (timeout ?? 86_400) * 1000
						expect(waiting.body).toMatchObject({
							status: "waiting",
							wait: { node: "review", expires_at: DateTime.formatIso(DateTime.makeUnsafe(expiry)) },
						})
						now = expiry
						expect(
							yield* call(apiFetch, "POST", `${path}/approval`, {
								node: "review",
								resolution: "approved",
							}),
						).toMatchObject({
							status: 409,
							body: {
								error: {
									message: expect.stringContaining("The approval at step review expired at"),
								},
							},
						})
						now = expiry + 1
						yield* Effect.promise(() => fireRunAlarm(queued.body.id, now))
						const ended = yield* call<RunBody>(apiFetch, "GET", path).pipe(
							Effect.repeat({
								until: ({ body }) => body.status === "succeeded" || body.status === "failed",
								schedule: Schedule.spaced("100 millis"),
								times: 40,
							}),
						)
						expect(ended.body).toMatchObject({
							status: "succeeded",
							result: "held",
							steps: [{ node: "review", exit: "timed_out" }, { node: "hold" }],
						})
						expect(
							yield* call(apiFetch, "POST", `${path}/approval`, {
								node: "review",
								resolution: "approved",
							}),
						).toMatchObject({
							status: 409,
							body: {
								error: {
									message: expect.stringContaining("The approval at step review expired at"),
								},
							},
						})
					}),
				() => now,
				undefined,
				undefined,
				timeout === 2 ? 2 : undefined,
			)
		},
	)
}

it("expires the entire run while it is waiting for a signal", { timeout: 60_000 }, () => {
	let now = Date.parse(NOW)
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const exitsOutside = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					name: "Workflow deadline",
					start: "await_input",
					nodes: {
						await_input: {
							type: "wait",
							until: { signal: "ready", timeout: 3600 },
							out: "done",
							timed_out: "done",
						},
						done: { type: "end", result: "Proceed" },
					},
				})
				expect(exitsOutside.status).toBe(400)
				expect(exitsOutside.body.error.message).toContain(
					"A wait step takes for (seconds) with then: { out }, or until: { signal, timeout } with then: { out, timed_out }",
				)
				expect(exitsOutside.body.error.message).not.toContain("Expected no excess property")
				const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Workflow deadline",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Wait for a signal."),
					start: "await_input",
					nodes: {
						await_input: {
							type: "wait",
							until: { signal: "ready", timeout: 3600 },
							then: { out: "done", timed_out: "done" },
						},
						done: { type: "end", result: "Proceed" },
					},
				})
				expect(saved.status).toBe(201)
				const queued = yield* call<RunBody>(
					apiFetch,
					"POST",
					`/v1/automations/${saved.body.id}/run`,
				)
				const path = `/v1/automation_runs/${queued.body.id}`
				const waiting = {
					id: queued.body.id,
					status: "waiting",
					wait: {
						node: "await_input",
						kind: "signal",
						expires_at: DateTime.formatIso(DateTime.makeUnsafe(now + 2000)),
					},
				}
				const runs = `/v1/automations/${saved.body.id}/runs`
				for (const runPath of [path, `${runs}/${queued.body.run}`]) {
					expect(yield* call(apiFetch, "GET", runPath)).toMatchObject({
						status: 200,
						body: waiting,
					})
				}
				for (const historyPath of [
					`${runs}?status=waiting`,
					`/v1/automation_runs?automation_id=${saved.body.id}&status=waiting`,
				]) {
					expect(yield* call(apiFetch, "GET", historyPath)).toMatchObject({
						status: 200,
						body: { data: [waiting] },
					})
				}
				const secret = yield* call<{ readonly node: string; readonly token: string }>(
					apiFetch,
					"GET",
					`${path}/signal_token`,
				)
				expect(secret.status).toBe(200)
				now += 2000
				expect(yield* call(apiFetch, "POST", `${path}/resume`, secret.body)).toMatchObject({
					status: 409,
					body: {
						error: {
							message: expect.stringContaining(
								"The wait for a signal at step await_input expired at",
							),
						},
					},
				})
				now += 1
				expect((yield* call(apiFetch, "GET", `${path}/signal_token`)).status).toBe(409)
				const ended = yield* call<RunBody>(apiFetch, "GET", path).pipe(
					Effect.repeat({
						until: ({ body }) => body.status === "failed",
						schedule: Schedule.spaced("200 millis"),
						times: 30,
					}),
				)
				expect(ended.body).toMatchObject({
					status: "failed",
					error: { type: "workflow_deadline" },
					steps: [
						{
							node: "await_input",
							type: "wait",
							exit: "error",
							error: { type: "workflow_deadline" },
						},
					],
				})
				expect((yield* call(apiFetch, "GET", `${path}/signal_token`)).status).toBe(409)
				expect((yield* call(apiFetch, "POST", `${path}/resume`, secret.body)).status).toBe(409)
				expect((yield* call(apiFetch, "POST", `${path}/cancel`)).status).toBe(409)
			}),
		() => now,
		undefined,
		undefined,
		2,
	)
})

it("honors approval and cancellation for guarded requests", { timeout: 60_000 }, () => {
	const targets: Array<string> = []
	const sent = Promise.withResolvers<void>()
	const release = Promise.withResolvers<void>()
	const judge: typeof fetch = async (_input, init) => {
		const state = typeof init?.body === "string" ? init.body : ""
		const probabilities = state.includes("denied")
			? { run: 0.01, review: 0.01, refuse: 0.98 }
			: { run: 0.41, review: 0.38, refuse: 0.21 }
		return Response.json({
			answers: { answer: { type: "choice", probabilities } },
			usage: { input_tokens: 27 },
		})
	}
	const send: typeof fetch = async (target) => {
		targets.push(String(target))
		sent.resolve()
		await release.promise
		return Response.json({ received: true })
	}
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const graph = {
					start: "send",
					nodes: {
						send: {
							type: "http",
							method: "POST",
							url: "https://example.com/notify",
							body: "{{trigger.body}}",
							guard: { ask: "Is this notification ready to send?" },
							then: { out: "delivered", refused: "denied", error: null },
						},
						delivered: { type: "end", result: "delivered" },
						denied: { type: "end", result: "denied" },
					},
				} satisfies AutomationGraph
				const preview = yield* call(apiFetch, "POST", "/v1/automations/test", {
					...graph,
					trigger: { body: { text: "denied" } },
				})
				expect(preview.body).toMatchObject({
					verdict: "completed",
					result: "denied",
					steps: [
						{ exit: "refused", guard: { answer: "refuse", probabilities: { refuse: 0.98 } } },
						{ node: "denied" },
					],
				})
				const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					...graph,
					name: "Guarded notification",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Notify."),
				})
				expect(saved.status).toBe(201)
				const queued = yield* call<RunBody>(
					apiFetch,
					"POST",
					`/v1/automations/${saved.body.id}/run_with_input`,
					{
						input: { text: "Needs review" },
					},
				)
				const path = `/v1/automation_runs/${queued.body.id}`
				const pending = yield* call(apiFetch, "GET", path)
				expect(pending.body).toMatchObject({
					status: "waiting",
					wait: { kind: "approval", node: "send" },
				})
				expect(targets).toEqual([])
				const approve = call(apiFetch, "POST", `${path}/approval`, {
					node: "send",
					resolution: "approved",
				})
				expect((yield* approve).status).toBe(200)
				yield* Effect.promise(() => sent.promise)
				const sending = yield* call<RunBody>(apiFetch, "GET", path)
				expect(sending.body).toMatchObject({ status: "running", steps: [] })
				expect(sending.body).not.toHaveProperty("wait")
				const inbox = yield* call(apiFetch, "GET", "/v1/automation_runs?wait_kind=approval")
				expect(inbox.body).toMatchObject({ data: [] })
				expect((yield* approve).status).toBe(200)
				release.resolve()
				const finished = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
				expect(finished.body).toMatchObject({
					status: "succeeded",
					result: "delivered",
					steps: [
						{ exit: "out", guard: { answer: "unsure", approval: "approved" } },
						{ node: "delivered" },
					],
				})
				expect(targets).toEqual(["https://example.com/notify"])

				const second = yield* call<RunBody>(
					apiFetch,
					"POST",
					`/v1/automations/${saved.body.id}/run`,
				)
				const secondPath = `/v1/automation_runs/${second.body.id}`
				const secondWait = yield* call<RunBody>(apiFetch, "GET", secondPath).pipe(
					Effect.repeat({
						until: ({ body }) => body.status === "waiting",
						times: 40,
						schedule: Schedule.spaced("100 millis"),
					}),
				)
				expect(secondWait.body).toMatchObject({ status: "waiting", wait: { node: "send" } })
				expect((yield* call(apiFetch, "POST", `${secondPath}/cancel`)).status).toBe(200)
				const cancelled = yield* call<RunBody>(apiFetch, "GET", secondPath).pipe(
					Effect.repeat({
						until: ({ body }) => body.status === "cancelled",
						times: 40,
						schedule: Schedule.spaced("100 millis"),
					}),
				)
				expect(cancelled.body).toMatchObject({ status: "cancelled" })
				expect(targets).toEqual(["https://example.com/notify"])
			}),
		undefined,
		judge,
		send,
	)
})

it("does not call Agent criteria after accepting cancellation", { timeout: 20_000 }, () => {
	const entered = Promise.withResolvers<void>()
	const releaseReply = Promise.withResolvers<void>()
	const judged: Array<string> = []
	const judge: typeof fetch = async (_input, init) => {
		judged.push(String(init?.body))
		return Response.json({
			answers: { ready: { type: "noul", noul: 0.97 } },
			usage: { input_tokens: 7 },
		})
	}
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Cancel an Agent before reviewing its reply",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the draft."),
					start: "review",
					nodes: {
						review: {
							type: "agent",
							criteria: { checks: [{ name: "ready", ask: "Is the draft ready?" }] },
							then: { done: "finish", not_met: null, needs_action: null, error: null },
						},
						finish: { type: "end", result: "Approved draft" },
					},
				})
				expect(saved.status).toBe(201)
				const queued = yield* call<RunBody>(
					apiFetch,
					"POST",
					`/v1/automations/${saved.body.id}/run`,
				)
				expect(queued.status).toBe(201)
				yield* Effect.promise(() => entered.promise)
				const path = `/v1/automation_runs/${queued.body.id}`
				expect((yield* call(apiFetch, "POST", `${path}/cancel`)).status).toBe(200)
				const automations = yield* AutomationClient
				expect((yield* automations.forRun(queued.body.id).getDetails()).cancel_requested).toBe(true)
				releaseReply.resolve()
				const cancelled = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
				expect(cancelled.body).toMatchObject({ status: "cancelled" })
				expect(judged).toEqual([])
			}),
		undefined,
		judge,
		undefined,
		undefined,
		{
			respond: async (model, _context, signal) => {
				entered.resolve()
				await releaseReply.promise
				if (signal?.aborted) {
					throw signal.reason
				}
				return makeAssistantReply(model, null, "Draft reply.", 4, 2)
			},
		},
	).finally(() => {
		releaseReply.resolve()
	})
})

it("consumes a signal token once and omits it from automation history", { timeout: 60_000 }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const graph = {
				start: "wait_for_ready",
				nodes: {
					wait_for_ready: {
						type: "wait",
						until: { signal: "ready", timeout: 60 },
						then: { out: "done", timed_out: "expired" },
					},
					done: { type: "end", result: "ready" },
					expired: { type: "end", result: "expired" },
				},
			} satisfies AutomationGraph
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				...graph,
				name: "Signal workflow",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Wait for the result."),
			})
			expect(saved.status).toBe(201)
			const automation = `/v1/automations/${saved.body.id}`
			const queued = yield* call<RunBody>(apiFetch, "POST", `${automation}/run`)
			const path = `/v1/automation_runs/${queued.body.id}`
			const pending = yield* call(apiFetch, "GET", path)
			expect(pending.body).toMatchObject({
				status: "waiting",
				wait: {
					node: "wait_for_ready",
					kind: "signal",
					message: "ready",
				},
			})
			const secret = yield* call<{ readonly node: string; readonly token: string }>(
				apiFetch,
				"GET",
				`${path}/signal_token`,
			)
			expect(secret.body).toMatchObject({ node: "wait_for_ready", token: expect.any(String) })
			const token = secret.body.token
			expect(JSON.stringify(pending.body)).not.toContain(token)
			const history = yield* call(apiFetch, "GET", `${automation}/runs?status=waiting`)
			expect(JSON.stringify(history.body)).not.toContain(token)
			const resume = (candidate: string) =>
				call(apiFetch, "POST", `${path}/resume`, {
					node: "wait_for_ready",
					token: candidate,
				})
			const guessed = yield* resume("guessed")
			expect(guessed.status).toBe(400)
			expect(guessed.body).toMatchObject({
				error: {
					code: "signal_token_mismatch",
					message: "The signal token does not match this wait.",
				},
			})
			expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({
				status: "waiting",
				wait: { node: "wait_for_ready", kind: "signal" },
			})
			expect((yield* resume(token)).body).toMatchObject({
				run_id: queued.body.id,
				resolution: "received",
			})
			expect(yield* resume(token)).toMatchObject({
				status: 409,
				body: {
					error: {
						message: expect.stringContaining(
							"The signal for step wait_for_ready was already received.",
						),
					},
				},
			})
			expect((yield* call(apiFetch, "GET", `${path}/signal_token`)).status).toBe(409)
			const finished = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
			expect(finished.body).toMatchObject({
				status: "succeeded",
				result: "ready",
				steps: [{ node: "wait_for_ready", exit: "out" }, { node: "done" }],
			})
			expect(JSON.stringify(finished.body)).not.toContain(token)
			const replay = yield* call<RunBody>(apiFetch, "POST", `${path}/rerun?start=wait_for_ready`)
			expect(replay.status).toBe(201)
			const activeReplay = {
				id: replay.body.id,
				status: "waiting",
				rerun_of: queued.body.id,
				wait: { node: "wait_for_ready", kind: "signal" },
			}
			expect(
				(yield* call(apiFetch, "GET", `/v1/automation_runs/${replay.body.id}`)).body,
			).toMatchObject(activeReplay)
			expect(
				(yield* call(apiFetch, "GET", `${automation}/runs?status=waiting`)).body,
			).toMatchObject({ data: [activeReplay] })
		}),
	),
)

it(
	"batches agent criteria and revises the same session before taking the done exit",
	{ timeout: 60_000 },
	() => {
		const asked: Array<{ readonly state: string; readonly questions: Schema.JsonObject }> = []
		const firstJudgment = Promise.withResolvers<void>()
		const releaseJudgment = Promise.withResolvers<void>()
		const judge: typeof fetch = async (input, init) => {
			const parsed = Schema.decodeUnknownSync(
				Schema.Struct({ state: Schema.String, questions: Schema.JsonObject }),
			)(await new Request(input, init).json())
			asked.push(parsed)
			if (asked.length === 1) {
				firstJudgment.resolve()
				await releaseJudgment.promise
			}
			return Response.json({
				answers: {
					concise: { type: "noul", noul: 0.85 },
					complete: { type: "noul", noul: asked.length === 1 ? 0.05 : 0.97 },
				},
				usage: { input_tokens: 30 },
			})
		}
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const graph = {
						start: "draft",
						nodes: {
							draft: {
								type: "agent",
								criteria: {
									checks: [
										{ name: "concise", ask: "Is this concise?" },
										{ name: "complete", ask: "Does this cover each task?" },
									],
									max_attempts: 2,
								},
								then: { done: "complete", error: null, needs_action: null, not_met: "unmet" },
							},
							complete: { type: "end", result: "accepted" },
							unmet: { type: "end", result: "needs work" },
						},
					} satisfies AutomationGraph
					const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...graph,
						name: "Revision workflow",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Draft a status report."),
					})
					expect(saved.status).toBe(201)
					const queued = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${saved.body.id}/run`,
					)
					expect(queued.status).toBe(201)
					yield* Effect.promise(() => firstJudgment.promise)
					const history = `/v1/automations/${saved.body.id}/runs`
					const detail = `/v1/automation_runs/${queued.body.id}`
					const expected = { id: queued.body.id, status: "running" }
					const listed = yield* call<{ data: ReadonlyArray<RunBody> }>(
						apiFetch,
						"GET",
						`${history}?status=running`,
					)
					expect(listed).toMatchObject({ status: 200, body: { data: [expected] } })
					for (const path of [detail, `${history}/${queued.body.run}`]) {
						expect(yield* call<RunBody>(apiFetch, "GET", path)).toMatchObject({
							status: 200,
							body: expected,
						})
					}
					releaseJudgment.resolve()
					const finished = yield* readSettledRun(call<RunBody>(apiFetch, "GET", detail))
					expect(finished.status).toBe(200)
					expect(finished.body).toMatchObject({
						status: "succeeded",
						result: "accepted",
						steps: [
							{
								node: "draft",
								exit: "done",
								session_id: `sess_${queued.body.automation_id}_${queued.body.run}_draft`,
								criteria: [
									{
										attempt: 1,
										checks: {
											concise: { answer: "yes" },
											complete: { answer: "no", probability: 0.05 },
										},
										input_tokens: 30,
									},
									{ attempt: 2, checks: { complete: { answer: "yes", probability: 0.97 } } },
								],
							},
							{ node: "complete" },
						],
					})
					expect(asked.map(({ questions }) => Object.keys(questions))).toEqual([
						["concise", "complete"],
						["concise", "complete"],
					])
					expect(asked.map(({ state }) => state)).toEqual([
						"Done: Draft a status report.",
						"Done: Revise your previous reply to meet these checks.\n- complete: Does this cover each task?",
					])
					const sessions = yield* call<{ readonly data: ReadonlyArray<unknown> }>(
						apiFetch,
						"GET",
						`/v1/sessions?automation_id=${saved.body.id}`,
					)
					expect(sessions.body.data).toHaveLength(1)
				}).pipe(Effect.ensuring(Effect.sync(() => releaseJudgment.resolve()))),
			undefined,
			judge,
		)
	},
)

it(
	"reads a revision in the turn it was given, behind another sender's waiting message",
	{ timeout: 60_000 },
	() => {
		const judged: Array<string> = []
		const reviewing = Promise.withResolvers<void>()
		const review = Promise.withResolvers<void>()
		const answer = Promise.withResolvers<void>()
		const judge: typeof fetch = async (input, init) => {
			const { state } = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }))(
				await new Request(input, init).json(),
			)
			judged.push(state)
			reviewing.resolve()
			await review.promise
			return Response.json({
				answers: { ready: { type: "noul", noul: judged.length === 1 ? 0.05 : 0.97 } },
				usage: { input_tokens: 10 },
			})
		}
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Revision behind another sender",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write the draft."),
						start: "draft",
						nodes: {
							draft: {
								type: "agent",
								criteria: { checks: [{ name: "ready", ask: "Is it ready?" }], max_attempts: 2 },
								then: { done: "finish", not_met: null, needs_action: null, error: null },
							},
							finish: { type: "end", result: "{{nodes.draft.output.text}}" },
						},
					})
					const queued = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${saved.body.id}/run`,
					)
					yield* Effect.promise(() => reviewing.promise)
					const session = `/v1/sessions/sess_${queued.body.automation_id}_${queued.body.run}_draft`
					for (const actor of ["bob", "carol"]) {
						const sent = yield* call(apiFetch, "POST", `${session}/runs`, {
							prompt: `Note from ${actor}`,
							actor,
						})
						expect(sent.status).toBe(201)
					}
					review.resolve()
					const waiting = yield* call(apiFetch, "GET", `${session}/inputs`).pipe(
						Effect.repeat({
							until: ({ body }) => JSON.stringify(body).includes("Revise your previous reply"),
							schedule: Schedule.spaced("20 millis"),
							times: 200,
						}),
					)
					expect(waiting.body).toMatchObject({ data: [{ turn: 3 }, { turn: 4 }] })
					answer.resolve()
					const finished = yield* call<RunBody>(
						apiFetch,
						"GET",
						`/v1/automation_runs/${queued.body.id}`,
					).pipe(
						Effect.repeat({
							until: ({ body }) => body.status !== "queued" && body.status !== "running",
							schedule: Schedule.spaced("50 millis"),
							times: 200,
						}),
					)
					const revised =
						"Done: Revise your previous reply to meet these checks.\n- ready: Is it ready?"
					expect(finished.body).toMatchObject({
						status: "succeeded",
						result: revised,
						steps: [
							{ node: "draft", exit: "done", criteria: [{ attempt: 1 }, { attempt: 2 }] },
							{ node: "finish" },
						],
					})
					expect(judged).toEqual(["Done: Write the draft.", revised])
				}).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							review.resolve()
							answer.resolve()
						}),
					),
				),
			undefined,
			judge,
			undefined,
			undefined,
			{
				respond: async (model, context) => {
					const text = extractLastUserText(context)
					if (text === "Note from bob") {
						await answer.promise
					}
					return makeAssistantReply(model, null, `Done: ${text}`, 4, 2)
				},
			},
		)
	},
)

it.each([
	["revision", "time limit passes"],
	["revision", "run is cancelled"],
	["revision", "message is taken back"],
	["revision", "message is taken back before a later turn"],
	["prompt", "time limit passes"],
	["prompt", "run is cancelled"],
	["prompt", "message is taken back"],
	["prompt", "message is taken back before a later turn"],
] as const)(
	"leaves another person's turn alone while an agent step's %s waits behind it and its %s",
	{ timeout: 60_000 },
	(sent, when) => {
		const ours = sent === "revision" ? "Revise your previous reply" : "Write the draft."
		const reviewing = Promise.withResolvers<void>()
		const review = Promise.withResolvers<void>()
		const blocker = Promise.withResolvers<void>()
		const answer = Promise.withResolvers<void>()
		const asked: Array<string> = []
		const stopped: Array<string> = []
		const judge: typeof fetch = async () => {
			reviewing.resolve()
			await review.promise
			return Response.json({
				answers: { ready: { type: "noul", noul: 0.05 } },
				usage: { input_tokens: 10 },
			})
		}
		const until = <A, R>(read: Effect.Effect<A, never, R>, done: (value: A) => boolean) =>
			read.pipe(
				Effect.repeat({ until: done, schedule: Schedule.spaced("20 millis"), times: 500 }),
				Effect.tap((value) =>
					Effect.sync(() => expect(done(value), JSON.stringify(value)).toBe(true)),
				),
			)
		return run(
			(apiFetch, _fireRunAlarm, fireSessionAlarm) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "A step behind another person",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write the draft."),
						start: "draft",
						nodes: {
							draft: {
								type: "agent",
								timeout: 6,
								...(sent === "revision"
									? {
											criteria: {
												checks: [{ name: "ready", ask: "Is it ready?" }],
												max_attempts: 2,
											},
											then: { done: "finish", not_met: null, needs_action: null, error: null },
										}
									: { then: { done: "finish", needs_action: null, error: null } }),
							},
							finish: { type: "end", result: "finished" },
						},
					})
					expect(saved.status).toBe(201)
					let other: string | undefined
					if (sent === "prompt") {
						// The one running session keeps the step's session open without its first turn.
						const limits = { max_running_sessions: 1 }
						const workspace = `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`
						expect((yield* call(apiFetch, "POST", workspace, { limits })).status).toBe(200)
						const created = yield* call<{ id: string }>(apiFetch, "POST", "/v1/sessions", {
							agent: agentId,
							environment_id: environmentId,
						})
						other = created.body.id
						yield* call(apiFetch, "POST", `/v1/sessions/${other}/runs`, { prompt: "Other work" })
						yield* until(Effect.succeed(asked), (texts) => texts.includes("Other work"))
					}
					const queued = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${saved.body.id}/run`,
					)
					const sessionId = `sess_${queued.body.automation_id}_${queued.body.run}_draft`
					const session = `/v1/sessions/${sessionId}`
					if (sent === "revision") {
						yield* Effect.promise(() => reviewing.promise)
					} else {
						yield* until(call(apiFetch, "GET", session), ({ status }) => status === 200)
					}
					const bob = (prompt: string) =>
						call(apiFetch, "POST", `${session}/runs`, { prompt, actor: "bob", admission: "queue" })
					expect((yield* bob("Note from Bob")).status).toBe(201)
					review.resolve()
					blocker.resolve()
					if (other !== undefined) {
						yield* until(
							Effect.as(
								Effect.andThen(fireSessionAlarm(other), fireSessionAlarm(sessionId)),
								asked,
							),
							(texts) => texts.includes("Note from Bob"),
						)
					}
					const waiting = call<{ data: ReadonlyArray<{ id: string }> }>(
						apiFetch,
						"GET",
						`${session}/inputs`,
					)
					const inputs = yield* until(waiting, ({ body }) => JSON.stringify(body).includes(ours))
					yield* until(Effect.succeed(asked), (texts) => texts.includes("Note from Bob"))
					const askedBefore = [...asked]
					const path = `/v1/automation_runs/${queued.body.id}`
					if (when === "run is cancelled") {
						expect((yield* call(apiFetch, "POST", `${path}/cancel`)).status).toBe(200)
					}
					if (when.startsWith("message is taken back")) {
						const input = inputs.body.data.find((entry) => JSON.stringify(entry).includes(ours))
						const back = yield* call(
							apiFetch,
							"DELETE",
							`${session}/inputs/${encodeURIComponent(input?.id ?? "")}`,
						)
						expect(back.status).toBe(200)
						if (when.endsWith("before a later turn")) {
							expect((yield* bob("Later note")).status).toBe(201)
							askedBefore.push("Later note")
						}
						answer.resolve()
					}
					const finished = yield* until(
						call<RunBody>(apiFetch, "GET", path),
						({ body }) => body.status !== "queued" && body.status !== "running",
					)
					expect(finished.body).toMatchObject(
						when === "run is cancelled"
							? { status: "cancelled" }
							: {
									status: "failed",
									error: {
										type:
											when === "time limit passes"
												? "workflow_agent_timeout"
												: "workflow_agent_message_cancelled",
									},
								},
					)
					expect((yield* waiting).body.data).toEqual([])
					answer.resolve()
					yield* until(
						call<{ status: string }>(apiFetch, "GET", session),
						({ body }) => body.status === "idle",
					)
					expect(stopped).toEqual([])
					expect(asked).toEqual(askedBefore)
				}).pipe(
					Effect.ensuring(
						Effect.sync(() => {
							review.resolve()
							blocker.resolve()
							answer.resolve()
						}),
					),
				),
			// The running limit counts by the time the sessions report.
			sent === "prompt" ? Date.now : undefined,
			judge,
			undefined,
			undefined,
			{
				respond: async (model, context, signal) => {
					const text = extractLastUserText(context)
					asked.push(text)
					signal?.addEventListener("abort", () => stopped.push(text))
					if (text === "Note from Bob") {
						await answer.promise
					}
					if (text === "Other work") {
						await blocker.promise
					}
					return makeAssistantReply(model, null, `Done: ${text}`, 4, 2)
				},
			},
		)
	},
)

it(
	"sends a batch item's prompt after another person took its session's first turn",
	{ timeout: 60_000 },
	() => {
		const blocker = Promise.withResolvers<void>()
		const asked: Array<string> = []
		const until = <A, R>(read: Effect.Effect<A, never, R>, done: (value: A) => boolean) =>
			read.pipe(
				Effect.repeat({ until: done, schedule: Schedule.spaced("20 millis"), times: 500 }),
				Effect.tap((value) =>
					Effect.sync(() => expect(done(value), JSON.stringify(value)).toBe(true)),
				),
			)
		return run(
			(apiFetch, _fireRunAlarm, fireSessionAlarm) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "A batch behind another person",
						agent: agentId,
						environment_id: environmentId,
						start: "classify",
						nodes: {
							classify: {
								type: "batch",
								items: "{{trigger.body.items}}",
								prompt: "Classify {{trigger.item}}.",
								then: { out: "done", error: null },
							},
							done: { type: "end", result: "{{nodes.classify.output.done}} done" },
						},
					})
					expect(saved.status, JSON.stringify(saved.body)).toBe(201)
					const limits = { max_running_sessions: 1 }
					const workspace = `/v1/workspaces/${DEFAULT_WORKSPACE_ID}`
					expect((yield* call(apiFetch, "POST", workspace, { limits })).status).toBe(200)
					const other = yield* call<{ id: string }>(apiFetch, "POST", "/v1/sessions", {
						agent: agentId,
						environment_id: environmentId,
					})
					yield* call(apiFetch, "POST", `/v1/sessions/${other.body.id}/runs`, {
						prompt: "Other work",
					})
					yield* until(Effect.succeed(asked), (texts) => texts.includes("Other work"))
					const queued = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${saved.body.id}/run_with_input`,
						{ input: { items: ["a"] } },
					)
					expect(queued.status, JSON.stringify(queued.body)).toBe(201)
					const sessionId = `sess_${saved.body.id}_${queued.body.run}_classify_0`
					const session = `/v1/sessions/${sessionId}`
					yield* until(call(apiFetch, "GET", session), ({ status }) => status === 200)
					const note = { prompt: "Note from Bob", actor: "bob", admission: "queue" }
					expect((yield* call(apiFetch, "POST", `${session}/runs`, note)).status).toBe(201)
					blocker.resolve()
					const finished = yield* until(
						Effect.forEach([other.body.id, sessionId], fireSessionAlarm, { discard: true }).pipe(
							Effect.andThen(
								call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`),
							),
						),
						({ body }) => body.status !== "queued" && body.status !== "running",
					)
					expect(finished.body).toMatchObject({ status: "succeeded", result: "1 done" })
					expect(asked).toEqual(["Other work", "Note from Bob", "Classify a."])
				}).pipe(Effect.ensuring(Effect.sync(() => blocker.resolve()))),
			// The running limit counts by the time the sessions report.
			Date.now,
			undefined,
			undefined,
			undefined,
			{
				respond: async (model, context) => {
					const text = extractLastUserText(context)
					asked.push(text)
					if (text === "Other work") {
						await blocker.promise
					}
					return makeAssistantReply(model, null, `Done: ${text}`, 4, 2)
				},
			},
		)
	},
)

it(
	"reads a new agent visit's reply separately from the previous visit's revision",
	{ timeout: 60_000 },
	() => {
		const judged: Array<string> = []
		const judge: typeof fetch = async (input, init) => {
			const { state } = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }))(
				await new Request(input, init).json(),
			)
			judged.push(state)
			return Response.json({
				answers: { ready: { type: "noul", noul: judged.length === 1 ? 0.05 : 0.97 } },
				usage: { input_tokens: 10 },
			})
		}
		let replies = 0
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const graph = {
						start: "draft",
						nodes: {
							draft: {
								type: "agent",
								criteria: {
									checks: [{ name: "ready", ask: "Is this draft ready?" }],
									max_attempts: 2,
								},
								then: { done: "check", error: null, needs_action: null, not_met: null },
							},
							check: {
								type: "if",
								cases: [
									{
										when: {
											all: [
												{
													value: "{{nodes.draft.output.text}}",
													op: "equals",
													to: "First visit revised",
												},
											],
										},
										then: "draft",
									},
								],
								else: "finish",
								repeat: { exit: "case_1", max_attempts: 2, exhausted: "finish" },
							},
							finish: { type: "end", result: "{{nodes.draft.output.text}}" },
						},
					} satisfies AutomationGraph
					const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...graph,
						name: "Repeat a reviewed agent",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write a draft."),
					})
					expect(saved.status, JSON.stringify(saved.body)).toBe(201)
					const queued = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${saved.body.id}/run`,
					)
					expect(queued.status).toBe(201)
					const finished = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`),
					)
					expect(finished.body, JSON.stringify({ judged, run: finished.body })).toMatchObject({
						status: "succeeded",
						result: "Second visit reply",
						steps: [
							{
								node: "draft",
								exit: "done",
								output: { text: "First visit revised" },
								criteria: [{ attempt: 1 }, { attempt: 2 }],
							},
							{ node: "check", exit: "case_1", repeat: { attempt: 1, exhausted: false } },
							{
								node: "draft",
								visit: 2,
								exit: "done",
								output: { text: "Second visit reply" },
								criteria: [{ attempt: 1 }],
							},
							{ node: "check", visit: 2, exit: "else" },
							{ node: "finish" },
						],
					})
					expect(judged).toEqual(["First draft", "First visit revised", "Second visit reply"])
				}),
			undefined,
			judge,
			undefined,
			undefined,
			{
				respond: async (model, context) => {
					replies += 1
					const output = extractLastUserText(context).startsWith("Revise your previous reply")
						? "First visit revised"
						: replies === 1
							? "First draft"
							: "Second visit reply"
					return makeAssistantReply(model, null, output, 4, 2)
				},
			},
		)
	},
)

it(
	"does not reuse the first turn's reply when an agent revision needs a tool result",
	{ timeout: 60_000 },
	() =>
		run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { environmentId } = yield* prerequisites(apiFetch)
					const agent = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Revision reviewer",
						model: "gpt-4o-mini",
						tools: [
							{
								type: "custom",
								name: "review_receipt",
								description: "Read the human review receipt.",
								input_schema: { type: "object", properties: {} },
							},
						],
					})
					expect(agent.status).toBe(201)
					const graph = {
						start: "draft",
						nodes: {
							draft: {
								type: "agent",
								custom_tools: "wait",
								criteria: {
									checks: [{ name: "verified", ask: "Is the report verified?" }],
									max_attempts: 2,
								},
								then: { done: "finish", needs_action: "review", error: null, not_met: null },
							},
							finish: { type: "end", result: "Verified" },
							review: { type: "end", result: "Waiting for review: {{nodes.draft.output.text}}" },
						},
					} satisfies AutomationGraph
					const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...graph,
						name: "Review during an agent revision",
						agent: agent.body.id,
						environment_id: environmentId,
						initial_events: message("Draft a verified report."),
					})
					expect(saved.status).toBe(201)
					const queued = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${saved.body.id}/run`,
					)
					expect(queued.status).toBe(201)
					const path = `/v1/automation_runs/${queued.body.id}`
					const completed = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
					expect(completed.status).toBe(200)
					expect(completed.body).toMatchObject({
						status: "succeeded",
						result: "Waiting for review: ",
						steps: [
							{
								node: "draft",
								exit: "needs_action",
								output: { text: "" },
								criteria: [{ attempt: 1, checks: { verified: { answer: "no" } } }],
							},
							{ node: "review" },
						],
					})
				}),
			undefined,
			async () =>
				Response.json({
					answers: { verified: { type: "noul", noul: 0.03 } },
					usage: { input_tokens: 10 },
				}),
			undefined,
			undefined,
			{
				mcpTools: [],
				respond: async (model, context) =>
					extractLastUserText(context).startsWith("Revise your previous reply")
						? {
								...makeAssistantReply(model, null, "", 2, 1),
								content: [
									{ type: "toolCall", id: "review", name: "review_receipt", arguments: {} },
								],
								stopReason: "toolUse",
							}
						: makeAssistantReply(model, null, "Unverified first draft.", 4, 2),
			},
		),
)

it("validates, stores, and clears polling configuration and runs poll deliveries", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const automation = {
				name: "Cursor polling",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Process the page."),
				start: "done",
				nodes: { done: { type: "end", result: "{{trigger.body.cursor}}" } },
			}
			const polling = {
				url: "https://poll.example.com/feed",
				every_seconds: 60,
				cursor_parameter: "offset",
			}
			expect(
				(yield* call(apiFetch, "POST", "/v1/automations", {
					...automation,
					polling: { ...polling, url: "https://127.0.0.1/feed" },
				})).status,
			).toBe(400)
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				...automation,
				polling,
			})
			expect(saved.status).toBe(201)
			expect(saved.body).toMatchObject({
				polling,
				triggers: { manual: true, polling: true, incoming: [] },
			})
			const executor = yield* AutomationRunExecutor
			const started = yield* executor.startRun({
				automation_id: AutomationId.make(saved.body.id),
				workspace_id: DEFAULT_WORKSPACE_ID,
				trigger_type: "poll",
				delivery: {
					source: "poll",
					body: JSON.stringify({ items: [{ id: "alpha + one" }], cursor: "alpha + one" }),
				},
			})
			expect(started.status).toBe("started")
			const first = yield* settledRuns(apiFetch, saved.body.id, 1)
			expect(first.body).toMatchObject({
				data: [{ status: "succeeded", trigger: { type: "poll" }, result: "alpha + one" }],
			})
			const filtered = yield* call(
				apiFetch,
				"GET",
				`/v1/automation_runs?automation_id=${saved.body.id}&trigger_type=poll`,
			)
			expect(filtered.status).toBe(200)
			expect(filtered.body).toMatchObject({
				data: [{ run: 1, trigger: { type: "poll" } }],
				next_page: null,
			})
			const path = `/v1/automations/${saved.body.id}`
			expect((yield* call(apiFetch, "POST", path, { polling: null })).status).toBe(200)
		}),
	))

it("admits a catalog polling recipe with a scoped Vault credential", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
				display_name: "Issue polls",
			})
			expect(vault.status).toBe(201)
			const credential = yield* call<{ id: string }>(
				apiFetch,
				"POST",
				`/v1/vaults/${vault.body.id}/credentials`,
				{
					auth: {
						type: "static_secret",
						token: "catalog-poll-fixture",
						scope: { match: "prefix", targets: ["https://api.github.com/repos/fixture/sample/"] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					},
				},
			)
			expect(credential.status).toBe(201)
			const automation = {
				name: "Issue updates",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Read changed issues."),
			}
			const polling = {
				kind: "catalog",
				source: "github",
				poll: "updated_issues",
				every_seconds: 60,
				inputs: { owner: "fixture", repo: "sample" },
				credential: { vault_id: vault.body.id, credential_id: credential.body.id },
			}
			for (const invalid of [
				{ ...polling, poll: "unknown" },
				{ ...polling, inputs: { repo: "sample" } },
				{ ...polling, inputs: { ...polling.inputs, other: "unexpected" } },
				{
					...polling,
					source: "gitlab",
					inputs: { project_id: "1" },
					settings: { host: "localhost" },
				},
			]) {
				expect(
					(yield* call(apiFetch, "POST", "/v1/automations", { ...automation, polling: invalid }))
						.status,
				).toBe(400)
			}
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				...automation,
				polling,
			})
			expect(saved.status).toBe(201)
			expect(saved.body).toMatchObject({ polling, triggers: { polling: true } })
			const path = `/v1/automations/${saved.body.id}`
			expect(
				(yield* call(apiFetch, "POST", path, { polling: { ...polling, poll: "unknown" } })).status,
			).toBe(400)
			expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ polling })
		}),
	))

it("refuses to save or publish a draft whose polling credential is no longer available", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
				display_name: "Polls",
			})
			const credentials = `/v1/vaults/${vault.body.id}/credentials`
			const credential = yield* call<{ id: string }>(apiFetch, "POST", credentials, {
				auth: {
					type: "static_secret",
					token: "draft-poll-fixture",
					scope: { match: "prefix", targets: ["https://api.example.com/"] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				},
			})
			expect(credential.status).toBe(201)
			const automation = {
				name: "Polled updates",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Read the changes."),
			}
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", automation)
			const draft = `/v1/automations/${saved.body.id}/draft`
			const definition = {
				...automation,
				polling: {
					url: "https://api.example.com/changes",
					every_seconds: 300,
					credential: { vault_id: vault.body.id, credential_id: credential.body.id },
				},
			}
			const save = (revision: number) =>
				call(apiFetch, "PUT", draft, { revision, base_revision: 1, definition })
			expect((yield* save(0)).status).toBe(200)
			expect(
				(yield* call(apiFetch, "POST", `${credentials}/${credential.body.id}/archive`)).status,
			).toBe(200)
			const refused = {
				status: 400,
				body: {
					error: {
						message: "Polling trigger: choose an available workspace vault credential.",
					},
				},
			}
			expect(yield* save(1)).toMatchObject(refused)
			expect(yield* call(apiFetch, "POST", `${draft}/publish`, { revision: 1 })).toMatchObject(
				refused,
			)
		}),
	))

it("validates one-time schedules and records scheduled runs", () => {
	let now = Date.parse(NOW)
	const at = new Date(now + 60_000).toISOString()
	const past = new Date(now - 60_000).toISOString()
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const automation = {
					name: "Once",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Finish."),
					start: "end",
					nodes: { end: { type: "end", result: "once" } },
				}
				const invalid = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					...automation,
					schedule: { type: "once", at: "2026-02-31T12:00:00Z" },
				})
				expect(invalid.status).toBe(400)
				const zoneless = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					...automation,
					schedule: { type: "once", at: "2027-01-05T14:00:00" },
				})
				expect(zoneless.status).toBe(400)
				expect(zoneless.body.error.message).toBe(
					"A one-time schedule's at must be a UTC time on a date that exists, such as 2027-01-05T14:00:00Z.",
				)
				const passed = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					...automation,
					schedule: { type: "once", at: past },
				})
				expect(passed.status).toBe(400)
				expect(passed.body.error.message).toBe(
					`A one-time schedule's at, ${past}, is in the past. Pick a later UTC time.`,
				)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					...automation,
					schedule: { type: "once", at },
				})
				expect(created.status).toBe(201)
				expect(created.body).toMatchObject({
					schedule: { type: "once", at },
					upcoming_runs_at: [at],
				})
				const executor = yield* AutomationRunExecutor
				const tick = fireScheduleTick(executor.startRun)
				const slot = {
					automationId: created.body.id,
					workspaceId: DEFAULT_WORKSPACE_ID,
					status: "active",
					scheduleJson: JSON.stringify({ type: "once", at: Date.parse(at) }),
					scheduledAt: Date.parse(at),
				} as const
				expect(yield* tick(slot)).toEqual({ type: "exhausted" })
				const runs = yield* settledRuns(apiFetch, created.body.id, 1)
				expect(runs.body).toMatchObject({
					data: [
						{
							status: "succeeded",
							result: "once",
							trigger: { type: "schedule", scheduled_at: at },
						},
					],
				})
				// The same slot delivered again starts nothing.
				expect(yield* tick(slot)).toEqual({ type: "exhausted" })
				expect(
					yield* executor.startRun({
						automation_id: AutomationId.make(created.body.id),
						workspace_id: DEFAULT_WORKSPACE_ID,
						trigger_type: "schedule",
						scheduled_at: Date.parse(at),
					}),
				).toEqual({ status: "duplicate", run_id: runs.body.data[0]?.id })
				expect(
					(yield* call(apiFetch, "GET", `/v1/automations/${created.body.id}`)).body,
				).toMatchObject({ run_count: 1 })
				const path = `/v1/automations/${created.body.id}`
				const movedBack = yield* call<ErrorBody>(apiFetch, "POST", path, {
					schedule: { type: "once", at: past },
				})
				expect(movedBack.status).toBe(400)
				expect(movedBack.body.error.message).toContain("is in the past")
				now += 120_000
				const resent = { name: "Once, renamed", schedule: { type: "once", at } }
				expect((yield* call(apiFetch, "POST", path, resent)).body).toMatchObject(resent)
			}),
		() => now,
	)
})

it("starts the run of a cron slot whose first start failed", () => {
	const at = "2026-01-05T13:00:00.000Z"
	const slot = Date.parse(at)
	let now = slot
	let offline = true
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Hourly",
					start: "end",
					nodes: { end: { type: "end", result: "hourly" } },
					schedule: { type: "cron", expression: "0 * * * *", timezone: "UTC" },
				})
				expect(created.status).toBe(201)
				const fire = fireScheduleTick((yield* AutomationRunExecutor).startRun)({
					automationId: created.body.id,
					workspaceId: DEFAULT_WORKSPACE_ID,
					status: "active",
					scheduleJson: JSON.stringify({
						type: "cron",
						expression: "0 * * * *",
						timezone: "UTC",
					}),
					scheduledAt: slot,
				})
				expect(yield* fire).toEqual({ type: "arm", dueAt: slot + 60_000, scheduledAt: slot })
				offline = false
				now = slot + 60_000
				const next = slot + 3_600_000
				expect(yield* fire).toEqual({ type: "arm", dueAt: next, scheduledAt: next })
				const runs = yield* settledRuns(apiFetch, created.body.id, 1)
				expect(runs.body.data).toMatchObject([
					{
						status: "succeeded",
						trigger: { type: "schedule", scheduled_at: at },
					},
				])
			}),
		() => now,
		undefined,
		undefined,
		undefined,
		{
			wrapAutomationClient: (client) => ({
				...client,
				forAutomation: (id) => {
					const automation = client.forAutomation(id)
					return {
						...automation,
						admitRun: (input) =>
							Effect.suspend(() =>
								offline ? Effect.die(new Error("Offline")) : automation.admitRun(input),
							),
					}
				},
			}),
		},
	)
})

it("unpauses with no body once a one-time run has started, whatever paused the automation", () => {
	let now = Date.parse(NOW)
	const at = new Date(now + 60_000).toISOString()
	const next = new Date(now + 180_000).toISOString()
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Once",
					start: "end",
					nodes: { end: { type: "end", result: "once" } },
					schedule: { type: "once", at },
				})
				const id = AutomationId.make(created.body.id)
				const path = `/v1/automations/${id}`
				now += 60_000
				const started = yield* (yield* AutomationRunExecutor).startRun({
					automation_id: id,
					workspace_id: DEFAULT_WORKSPACE_ID,
					trigger_type: "schedule",
					scheduled_at: Date.parse(at),
				})
				expect(started).toMatchObject({ status: "started" })
				yield* call(apiFetch, "POST", `${path}/pause`)
				expect(
					(yield* call<AutomationBody>(apiFetch, "POST", `${path}/unpause`)).body,
				).toMatchObject({ status: "active", pause_reason: null })
				yield* (yield* AutomationClient).forAutomation(id).setPauseReason(SCHEDULE_EXHAUSTED)
				expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({
					status: "paused",
					pause_reason: "schedule_exhausted",
				})
				expect(
					(yield* call<AutomationBody>(apiFetch, "POST", `${path}/unpause`)).body,
				).toMatchObject({ status: "active", pause_reason: null })

				yield* (yield* AutomationClient).forAutomation(id).setPauseReason(SCHEDULE_EXHAUSTED)
				const rescheduled = yield* call(apiFetch, "POST", path, {
					schedule: { type: "once", at: next },
				})
				expect(rescheduled.body).toMatchObject({ status: "paused", pause_reason: "manual" })
				now += 180_000
				const missed = yield* call<ErrorBody>(apiFetch, "POST", `${path}/unpause`)
				expect(missed.status).toBe(400)
				expect(missed.body.error.message).toContain(next)
			}),
		() => now,
	)
})

it("unpauses past a one-time run that came due only with a new schedule or none", () => {
	let now = Date.parse(NOW)
	const at = new Date(now + 60_000).toISOString()
	const later = new Date(now + 3_600_000).toISOString()
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Once",
					start: "end",
					nodes: { end: { type: "end", result: "once" } },
					schedule: { type: "once", at },
				})
				expect(created.status).toBe(201)
				const path = `/v1/automations/${created.body.id}`
				const unpause = (body?: unknown) =>
					call<AutomationBody & ErrorBody>(apiFetch, "POST", `${path}/unpause`, body)
				const pause = call(apiFetch, "POST", `${path}/pause`)
				yield* pause
				expect((yield* unpause()).body).toMatchObject({ status: "active", upcoming_runs_at: [at] })
				yield* pause
				now += 120_000

				const refused = yield* unpause()
				expect(refused.status).toBe(400)
				expect(refused.body.error.message).toBe(
					`A one-time schedule's at, ${at}, is in the past. Pick a later UTC time. Send schedule: null to unpause without one.`,
				)
				expect((yield* unpause({ schedule: { type: "once", at } })).status).toBe(400)
				expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ status: "paused" })
				expect((yield* unpause({ schedule: { type: "once", at: later } })).body).toMatchObject({
					status: "active",
					upcoming_runs_at: [later],
				})
				yield* pause
				now += 7_200_000
				const revisionOf = Effect.map(
					call<AutomationBody>(apiFetch, "GET", path),
					({ body }) => body.revision,
				)
				const publishRestored = Effect.fnUntraced(function* (revision: number, source: number) {
					expect(
						(yield* call(apiFetch, "POST", `${path}/draft/restore`, {
							revision,
							base_revision: yield* revisionOf,
							source_revision: source,
						})).status,
					).toBe(200)
					return yield* call<ErrorBody>(apiFetch, "POST", `${path}/draft/publish`, {
						revision: revision + 1,
					})
				})
				const second = yield* revisionOf
				yield* call(apiFetch, "POST", path, { name: "Once, renamed" })
				expect((yield* publishRestored(0, second)).status).toBe(200)

				expect((yield* unpause({ schedule: null })).body).toMatchObject({
					status: "active",
					schedule: null,
				})
				const live = yield* revisionOf
				const late = yield* publishRestored(2, second)
				expect(late.status).toBe(400)
				expect(late.body.error.message).toBe(
					`A one-time schedule's at, ${later}, is in the past. Pick a later UTC time. Save it in the draft, or save schedule: null, then publish.`,
				)
				expect(yield* revisionOf).toBe(live)
			}),
		() => now,
	)
})

it(
	"preserves the outcome and all steps when workflow history exceeds the inline event limit",
	{ timeout: 60_000 },
	() =>
		run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const collectors = Array.from(
						{ length: 7 },
						(_, index) =>
							[
								`collect_${index}`,
								{
									type: "each",
									items: "{{trigger.body.items}}",
									max_items: 8,
									concurrency: 4,
									do: { type: "http", method: "GET", url: `https://example.com/${index}` },
									then: { out: index === 6 ? "done" : `collect_${index + 1}`, error: null },
								} satisfies AutomationGraph["nodes"][string],
							] as const,
					)
					const nodes = {
						...Object.fromEntries(collectors),
						done: { type: "end", result: "All done" },
					} satisfies AutomationGraph["nodes"]
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Workflow with large results",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Collect"),
						start: "collect_0",
						nodes,
					})
					expect(created.status).toBe(201)
					const { id } = created.body
					const run = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${id}/run_with_input`,
						{ input: { items: Array.from({ length: 8 }, (_, index) => index) } },
					)
					expect(run.status).toBe(201)
					const detail = yield* call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${run.body.id}`)
					expect(detail.body, JSON.stringify(detail.body.error)).toMatchObject({
						status: "succeeded",
						result: "All done",
					})
					expect(detail.body.steps).toHaveLength(8)
					expect(JSON.stringify(detail.body.steps).length).toBeGreaterThan(100_000)
					expect((yield* settledRuns(apiFetch, id, 1)).body).toMatchObject({
						data: [{ steps: detail.body.steps, result: "All done" }],
					})
					expect((yield* call(apiFetch, "GET", `/v1/automations/${id}`)).body).toMatchObject({
						status: "active",
					})
				}),
			undefined,
			undefined,
			async () => Response.json({ text: "x".repeat(1800) }),
		),
)

it("names the items of a for each step that failed, without their contents", () =>
	run(
		(apiFetch) =>
			Effect.gen(function* () {
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Send each order",
					start: "send",
					nodes: {
						send: {
							type: "each",
							items: "{{trigger.body.items}}",
							do: { type: "http", method: "POST", url: "https://example.com/{{trigger.item}}" },
							then: { out: "done", error: null },
						},
						done: { type: "end" },
					},
				})
				expect(created.status).toBe(201)
				const errorOf = (items: ReadonlyArray<string>) =>
					Effect.gen(function* () {
						const queued = yield* call<RunBody>(
							apiFetch,
							"POST",
							`/v1/automations/${created.body.id}/run_with_input`,
							{ input: { items } },
						)
						const { body } = yield* readSettledRun(
							call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`),
						)
						expect(body.steps?.at(-1)?.error).toEqual(body.error)
						return body.error
					})
				const reason = "The server returned HTTP 401. The request was POST example.com."
				expect(yield* errorOf(["ok", "ok", "refused"])).toEqual({
					type: "http_status_refused",
					message: `Item 3 of 3: ${reason}`,
				})
				expect(yield* errorOf(["ok", "refused", "ok", "refused"])).toMatchObject({
					message: `2 of 4 items failed: 2, 4. Item 2: ${reason}`,
				})
				expect(yield* errorOf(Array.from({ length: 13 }, () => "refused"))).toMatchObject({
					message: `13 of 13 items failed: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 3 more. Item 1: ${reason}`,
				})
			}),
		undefined,
		undefined,
		async (input) =>
			new Response("{}", { status: new Request(input).url.endsWith("refused") ? 401 : 200 }),
	))

it("reruns a model-free workflow from its published start with the original delivery", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Workflow with a retained report",
				start: "old_end",
				nodes: { old_end: { type: "end", result: "Original" } },
			})
			expect(created.status).toBe(201)
			const path = `/v1/automations/${created.body.id}`
			const original = yield* call<RunBody>(apiFetch, "POST", `${path}/run_with_input`, {
				input: { title: "Quarterly report" },
			})
			expect(original.status).toBe(201)
			const changed = yield* call<AutomationBody>(apiFetch, "POST", path, {
				start: "new_end",
				nodes: { new_end: { type: "end", result: "{{trigger.body.title}}" } },
			})
			expect(changed.status).toBe(200)
			const replay = `/v1/automation_runs/${original.body.id}/rerun`
			const send = call<RunBody>(apiFetch, "POST", replay, undefined, {
				"idempotency-key": "rerun-retained-report",
			})
			const receipt = yield* send
			expect(receipt.status, JSON.stringify(receipt.body)).toBe(201)
			expect(yield* send).toEqual(receipt)
			const result = yield* readSettledRun(
				call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${receipt.body.id}`),
			)
			expect(result.body).toMatchObject({
				status: "succeeded",
				automation_revision: changed.body.revision,
				rerun_of: original.body.id,
				result: "Quarterly report",
				session_id: null,
				steps: [{ node: "new_end" }],
			})
			expect((yield* call(apiFetch, "POST", `${replay}?start=old_end`)).status).toBe(400)
			expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ run_count: 2 })
		}),
	))

it("reruns a workflow from its entry also when a later step is its only agent", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Review what is open",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Review"),
				start: "open",
				nodes: {
					open: {
						type: "if",
						cases: [
							{
								when: { all: [{ value: "{{trigger.body.open}}", op: "equals", to: "yes" }] },
								then: "agent",
							},
						],
						else: null,
					},
					agent: { type: "agent" },
				},
			})
			expect(created.status).toBe(201)
			const original = yield* call<RunBody>(
				apiFetch,
				"POST",
				`/v1/automations/${created.body.id}/run_with_input`,
				{ input: { open: "no" } },
			)
			const rerun = (query: string) =>
				Effect.gen(function* () {
					const queued = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automation_runs/${original.body.id}/rerun${query}`,
					)
					expect(queued.status).toBe(201)
					return yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`),
					)
				})
			expect((yield* rerun("")).body).toMatchObject({
				status: "skipped",
				session_id: null,
				steps: [{ node: "open" }],
			})
			expect((yield* rerun("?start=agent")).body).toMatchObject({
				status: "started",
				steps: [{ node: "agent" }],
			})
		}),
	))

it.each(["", "?start=old_end"])(
	"returns the same rerun receipt after an edit removes the original start node (%s)",
	(query) =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Editable workflow",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("End"),
					start: "old_end",
					nodes: { old_end: { type: "end", result: "Original" } },
				})
				const path = `/v1/automations/${created.body.id}`
				const original = yield* call<RunBody>(apiFetch, "POST", `${path}/run`)
				const pathToRerun = `/v1/automation_runs/${original.body.id}/rerun`
				const replay = pathToRerun + query
				const headers = { "idempotency-key": "retry-old-start" }
				const accepted = yield* call<RunBody>(apiFetch, "POST", replay, undefined, headers)
				expect(accepted.status).toBe(201)
				const changed = yield* call(apiFetch, "POST", path, {
					start: "new_end",
					nodes: { new_end: { type: "end" } },
				})
				expect(changed.status).toBe(200)
				expect(yield* call(apiFetch, "POST", replay, undefined, headers)).toEqual(accepted)
				expect(
					(yield* call<ErrorBody>(apiFetch, "POST", pathToRerun + "?start=old_end")).body.error,
				).toMatchObject({
					code: "automation_graph_unusable",
					message:
						"The published workflow has no step old_end. Send start with one of its steps: new_end.",
				})
				expect(
					yield* call(apiFetch, "POST", pathToRerun + "?start=new_end", undefined, headers),
				).toMatchObject({ status: 409, body: { error: { code: "idempotency_key_reused" } } })
				expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ run_count: 2 })
			}),
		),
)

it("retains a keyed run's original session after adding or removing a terminal agent", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const graph = { start: "finish", nodes: { finish: { type: "end" } } }
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Terminal agent",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("End"),
				...graph,
			})
			const path = `/v1/automations/${created.body.id}`
			const manual = call<RunBody>(apiFetch, "POST", path + "/run", undefined, {
				"idempotency-key": "manual",
			})
			const first = yield* manual
			expect(first).toMatchObject({ status: 201, body: { session_id: null } })
			expect(
				(yield* call(apiFetch, "POST", path, {
					start: "worker",
					nodes: { worker: { type: "agent" } },
				})).status,
			).toBe(200)
			expect(yield* manual).toEqual(first)
			const input = call<RunBody>(
				apiFetch,
				"POST",
				path + "/run_with_input",
				{ input: { title: "Report" } },
				{ "idempotency-key": "report" },
			)
			const second = yield* input
			expect(second).toMatchObject({ status: 201, body: { session_id: expect.any(String) } })
			expect((yield* call(apiFetch, "POST", path, graph)).status).toBe(200)
			expect(yield* input).toEqual(second)
			expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ run_count: 2 })
		}),
	))

it("checks input while a keyed run is saving its receipt", () => {
	const reached = Deferred.makeUnsafe<void>()
	const release = Deferred.makeUnsafe<void>()
	let delayed = false
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Delayed receipt",
					start: "finish",
					nodes: { finish: { type: "end", result: "{{trigger.body.title}}" } },
				})
				const path = `/v1/automations/${created.body.id}`
				const send = (title: string) =>
					call<RunBody>(
						apiFetch,
						"POST",
						path + "/run_with_input",
						{ input: { title } },
						{ "idempotency-key": "report" },
					)
				const first = yield* Effect.forkChild(send("A"))
				yield* Deferred.await(reached).pipe(Effect.timeout("5 seconds"), Effect.orDie)
				const conflict = yield* send("B")
				const retry = yield* send("A")
				yield* Deferred.succeed(release, undefined)
				const accepted = yield* Fiber.join(first)
				expect(accepted.status).toBe(201)
				expect(conflict).toMatchObject({
					status: 409,
					body: { error: { code: "idempotency_key_reused" } },
				})
				expect(retry).toEqual(accepted)
				expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ run_count: 1 })
			}),
		undefined,
		undefined,
		undefined,
		undefined,
		{
			wrapAutomationClient: (client) => ({
				...client,
				forAutomation: (id) => {
					const auto = client.forAutomation(id)
					return {
						...auto,
						setPollingCursor: (key, value) =>
							Effect.gen(function* () {
								if (!delayed && key.startsWith("$internal:run_idem:")) {
									delayed = true
									yield* Deferred.succeed(reached, undefined)
									yield* Deferred.await(release).pipe(Effect.timeout("5 seconds"), Effect.orDie)
								}
								yield* auto.setPollingCursor(key, value)
							}),
					}
				},
			}),
		},
	)
})

it("refuses to archive an agent or environment used only by a workflow node, with or without a version", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const defaults = yield* prerequisites(apiFetch)
			const node = yield* prerequisites(apiFetch)
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Node overrides",
				agent: defaults.agentId,
				environment_id: defaults.environmentId,
				initial_events: message("Run the pinned version"),
				start: "worker",
				nodes: {
					worker: {
						type: "agent",
						agent: { type: "agent", id: node.agentId, version: 1 },
						environment_id: node.environmentId,
					},
				},
			})
			expect(created.status).toBe(201)
			for (const archive of [
				`agents/${node.agentId}/archive?version=1`,
				`agents/${node.agentId}/archive`,
				`environments/${node.environmentId}/archive?version=1`,
				`environments/${node.environmentId}/archive`,
			]) {
				const result = yield* call<ErrorBody>(apiFetch, "POST", `/v1/${archive}`)
				expect(result.status).toBe(409)
				expect(result.body.error).toEqual({
					type: "conflict_error",
					message: `Automation ${created.body.id} still references this resource. Change or archive that Automation first.`,
					code: "automation_dependency_in_use",
					automation_id: created.body.id,
				})
			}
			const queued = yield* call<RunBody>(
				apiFetch,
				"POST",
				`/v1/automations/${created.body.id}/run`,
			)
			const result = yield* call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`)
			expect(result.body).toMatchObject({
				status: "started",
				agent: { id: node.agentId, version: 1 },
			})
		}),
	))

const memoryStore = (apiFetch: ApiFetch, name: string) =>
	Effect.map(
		call<{ readonly id: string }>(apiFetch, "POST", "/v1/memory_stores", { name }),
		({ body }) => body.id,
	)

const dropStore = (apiFetch: ApiFetch, id: string) =>
	call<ErrorBody>(apiFetch, "DELETE", `/v1/memory_stores/${id}`)
const archiveStore = (apiFetch: ApiFetch, id: string) =>
	call<ErrorBody>(apiFetch, "POST", `/v1/memory_stores/${id}/archive`)

const storeInUse = (automation_id: string) => ({
	status: 409,
	body: {
		error: {
			type: "conflict_error",
			message: `Automation ${automation_id} still references this resource. Change or archive that Automation first.`,
			code: "automation_dependency_in_use",
			automation_id,
		},
	},
})

const storeMount = (memory_store_id: string) => ({ type: "memory_store", memory_store_id })

const memoryStep = (memory_store_id: string) => ({
	type: "memory",
	action: "write",
	memory_store_id,
	path: "/notes.md",
	content: "Done",
	precondition: { type: "absent" },
})

it.each([
	["mounts for every run", (id: string) => ({ resources: [storeMount(id)] })],
	[
		"mounts in an agent step",
		(id: string) => ({
			start: "worker",
			nodes: { worker: { type: "agent", resources: [storeMount(id)] } },
		}),
	],
	[
		"writes in a step",
		(id: string) => ({
			start: "notes",
			nodes: { notes: { ...memoryStep(id), then: { out: null, error: null, conflict: null } } },
		}),
	],
	[
		"writes once for each item",
		(id: string) => ({
			start: "notes",
			nodes: {
				notes: {
					type: "each",
					items: "{{trigger.body.items}}",
					do: memoryStep(id),
					then: { out: null, error: null },
				},
			},
		}),
	],
] as const)("keeps a memory store that a live automation %s", (_, uses) =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const id = yield* memoryStore(apiFetch, "Notes")
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Keeps notes",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Go"),
				...uses(id),
			})
			expect(created).toMatchObject({ status: 201 })
			const path = `/v1/automations/${created.body.id}`
			const expectRefused = Effect.gen(function* () {
				expect(yield* dropStore(apiFetch, id)).toMatchObject(storeInUse(created.body.id))
				expect(yield* archiveStore(apiFetch, id)).toMatchObject(storeInUse(created.body.id))
				expect(yield* call(apiFetch, "GET", `/v1/memory_stores/${id}`)).toMatchObject({
					status: 200,
					body: { archived_at: null },
				})
			})
			yield* expectRefused
			expect((yield* call(apiFetch, "POST", `${path}/pause`)).status).toBe(200)
			yield* expectRefused
			expect((yield* call(apiFetch, "POST", `${path}/archive`)).status).toBe(200)
			expect((yield* archiveStore(apiFetch, id)).status).toBe(200)
			expect((yield* dropStore(apiFetch, id)).status).toBe(200)
		}),
	),
)

it("archives a memory store that automations only read, and keeps it from deletion", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const id = yield* memoryStore(apiFetch, "Guide")
			yield* call(apiFetch, "POST", `/v1/memory_stores/${id}/memories`, {
				path: "/notes.md",
				content: "Be brief",
			})
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Reads the guide",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Go"),
				start: "guide",
				nodes: {
					guide: {
						type: "memory",
						action: "read",
						memory_store_id: id,
						path: "/notes.md",
						then: { out: null, error: null, missing: null },
					},
				},
			})
			expect(created).toMatchObject({ status: 201 })
			expect((yield* archiveStore(apiFetch, id)).status).toBe(200)
			expect(yield* dropStore(apiFetch, id)).toMatchObject(storeInUse(created.body.id))
			const path = `/v1/automations/${created.body.id}`
			const ran = yield* call<RunBody>(apiFetch, "POST", `${path}/run`)
			const result = yield* call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${ran.body.id}`)
			expect(result.body.status).not.toBe("failed")
			expect(
				(yield* call(apiFetch, "POST", path, {
					start: "over",
					nodes: { over: { type: "end" } },
				})).status,
			).toBe(200)
			expect((yield* dropStore(apiFetch, id)).status).toBe(200)
		}),
	))

it("refuses an automation whose memory store is deleted while it is saved", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const tenants = yield* TenantClient
			const racing = (before: Effect.Effect<unknown>) =>
				Effect.map(
					makeApiHandler.pipe(
						Effect.provideService(TenantClient, {
							...tenants,
							forTenant: (workspace) => {
								const tenant = tenants.forTenant(workspace)
								return {
									...tenant,
									archiveMemoryStoreV2: (input) =>
										Effect.andThen(before, tenant.archiveMemoryStoreV2(input)),
								}
							},
						}),
					),
					({ fetch }) => fetch,
				)
			const id = yield* memoryStore(apiFetch, "Raced")
			yield* call(apiFetch, "POST", `/v1/memory_stores/${id}/memories`, {
				path: "/notes.md",
				content: "Keep me",
			})
			const saved: Array<string> = []
			const save = Effect.map(
				call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Saved meanwhile",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Go"),
					resources: [storeMount(id)],
				}),
				({ body }) => saved.push(body.id),
			)
			const refused = yield* dropStore(yield* racing(save), id)
			expect(refused).toMatchObject(storeInUse(saved[0] ?? "none"))
			expect(
				(yield* (yield* RepoClient).forLineage(`mem:${id}`).listRefs()).length,
			).toBeGreaterThan(0)
			expect(
				yield* (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID).claimAutomationResourceRefs({
					automation_id: "auto_late",
					workspace_id: DEFAULT_WORKSPACE_ID,
					agent_ids: [],
					environment_ids: [],
					memory_stores: [{ id: "memstore_gone", read_only: false, saved: false }],
				}),
			).toEqual({ status: "memory_store_not_found", id: "memstore_gone" })
		}),
	))

it("finishes the deletion of a memory store when an automation that reads it is saved midway", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const tenants = yield* TenantClient
			const id = yield* memoryStore(apiFetch, "Read late")
			yield* call(apiFetch, "POST", `/v1/memory_stores/${id}/memories`, {
				path: "/notes.md",
				content: "Old",
			})
			const saved: Array<number> = []
			const save = Effect.map(
				call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Reads late",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Go"),
					start: "guide",
					nodes: {
						guide: {
							type: "memory",
							action: "read",
							memory_store_id: id,
							path: "/notes.md",
							then: { out: null, error: null, missing: null },
						},
					},
				}),
				({ status }) => saved.push(status),
			)
			const { fetch } = yield* makeApiHandler.pipe(
				Effect.provideService(TenantClient, {
					...tenants,
					forTenant: (workspace) => {
						const tenant = tenants.forTenant(workspace)
						return {
							...tenant,
							deleteMemoryStoreV2: (store) =>
								Effect.andThen(Effect.orDie(save), tenant.deleteMemoryStoreV2(store)),
						}
					},
				}),
			)
			const dropped = yield* dropStore(fetch, id)
			expect(saved).toEqual([201])
			expect(dropped.status, JSON.stringify(dropped.body)).toBe(200)
			expect((yield* call(apiFetch, "GET", `/v1/memory_stores/${id}`)).status).toBe(404)
			expect(yield* (yield* RepoClient).forLineage(`mem:${id}`).listRefs()).toEqual([])
		}),
	))

it("renames an automation whose memory store was deleted before stores were kept", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const id = yield* memoryStore(apiFetch, "Gone")
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Older",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Go"),
				resources: [storeMount(id)],
			})
			yield* (yield* TenantClient)
				.forTenant(DEFAULT_WORKSPACE_ID)
				.deleteMemoryStorePage(DEFAULT_WORKSPACE_ID, null, 10)
			const path = `/v1/automations/${created.body.id}`
			expect((yield* call(apiFetch, "POST", path, { name: "Newer" })).status).toBe(200)
			expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ name: "Newer" })
		}),
	))

const batchStep = {
	type: "batch",
	items: "[1,2]",
	prompt: "Handle the item",
	then: { out: null, error: null },
}

it.each([
	["its default", () => ({})],
	[
		"an agent step",
		(environment_id: string) => ({
			start: "worker",
			nodes: { worker: { type: "agent", environment_id } },
		}),
	],
	[
		"a batch step",
		(environment_id: string) => ({
			start: "worker",
			nodes: { worker: { ...batchStep, environment_id } },
		}),
	],
] as const)(
	"still edits an automation when the environment of %s is already deleted",
	(place, uses) =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const gone = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Older",
					agent: agentId,
					environment_id: place === "its default" ? gone.environmentId : environmentId,
					initial_events: message("Go"),
					...uses(gone.environmentId),
				})
				expect(created.status).toBe(201)
				// An earlier release deleted an Environment without asking which Automations use it.
				const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
				yield* tenant.clearAutomationResourceRefs(created.body.id)
				expect(yield* tenant.deleteEnvironmentV2(gone.environmentId)).toMatchObject({
					status: "deleted",
				})

				const path = `/v1/automations/${created.body.id}`
				const renamed = yield* call<AutomationBody>(apiFetch, "POST", path, { name: "Newer" })
				expect([renamed.status, renamed.body.name]).toEqual([200, "Newer"])
				const other = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Other",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Go"),
				})
				const named =
					place === "its default"
						? { environment_id: gone.environmentId }
						: uses(gone.environmentId)
				expect(
					(yield* call(apiFetch, "POST", `/v1/automations/${other.body.id}`, named)).status,
				).toBe(404)
			}),
		),
)

it("archives an agent and environment claimed only by an archived automation", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
			const claimed = yield* tenant.claimAutomationResourceRefs({
				automation_id: "auto_archived",
				workspace_id: DEFAULT_WORKSPACE_ID,
				agent_ids: [agentId],
				environment_ids: [environmentId],
			})
			expect(claimed.status).toBe("ok")
			yield* tenant.recordListingRows(
				[
					makeAutomationListingRow({
						id: "auto_archived",
						name: "Archived",
						workspace_id: DEFAULT_WORKSPACE_ID,
						created_at: 0,
						revision: 1,
						agent_id: agentId,
						status: ARCHIVED,
					}),
				],
				[],
			)
			for (const target of [`agents/${agentId}`, `environments/${environmentId}`]) {
				expect((yield* call(apiFetch, "POST", `/v1/${target}/archive`)).status).toBe(200)
			}
		}),
	))

it("frees an agent and environment claimed by automations that were never saved", () => {
	const asked: Array<string> = []
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const deleted = yield* prerequisites(apiFetch)
				const unclaimed = yield* prerequisites(apiFetch)
				const tenant = (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID)
				for (const automation_id of ["auto_unsaved_a", "auto_unsaved_b"]) {
					yield* tenant.claimAutomationResourceRefs({
						automation_id,
						workspace_id: DEFAULT_WORKSPACE_ID,
						agent_ids: [agentId],
						environment_ids: [environmentId],
					})
				}
				yield* tenant.claimAutomationResourceRefs({
					automation_id: "auto_unsaved_c",
					workspace_id: DEFAULT_WORKSPACE_ID,
					agent_ids: [],
					environment_ids: [deleted.environmentId],
				})
				for (const [method, path] of [
					["POST", `/v1/agents/${unclaimed.agentId}/archive`],
					["POST", `/v1/environments/${unclaimed.environmentId}/archive`],
				] as const) {
					expect((yield* call(apiFetch, method, path)).status).toBe(200)
				}
				expect(asked).toEqual([])
				for (const [method, path] of [
					["POST", `/v1/agents/${agentId}/archive`],
					["POST", `/v1/environments/${environmentId}/archive`],
					["DELETE", `/v1/environments/${deleted.environmentId}`],
				] as const) {
					expect((yield* call(apiFetch, method, path)).status).toBe(200)
				}
				expect(asked).toEqual(["auto_unsaved_a", "auto_unsaved_b", "auto_unsaved_c"])
			}),
		undefined,
		undefined,
		undefined,
		undefined,
		{
			wrapAutomationClient: (client) => ({
				...client,
				forAutomation: (id) => {
					const automation = client.forAutomation(id)
					return {
						...automation,
						releaseUnsavedClaim: (input) =>
							Effect.suspend(() => {
								asked.push(id)
								return automation.releaseUnsavedClaim(input)
							}),
					}
				},
			}),
		},
	)
})

it.each([
	["fails", Effect.die(new Error("Automation object offline"))],
	["is late", Effect.never],
] as const)(
	"keeps an archive refused when the claiming automation's answer %s",
	{ timeout: 20_000 },
	(_, answer) =>
		run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId } = yield* prerequisites(apiFetch)
					yield* (yield* TenantClient).forTenant(DEFAULT_WORKSPACE_ID).claimAutomationResourceRefs({
						automation_id: "auto_silent",
						workspace_id: DEFAULT_WORKSPACE_ID,
						agent_ids: [agentId],
						environment_ids: [],
					})
					const refused = yield* call<ErrorBody>(apiFetch, "POST", `/v1/agents/${agentId}/archive`)
					expect(refused.status).toBe(409)
					expect(refused.body.error).toMatchObject({
						code: "automation_dependency_in_use",
						automation_id: "auto_silent",
					})
				}),
			undefined,
			undefined,
			undefined,
			undefined,
			{
				wrapAutomationClient: (client) => ({
					...client,
					forAutomation: (id) => ({
						...client.forAutomation(id),
						releaseUnsavedClaim: () => answer,
					}),
				}),
			},
		),
)

interface TokenBudget {
	readonly id: string
	readonly spent_units: number
}

const tokenBudget = (hard_limit: number) => ({
	name: "Token cap",
	scope_kind: "workspace",
	metric: "total_tokens",
	window_kind: "lifetime",
	soft_limit: 0,
	hard_limit,
	action: "block",
})

it(
	"counts a previewed decision once and asks none past a spent budget",
	{ timeout: 30_000 },
	() => {
		let asked = 0
		const judge: typeof fetch = async () => {
			asked += 1
			return Response.json({
				answers: { answer: { type: "noul", noul: 0.93 } },
				usage: { input_tokens: 10 },
			})
		}
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const budget = yield* call<TokenBudget>(apiFetch, "POST", "/v1/budgets", tokenBudget(10))
					expect(budget.status).toBe(201)
					const preview = () =>
						call(apiFetch, "POST", "/v1/automations/test", {
							start: "gate",
							nodes: {
								gate: {
									type: "decide",
									input: "{{trigger.body.item}}",
									question: { type: "yes_no", ask: "Keep this?" },
									then: { yes: "done", no: null, unsure: null },
								},
								done: { type: "end", result: "Kept" },
							},
							trigger: { body: { item: "keep" } },
						})
					expect((yield* preview()).body).toMatchObject({ verdict: "completed", result: "Kept" })
					const spent = yield* call<TokenBudget>(apiFetch, "GET", `/v1/budgets/${budget.body.id}`)
					expect(spent.body.spent_units).toBe(10)

					const refused = yield* preview()
					expect(refused.status).toBe(200)
					expect(refused.body).toMatchObject({ error: { type: "budget_reached" } })
					expect(asked).toBe(1)
				}),
			undefined,
			judge,
		)
	},
)

it(
	"calibrates labelled decisions from saved predictions and replays them after a question edit",
	{ timeout: 60_000 },
	() => {
		const requests: Array<string> = []
		let failing: string | undefined
		let losing = false
		const judge: typeof fetch = async (input, init) => {
			const body = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }))(
				await new Request(input, init).json(),
			)
			requests.push(body.state)
			if (body.state === failing) {
				return Response.json({ answers: {}, usage: { input_tokens: 10 } })
			}
			return Response.json({
				answers: { answer: { type: "noul", noul: body.state === "keep" ? 0.93 : 0.58 } },
				usage: { input_tokens: 10 },
			})
		}
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const graph = {
						start: "gate",
						nodes: {
							gate: {
								type: "decide",
								input: "{{trigger.body.item}}",
								question: { type: "yes_no", ask: "Keep this?" },
								then: { yes: "done", no: null, unsure: null },
							},
							done: { type: "end" },
						},
					} satisfies AutomationGraph
					const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...graph,
						name: "Calibrate",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Review."),
					})
					expect(saved.status).toBe(201)
					const path = `/v1/automations/${saved.body.id}`
					const runPaths: Array<string> = []
					for (const [item, expected_exit] of [
						["keep", "yes"],
						["discard", "no"],
					]) {
						const queued = yield* call<RunBody>(apiFetch, "POST", `${path}/run_with_input`, {
							input: { item },
						})
						const runPath = `/v1/automation_runs/${queued.body.id}`
						runPaths.push(runPath)
						const label = yield* call(apiFetch, "POST", `${runPath}/steps/gate/feedback`, {
							expected_exit,
						})
						expect(label.status).toBe(200)
					}
					const route = `${path}/nodes/gate/calibration`
					const calibrated = yield* call(apiFetch, "GET", route)
					expect(calibrated.body).toMatchObject({ samples: 2, ignored: 0, suggested_sure_at: 0.7 })
					expect(calibrated.body).toHaveProperty("candidates")
					expect(requests).toEqual(["keep", "discard"])
					const askInstead = (ask: string) =>
						Effect.gen(function* () {
							const updated = yield* call(apiFetch, "POST", path, {
								start: graph.start,
								nodes: {
									...graph.nodes,
									gate: { ...graph.nodes.gate, question: { type: "yes_no", ask } },
								},
							})
							expect(updated.status).toBe(200)
						})
					yield* askInstead("Does this meet the revised criteria?")
					const budget = yield* call<TokenBudget>(
						apiFetch,
						"POST",
						"/v1/budgets",
						tokenBudget(1_000_000),
					)
					expect(budget.status).toBe(201)
					const budgetPath = `/v1/budgets/${budget.body.id}`
					const spent = () => call<TokenBudget>(apiFetch, "GET", budgetPath)
					const before = (yield* spent()).body.spent_units
					const replay = yield* call(apiFetch, "GET", route)
					expect(replay.body).toEqual(calibrated.body)
					expect(requests.slice(2).toSorted()).toEqual(["discard", "keep"])
					expect((yield* spent()).body.spent_units).toBe(before + 20)

					// The answers are kept, also for a question that was changed and then changed back.
					expect((yield* call(apiFetch, "GET", route)).body).toEqual(calibrated.body)
					expect(requests).toHaveLength(4)

					yield* askInstead("Is this worth keeping?")
					const capped = yield* call(apiFetch, "POST", budgetPath, {
						hard_limit: 1,
						confirm: true,
						reason: "Stop new calibration requests",
					})
					expect(capped.status).toBe(200)
					const refused = yield* call<ErrorBody>(apiFetch, "GET", route)
					expect(refused.status).toBe(429)
					expect(refused.body.error.message).toContain("budget")
					expect(requests).toHaveLength(4)
					const raised = yield* call(apiFetch, "POST", budgetPath, { hard_limit: 1_000_000 })
					expect(raised.status).toBe(200)

					const send = Effect.runPromiseWith(yield* Effect.context<never>())
					const sdk = new Checkfu({
						baseURL: "http://localhost",
						apiKey: TEST_API_KEY,
						fetch: (input, init) => {
							const { method, url, headers } = new Request(input, init)
							return send(
								sendRequest(apiFetch, {
									method,
									path: new URL(url).pathname,
									headers: Object.fromEntries(headers),
								}),
							)
						},
					})
					// The SDK repeats a failed read, but not one that may have paid for an answer.
					const failsOnce = (status: number) =>
						Effect.promise(() =>
							expect(sdk.automations.calibration(saved.body.id, "gate")).rejects.toMatchObject({
								status,
							}),
						)
					failing = "keep"
					yield* failsOnce(503)
					failing = undefined
					expect(requests.splice(4).toSorted()).toEqual(["discard", "keep"])
					expect((yield* call(apiFetch, "GET", route)).body).toEqual(calibrated.body)
					expect(requests.splice(4)).toEqual(["keep"])
					yield* askInstead("Would you keep this?")
					losing = true
					yield* failsOnce(500)
					losing = false
					expect(requests.splice(4).toSorted()).toEqual(["discard", "keep"])
					yield* askInstead("Does this meet the revised criteria?")
					expect((yield* call(apiFetch, "GET", route)).body).toEqual(calibrated.body)
					expect(requests).toHaveLength(4)

					const automation = (yield* AutomationClient).forAutomation(saved.body.id)
					const answers = automation.getDecisionFeedback(`answers:${saved.body.id}:gate`)
					const runsAnswered = Effect.map(answers, (raw) =>
						Object.values(parseDecisionAnswers(raw).questions).map((runs) => Object.keys(runs)),
					)
					expect(yield* runsAnswered).toEqual([
						["1", "2"],
						["1", "2"],
					])
					const [first, second] = runPaths
					const detail = yield* call(apiFetch, "GET", first!)
					const firstDelivery = `${first}/delivery`
					expect((yield* call(apiFetch, "GET", firstDelivery)).body).toMatchObject({
						body: { item: "keep" },
					})
					for (let attempt = 0; attempt < 2; attempt++) {
						expect(yield* call(apiFetch, "DELETE", firstDelivery)).toEqual({
							status: 200,
							body: { deleted: true },
						})
					}
					expect(yield* runsAnswered).toEqual([["2"], ["2"]])
					// One that was still being asked for when the delivery was deleted
					yield* automation.recordDecisionAnswers(`${saved.body.id}:gate`, "late", {
						1: { yes: 0.9 },
					})
					expect((yield* runsAnswered).flat()).not.toContain("1")
					expect((yield* call(apiFetch, "GET", firstDelivery)).status).toBe(404)
					expect(yield* call(apiFetch, "GET", first!)).toEqual(detail)
					expect((yield* call(apiFetch, "GET", `${second}/delivery`)).body).toMatchObject({
						body: { item: "discard" },
					})
					expect((yield* call(apiFetch, "POST", `${first}/rerun`)).status).toBe(409)
					expect(
						(yield* call(apiFetch, "POST", `${first}/steps/gate/feedback`, {
							expected_exit: "yes",
						})).status,
					).toBe(409)
					expect((yield* call(apiFetch, "GET", route)).body).toMatchObject({
						samples: 1,
						ignored: 1,
					})
					expect(requests).toHaveLength(4)
					const firstRunId = first!.slice("/v1/automation_runs/".length)
					const firstRunDetails = yield* (yield* AutomationClient).forRun(firstRunId).getDetails()
					expect(firstRunDetails).toMatchObject({ delivery_erased: true, delivery_body: null })
					const reportPage = yield* call<{ data: ReadonlyArray<RunBody> }>(
						apiFetch,
						"GET",
						`${path}/runs?order=asc`,
					)
					expect(reportPage.status).toBe(200)
					expect(reportPage.body.data.map(({ run }) => run)).toEqual([1, 2])
					const clear = yield* sendRequest(apiFetch, {
						method: "DELETE",
						path: `${path}/nodes/gate/feedback`,
						headers: AUTH_HEADERS,
					})
					expect(clear.status).toBe(200)
					expect(yield* answers).toBeNull()
					expect((yield* call(apiFetch, "GET", route)).body).toMatchObject({
						samples: 0,
						suggested_sure_at: null,
					})
				}),
			undefined,
			judge,
			undefined,
			undefined,
			{
				wrapAutomationClient: (client) => ({
					...client,
					forAutomation: (id) => {
						const automation = client.forAutomation(id)
						return {
							...automation,
							recordDecisionAnswers: (...answers) =>
								losing
									? Effect.die(new Error("Automation object offline"))
									: automation.recordDecisionAnswers(...answers),
						}
					},
				}),
			},
		)
	},
)

it(
	"asks the decision model for a calibration only for callers with automations:write in a working workspace",
	{ timeout: 60_000 },
	() => {
		const requests: Array<string> = []
		const judge: typeof fetch = async (input, init) => {
			const { state } = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }))(
				await new Request(input, init).json(),
			)
			requests.push(state)
			return Response.json({
				answers: { answer: { type: "noul", noul: state === "keep" ? 0.93 : 0.58 } },
				usage: { input_tokens: 10 },
			})
		}
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const created = yield* call<{ id: string }>(apiFetch, "POST", "/v1/workspaces", {
						name: "Calibrations",
					})
					expect(created.status).toBe(201)
					const workspace = `/v1/workspaces/${created.body.id}`
					const inside = <A>(method: string, path: string, body?: unknown) =>
						call<A>(apiFetch, method, path, body, { "x-checkfu-workspace": created.body.id })
					const agent = yield* inside<{ id: string }>("POST", "/v1/agents", {
						name: "Reporter",
						model: "gpt-4o-mini",
					})
					const environment = yield* inside<{ id: string }>("POST", "/v1/environments", {
						name: "Cloud",
					})
					const asking = (ask: string) => ({
						start: "gate",
						nodes: {
							gate: {
								type: "decide",
								input: "{{trigger.body.item}}",
								question: { type: "yes_no", ask },
								then: { yes: "done", no: null, unsure: null },
							},
							done: { type: "end" },
						},
					})
					const saved = yield* inside<AutomationBody>("POST", "/v1/automations", {
						...asking("Keep this?"),
						name: "Calibrate",
						agent: agent.body.id,
						environment_id: environment.body.id,
						initial_events: message("Review."),
					})
					expect(saved.status).toBe(201)
					const path = `/v1/automations/${saved.body.id}`
					const route = `${path}/nodes/gate/calibration`
					const label = (item: string, expected_exit: string) =>
						Effect.gen(function* () {
							const queued = yield* inside<RunBody>("POST", `${path}/run_with_input`, {
								input: { item },
							})
							const labelled = yield* inside(
								"POST",
								`/v1/automation_runs/${queued.body.id}/steps/gate/feedback`,
								{ expected_exit },
							)
							expect(labelled.status).toBe(200)
						})
					yield* label("keep", "yes")
					yield* label("discard", "no")
					// The runs saved answers to the first question. A changed one has none.
					const changeQuestion = (ask: string) =>
						Effect.gen(function* () {
							expect((yield* inside("POST", path, asking(ask))).status).toBe(200)
							requests.length = 0
						})
					yield* changeQuestion("Is this worth keeping?")

					const keyOf = (fields: {
						readonly member_id?: string
						readonly scopes?: ReadonlyArray<string>
					}) =>
						Effect.gen(function* () {
							const key = yield* call<{ secret: string }>(apiFetch, "POST", "/v1/api_keys", {
								name: "Reader",
								workspace_id: created.body.id,
								...fields,
							})
							expect(key.status).toBe(201)
							return { authorization: `Bearer ${key.body.secret}` }
						})
					const memberKey = (role: string) =>
						Effect.gen(function* () {
							const member = yield* call<{ id: string }>(apiFetch, "POST", `${workspace}/members`, {
								identifier: `${role}@example.com`,
								display_name: role,
								role,
							})
							expect(member.status).toBe(201)
							return yield* keyOf({ member_id: member.body.id })
						})
					const viewer = yield* memberKey("viewer")
					const member = yield* memberKey("member")
					const readOnlyKey = yield* keyOf({ scopes: ["automations:read"] })
					const read = (headers: Record<string, string>) =>
						call<ErrorBody>(apiFetch, "GET", route, undefined, headers)
					const operator = { "x-checkfu-workspace": created.body.id }
					const refusesToAsk = (headers: Record<string, string>, reason: string) =>
						Effect.gen(function* () {
							const refused = yield* read(headers)
							expect(refused.status).toBe(403)
							expect(refused.body.error.message).toBe(
								`Asking the decision model again needs automations:write; saved answers can be read with automations:read. A workspace member, admin or owner, or an API key with automations:write, can ask. ${reason}`,
							)
						})
					const viewerReason = "Your role in this workspace is viewer, which does not allow it."
					yield* refusesToAsk(viewer, viewerReason)
					yield* refusesToAsk(readOnlyKey, "The API key was made without it.")

					const session = yield* inside<{ id: string }>("POST", "/v1/sessions", {
						agent: agent.body.id,
						environment_id: environment.body.id,
					})
					expect(session.status).toBe(201)
					const minted = yield* inside<{ token: string }>(
						"POST",
						`/v1/sessions/${session.body.id}/token`,
						{ scopes: ["events:read"] },
					)
					expect(minted.status).toBe(201)
					const sessionToken = { authorization: `Bearer ${minted.body.token}` }
					expect((yield* read(sessionToken)).status).toBe(403)
					expect(requests).toEqual([])

					const admission = (new_work: string) =>
						Effect.gen(function* () {
							const set = yield* call(apiFetch, "POST", workspace, { admission: { new_work } })
							expect(set.status).toBe(200)
						})
					const move = (action: "archive" | "restore") =>
						Effect.gen(function* () {
							expect((yield* call(apiFetch, "POST", `${workspace}/${action}`)).status).toBe(200)
						})
					yield* admission("paused")
					expect(yield* read(operator)).toMatchObject({
						status: 409,
						body: { error: { code: "workspace_paused" } },
					})
					yield* admission("allowed")
					yield* move("archive")
					expect(yield* read(operator)).toMatchObject({
						status: 409,
						body: { error: { code: "resource_archived" } },
					})
					yield* move("restore")
					expect(requests).toEqual([])

					const calibrated = yield* read(member)
					expect(calibrated).toMatchObject({ status: 200, body: { samples: 2, ignored: 0 } })
					expect(requests.toSorted()).toEqual(["discard", "keep"])
					yield* admission("paused")
					expect(yield* read(viewer)).toEqual(calibrated)
					yield* admission("allowed")
					yield* move("archive")
					expect(yield* read(operator)).toEqual(calibrated)
					yield* move("restore")
					expect(yield* read(readOnlyKey)).toEqual(calibrated)
					expect(requests).toHaveLength(2)

					yield* label("keep", "yes")
					expect((yield* read(viewer)).body).toMatchObject({ samples: 3 })
					yield* changeQuestion("Should this stay?")
					yield* refusesToAsk(viewer, viewerReason)
					expect(requests).toEqual([])
				}),
			undefined,
			judge,
		)
	},
)

it(
	"reads a kept answer by the option it was given for when the options change places",
	{ timeout: 30_000 },
	() => {
		let asked = 0
		const judge: typeof fetch = async () => {
			asked += 1
			return Response.json({
				answers: { answer: { type: "choice", probabilities: { keep: 0.93, drop: 0.07 } } },
				usage: { input_tokens: 10 },
			})
		}
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const workflow = (ask: string, options: Record<string, string>, sure_at: number) => ({
						name: "Sort",
						start: "gate",
						nodes: {
							gate: {
								type: "decide",
								input: "{{trigger.body.item}}",
								question: { type: "choose", ask, options, sure_at },
								then: { keep: null, drop: null, unsure: null },
							},
						},
					})
					const options = { keep: "Keep it", drop: "Drop it" }
					const saved = yield* call<AutomationBody>(
						apiFetch,
						"POST",
						"/v1/automations",
						workflow("Which?", options, 0.7),
					)
					expect(saved.status).toBe(201)
					const path = `/v1/automations/${saved.body.id}`
					const queued = yield* call<RunBody>(apiFetch, "POST", `${path}/run_with_input`, {
						input: { item: "a" },
					})
					const label = yield* call(
						apiFetch,
						"POST",
						`/v1/automation_runs/${queued.body.id}/steps/gate/feedback`,
						{ expected_exit: "keep" },
					)
					expect(label.status).toBe(200)
					const calibrateWith = (order: Record<string, string>, sure_at: number) =>
						Effect.gen(function* () {
							const updated = yield* call(
								apiFetch,
								"POST",
								path,
								workflow("Which one?", order, sure_at),
							)
							expect(updated.status).toBe(200)
							return yield* call<{ candidates: ReadonlyArray<unknown> }>(
								apiFetch,
								"GET",
								`${path}/nodes/gate/calibration`,
							)
						})
					const first = yield* calibrateWith(options, 0.7)
					expect(first.body.candidates).toContainEqual(
						expect.objectContaining({ sure_at: 0.7, accuracy: 1 }),
					)
					const swapped = yield* calibrateWith({ drop: "Drop it", keep: "Keep it" }, 0.8)
					expect(swapped.body.candidates).toEqual(first.body.candidates)
					expect(asked).toBe(2)
				}),
			undefined,
			judge,
		)
	},
)

it(
	"keeps a Workflow's creation time stable from firing through delayed approval and history",
	{ timeout: 45_000 },
	() => {
		let now = Date.parse(NOW)
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Approve a report later",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Review the report."),
						start: "review",
						nodes: {
							review: {
								type: "approve",
								message: "Publish the report?",
								timeout: 120,
								then: { approved: "done", declined: null, timed_out: null },
							},
							done: { type: "end", result: "Published" },
						},
					})
					expect(created.status).toBe(201)
					const endpoint = `/v1/automations/${created.body.id}`
					const accepted = yield* call<RunBody>(apiFetch, "POST", `${endpoint}/run`)
					expect(accepted.status).toBe(201)
					const path = `/v1/automation_runs/${accepted.body.id}`
					const waiting = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
					expect(waiting.body.status).toBe("waiting")
					const createdAt = waiting.body.created_at
					expect(typeof createdAt).toBe("string")
					now += 31_000
					const approved = yield* call(apiFetch, "POST", `${path}/approval`, {
						node: "review",
						resolution: "approved",
					})
					expect(approved.status).toBe(200)

					const finished = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
					expect(finished.body.status).toBe("succeeded")
					expect(finished.body.created_at).toBe(createdAt)
					expect(
						(yield* call<RunBody>(apiFetch, "GET", `${endpoint}/runs/${accepted.body.run}`)).body,
					).toMatchObject({
						id: accepted.body.id,
						created_at: createdAt,
					})
					const history = (at: string) => {
						const params = new URLSearchParams({
							automation_id: created.body.id,
							status: "succeeded",
							"created_at[gte]": at,
							"created_at[lte]": at,
						})
						return call<{ data: ReadonlyArray<RunBody> }>(
							apiFetch,
							"GET",
							`/v1/automation_runs?${params}`,
						)
					}
					const included = yield* history(createdAt!).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("10 millis"),
							times: 20,
							until: ({ body }) => body.data.some(({ id }) => id === accepted.body.id),
						}),
					)
					expect(included.status).toBe(200)
					expect(included.body.data).toMatchObject([
						{ id: accepted.body.id, status: "succeeded", created_at: createdAt },
					])
					expect((yield* history(DateTime.formatIso(DateTime.makeUnsafe(now)))).body.data).toEqual(
						[],
					)
				}),
			() => now,
		)
	},
)

it("lists one automation's runs from the runs list in either order and by outcome", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Ordered runs",
				start: "done",
				nodes: { done: { type: "end", result: "finished" } },
			})
			expect(saved.status).toBe(201)
			for (let index = 0; index < 3; index++) {
				expect((yield* call(apiFetch, "POST", `/v1/automations/${saved.body.id}/run`)).status).toBe(
					201,
				)
			}
			const list = (query: string) =>
				call<{ data: ReadonlyArray<RunBody> }>(
					apiFetch,
					"GET",
					`/v1/automation_runs?automation_id=${saved.body.id}&${query}`,
				).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("10 millis"),
						times: 200,
						until: ({ body }) =>
							body.data.length === 3 && body.data.every(({ status }) => status === "succeeded"),
					}),
				)
			expect((yield* list("order=asc")).body.data.map(({ run }) => run)).toEqual([1, 2, 3])
			expect((yield* list("order=desc")).body.data.map(({ run }) => run)).toEqual([3, 2, 1])
			expect((yield* list("outcome=completed&order=asc")).body.data.map(({ run }) => run)).toEqual([
				1, 2, 3,
			])
			expect((yield* list("outcome=succeeded&order=asc")).body.data.map(({ run }) => run)).toEqual([
				1, 2, 3,
			])
			const ofAutomation = yield* call<{ data: ReadonlyArray<RunBody> }>(
				apiFetch,
				"GET",
				`/v1/automations/${saved.body.id}/runs?outcome=succeeded&order=asc`,
			)
			expect(ofAutomation.body.data.map(({ run }) => run)).toEqual([1, 2, 3])
			const failed = yield* call<{ data: ReadonlyArray<RunBody> }>(
				apiFetch,
				"GET",
				`/v1/automation_runs?automation_id=${saved.body.id}&outcome=failed`,
			)
			expect(failed.status).toBe(200)
			expect(failed.body.data).toEqual([])
		}),
	))

it("fills a page filtered by outcome with matching runs from behind runs that do not match", () => {
	let now = Date.parse(NOW)
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const done = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Finishes",
					start: "done",
					nodes: { done: { type: "end", result: "finished" } },
				})
				const held = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Waits",
					start: "hold",
					nodes: {
						hold: {
							type: "wait",
							until: { signal: "ready", timeout: 3600 },
							then: { out: "done", timed_out: "done" },
						},
						done: { type: "end", result: "finished" },
					},
				})
				expect([done.status, held.status]).toEqual([201, 201])
				const settled = (id: string, count: number, status: string) =>
					call<{ data: ReadonlyArray<RunBody> }>(
						apiFetch,
						"GET",
						`/v1/automation_runs?automation_id=${id}&limit=100`,
					).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("10 millis"),
							times: 300,
							until: ({ body }) =>
								body.data.length === count && body.data.every((each) => each.status === status),
						}),
					)
				for (let index = 0; index < 5; index++) {
					now += 1000
					yield* call(apiFetch, "POST", `/v1/automations/${done.body.id}/run`)
				}
				yield* settled(done.body.id, 5, "succeeded")
				for (let index = 0; index < 12; index++) {
					now += 1000
					yield* call(apiFetch, "POST", `/v1/automations/${held.body.id}/run`)
				}
				yield* settled(held.body.id, 12, "waiting")
				const first = yield* call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
					apiFetch,
					"GET",
					"/v1/automation_runs?outcome=completed&limit=5",
				)
				expect(first.status).toBe(200)
				expect(first.body.data.map((each) => each.automation_id)).toEqual(
					Array.from({ length: 5 }, () => done.body.id),
				)
				const two = yield* call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
					apiFetch,
					"GET",
					"/v1/automation_runs?outcome=completed&limit=2",
				)
				expect(two.body.data.map((each) => each.run)).toEqual([5, 4])
				expect(two.body.next_page).not.toBeNull()
				const all = yield* call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
					apiFetch,
					"GET",
					"/v1/automation_runs?outcome=completed&limit=20",
				)
				expect([all.body.data.length, all.body.next_page]).toEqual([5, null])
			}),
		() => now,
	)
})

it("marks the per-automation run routes deprecated in favour of the runs list", () => {
	const paths = OpenApi.fromApi(CheckfuApi).paths
	expect(paths["/v1/automations/{automation_id}/runs"]?.get?.deprecated).toBe(true)
	expect(paths["/v1/automations/{automation_id}/runs/{run}"]?.get?.deprecated).toBe(true)
	expect(paths["/v1/automation_runs"]?.get?.deprecated).toBeUndefined()
	expect(paths["/v1/automation_runs/{automation_run_id}"]?.get?.deprecated).toBeUndefined()
})

it("lists settled runs across automations and filters their committed history", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const runs: Array<{ readonly automation: string; readonly id: string }> = []
			for (const key of ["index-first", "index-second"]) {
				const automation = yield* call<{ readonly id: string }>(
					apiFetch,
					"POST",
					"/v1/automations",
					{
						name: key,
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write the report."),
					},
					{ "idempotency-key": key },
				)
				expect(automation.status).toBe(201)
				const opening = yield* call<{ readonly id: string }>(
					apiFetch,
					"POST",
					`/v1/automations/${automation.body.id}/run`,
				)
				expect(opening.status).toBe(201)
				expect(
					(yield* call(apiFetch, "GET", `/v1/automation_runs/${opening.body.id}`)).status,
				).toBe(200)
				runs.push({ automation: automation.body.id, id: opening.body.id })
			}
			const collection = "/v1/automation_runs"
			const list = (query = "") =>
				call<{ readonly data: ReadonlyArray<{ id: string }>; readonly next_page: string | null }>(
					apiFetch,
					"GET",
					collection + query,
				)
			const gathered = yield* list().pipe(
				Effect.repeat({
					schedule: Schedule.spaced("5 millis"),
					times: 400,
					until: (page) => page.status === 200 && page.body.data.length === runs.length,
				}),
			)
			expect(gathered.status).toBe(200)
			const ordered = gathered.body.data.map(({ id }) => id)
			expect([...ordered].sort()).toEqual(runs.map(({ id }) => id).sort())
			const first = yield* list("?limit=1")
			expect(first.body.data.map(({ id }) => id)).toEqual(ordered.slice(0, 1))
			const next = yield* list(`?limit=1&page=${encodeURIComponent(first.body.next_page!)}`)
			expect(next.body.data.map(({ id }) => id)).toEqual(ordered.slice(1))
			expect(next.body.next_page).toBeNull()
			expect(
				(yield* list(
					`?page=${encodeURIComponent(first.body.next_page!)}&automation_id=auto_unknown`,
				)).status,
			).toBe(400)

			expect(
				(yield* list(
					`?automation_id=${runs[0]!.automation}&trigger_type=manual&has_error=false`,
				)).body.data.map(({ id }) => id),
			).toEqual([runs[0]!.id])
			expect((yield* list("?trigger_type=schedule")).body.data).toEqual([])
			expect((yield* list("?has_error=true")).body.data).toEqual([])
			expect((yield* list(`?created_at[gt]=${encodeURIComponent(NOW)}`)).body.data).toEqual([])
			const absent = yield* list("?automation_id=auto_unknown")
			expect(absent.status).toBe(200)
			expect(absent.body.data).toEqual([])
		}),
	))

it("pages workflow history and iterates filtered runs through the SDK", { timeout: 60_000 }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Paged history",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Review."),
				start: "done",
				nodes: { done: { type: "end" } },
			})
			expect(created.status).toBe(201)
			const id = AutomationId.make(created.body.id)
			const automation = `/v1/automations/${id}`
			for (let i = 0; i < 3; i += 1) {
				const started = yield* call<RunBody>(apiFetch, "POST", `${automation}/run`)
				expect(started.status).toBe(201)
			}
			yield* settledRuns(apiFetch, id, 3)
			const updated = yield* call<AutomationBody>(apiFetch, "POST", automation, {
				start: "review",
				nodes: {
					review: {
						type: "approve",
						message: "Approve the item",
						then: { approved: "done", declined: null, timed_out: null },
					},
					done: { type: "end" },
				},
			})
			expect(updated.status).toBe(200)
			const queued = yield* call<RunBody>(apiFetch, "POST", `${automation}/run`)
			expect(queued.status).toBe(201)
			const waiting = yield* call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`)
			expect(waiting.body).toMatchObject({ run: 4, status: "waiting" })

			const first = yield* call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
				apiFetch,
				"GET",
				`${automation}/runs?order=asc&limit=1`,
			)
			expect(first.status).toBe(200)
			expect(first.body.data.map(({ run }) => run)).toEqual([1])
			expect(first.body.next_page).toBe("1")

			const last = yield* call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
				apiFetch,
				"GET",
				`${automation}/runs?limit=1`,
			)
			expect(last.status).toBe(200)
			expect(last.body.data).toMatchObject([{ id: queued.body.id, status: "waiting" }])

			const fetchWithContext = Effect.runPromiseWith(yield* Effect.context<never>())
			const sdk = new Checkfu({
				baseURL: "http://localhost",
				apiKey: TEST_API_KEY,
				maxRetries: 0,
				fetch: (input, init) => {
					const request = new Request(input, init)
					const url = new URL(request.url)
					return fetchWithContext(
						sendRequest(apiFetch, {
							method: request.method,
							path: url.pathname + url.search,
							headers: Object.fromEntries(request.headers),
						}),
					)
				},
			})
			const found = yield* Effect.promise(async () => {
				const runs: Array<number> = []
				for await (const { run } of sdk.automations.runs.list(id, {
					status: "waiting",
					order: "asc",
					limit: 1,
				})) {
					runs.push(run)
				}
				return runs
			})
			expect(found).toEqual([4])
		}),
	),
)

it("keeps the original turn outcome across all run reads after many later turns and archive", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const created = yield* call<{ id: string }>(apiFetch, "POST", "/v1/automations", {
				name: "Reading list review",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Summarize the reading list."),
			})
			expect(created.status).toBe(201)
			const automation = `/v1/automations/${created.body.id}`
			const run = yield* call<RunBody>(apiFetch, "POST", `${automation}/run`)
			expect(run.status).toBe(201)
			const session = run.body.session_id!
			yield* waitForSession(
				apiFetch,
				session,
				(state) => state.status === "idle" && state.turn === 1,
			)
			const ends = () =>
				call<{ data: ReadonlyArray<{ turn: number; seq: number; created_at: string }> }>(
					apiFetch,
					"GET",
					`/v1/sessions/${session}/events?types[]=session.status_idle`,
				)
			const first = (yield* ends()).body.data.find(({ turn }) => turn === 1)!
			const read = (path: string) => call<RunBody>(apiFetch, "GET", path)
			const expected = {
				status: "completed",
				stop_reason: "end_turn",
				event_seq: first.seq,
				updated_at: first.created_at,
			}
			const initial = yield* read(`${automation}/runs/${run.body.run}`)
			expect(initial.status).toBe(200)
			expect(initial.body.first_turn).toEqual(expected)

			yield* sendAndSettle(apiFetch, session, ["Sort the titles alphabetically."], 2)
			const later = (yield* ends()).body.data.find(({ turn }) => turn === 2)!
			expect(later.seq).toBeGreaterThan(first.seq)
			const log = (yield* SessionClient).forSession(session)
			for (let turn = 3; turn <= 40; turn++) {
				yield* log.appendEvent({
					eventId: `evt_later_${turn}`,
					turn,
					type: "session.status_running",
					payload: {},
				})
			}
			const archived = yield* call(apiFetch, "POST", `/v1/sessions/${session}/archive`)
			expect(archived.status).toBe(200)

			for (const path of [
				`${automation}/runs/${run.body.run}`,
				`/v1/automation_runs/${run.body.id}`,
			]) {
				const saved = yield* read(path)
				expect(saved.status).toBe(200)
				expect(saved.body).toMatchObject({
					id: run.body.id,
					status: "started",
					first_turn: expected,
				})
			}
			for (const path of [
				`${automation}/runs`,
				`/v1/automation_runs?automation_id=${created.body.id}`,
			]) {
				const list = yield* call<{ data: ReadonlyArray<RunBody> }>(apiFetch, "GET", path)
				expect(list.status).toBe(200)
				expect(list.body.data).toMatchObject([{ id: run.body.id, first_turn: expected }])
			}

			const second = yield* call<RunBody>(apiFetch, "POST", `${automation}/run`)
			yield* waitForSession(
				apiFetch,
				second.body.session_id!,
				(state) => state.status === "idle" && state.turn === 1,
			)
			const ended = yield* read(`/v1/automation_runs/${second.body.id}`)
			expect(ended.body).toMatchObject({ first_turn: { status: "completed" } })
			yield* call(apiFetch, "POST", `/v1/sessions/${second.body.session_id}/archive`)
			expect((yield* read(`/v1/automation_runs/${second.body.id}`)).body).toEqual(ended.body)
		}),
	))

const untilLastRun = (apiFetch: ApiFetch, automationId: string, run: number) =>
	call<AutomationBody>(apiFetch, "GET", `/v1/automations/${automationId}`).pipe(
		Effect.repeat({
			schedule: Schedule.spaced("20 millis"),
			times: 100,
			until: ({ body }) => body.last_run?.run === run,
		}),
		Effect.map(({ body }) => body.last_run),
	)

it("says on an Automation how its newest ended run did, an agent's turn included", () => {
	let refuse = false
	return run(
		(apiFetch, _fireRunAlarm, fireSessionAlarm) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the report."),
				})
				expect(created.body).not.toHaveProperty("last_run")
				const { id } = created.body
				const fire = () =>
					Effect.gen(function* () {
						const fired = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
						const session = fired.body.session_id!
						yield* waitForSession(
							apiFetch,
							session,
							({ status, turn }) => status === "idle" && turn === 1,
						)
						yield* fireSessionAlarm(session)
						return fired
					})

				const first = yield* fire()
				expect(yield* untilLastRun(apiFetch, id, 1)).toMatchObject({
					id: first.body.id,
					run: 1,
					outcome: "succeeded",
				})

				refuse = true
				const second = yield* fire()
				const failed = yield* untilLastRun(apiFetch, id, 2)
				expect(failed).toMatchObject({ id: second.body.id, run: 2, outcome: "failed" })
				const run = yield* call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${second.body.id}`)
				expect(run.body).toMatchObject({ status: "started", first_turn: { status: "failed" } })
				expect(
					yield* call(apiFetch, "POST", `/v1/automation_runs/${second.body.id}/recover`),
				).toMatchObject({
					status: 409,
					body: { error: { message: expect.stringContaining("The turn failed in the session") } },
				})
				const session = second.body.session_id!
				const turn = `srun_${session}_1`
				expect(yield* call(apiFetch, "GET", `/v1/automation_runs/${turn}`)).toMatchObject({
					status: 404,
					body: {
						error: {
							message: `Automation run ${turn} not found. The ID names a run of a session: read it at GET /v1/sessions/${session}/runs/${turn}.`,
						},
					},
				})
				expect(yield* call(apiFetch, "GET", `/v1/sessions/${session}/runs/${turn}`)).toMatchObject({
					status: 200,
					body: { error: null, stop_reason: { type: "refusal" } },
				})

				const automation = (yield* AutomationClient).forAutomation(id)
				yield* automation.recordRunEnd(first.body.id, "succeeded")
				yield* automation.recordRunEnd(second.body.id, "failed")
				const list = yield* call<{ data: ReadonlyArray<AutomationBody> }>(
					apiFetch,
					"GET",
					"/v1/automations",
				)
				expect(list.body.data.map(({ last_run }) => last_run)).toEqual([failed])

				refuse = false
				yield* sendAndSettle(apiFetch, second.body.session_id!, ["Try again."], 2)
				yield* fireSessionAlarm(second.body.session_id!)
				expect(yield* untilLastRun(apiFetch, id, 2)).toEqual(failed)

				const archived = yield* call(apiFetch, "POST", `/v1/automations/${id}/archive`)
				expect(archived.status).toBe(200)
				yield* automation.recordRunEnd(`arun_${id}_3`, "cancelled")
				expect(yield* untilLastRun(apiFetch, id, 2)).toEqual(failed)
			}),
		undefined,
		undefined,
		undefined,
		undefined,
		{
			respond: async (model) => {
				const reply = makeAssistantReply(model, null, "The report.", 4, 2)
				return refuse ? { ...reply, stopReason: "error", rawStopReason: "refusal" } : reply
			},
		},
	)
})

it("does not take an agent step in the middle for the end of its workflow run", () =>
	run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Write and publish",
					start: "write",
					nodes: {
						write: {
							type: "agent",
							agent: { type: "agent", id: agentId, version: 1 },
							environment_id: environmentId,
							prompt: "Write it",
							then: { done: "publish", needs_action: null, error: null },
						},
						publish: {
							type: "http",
							method: "GET",
							url: "https://publisher.example.com/article",
							then: { out: "done", error: null },
						},
						done: { type: "end" },
					},
				})
				expect(created.status, JSON.stringify(created.body)).toBe(201)
				yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${created.body.id}/run`)
				yield* settledRuns(apiFetch, created.body.id, 1)
				expect(yield* untilLastRun(apiFetch, created.body.id, 1)).toMatchObject({
					outcome: "failed",
				})
			}),
		undefined,
		undefined,
		async () => new Response(null, { status: 404 }),
	))

it("runs an on-demand automation and adds or clears its schedule cleanly", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const created = yield* call<{ id: string }>(
				apiFetch,
				"POST",
				"/v1/automations",
				{
					name: "On-demand reporter",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the report."),
				},
				{ "idempotency-key": "on-demand-reporter" },
			)
			expect(created.status).toBe(201)
			const { id } = created.body
			const path = `/v1/automations/${id}`
			expect(created.body).toMatchObject({ schedule: null, status: "active", revision: 1 })
			expect((yield* call(apiFetch, "GET", path)).status).toBe(200)
			const manualKey = { "idempotency-key": "manual-report" }
			const queued = yield* call<{ readonly id: string; readonly session_id: string }>(
				apiFetch,
				"POST",
				`${path}/run`,
				undefined,
				manualKey,
			)
			expect(queued.status).toBe(201)
			expect(queued.body).toMatchObject({
				type: "automation_run",
				automation_id: id,
				status: "queued",
				trigger: { type: "manual" },
				session_id: `sess_${id}_1`,
			})
			expect((yield* call(apiFetch, "POST", `${path}/run`, undefined, manualKey)).body).toEqual(
				queued.body,
			)
			const result = yield* readSettledRun(
				call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`),
			)
			expect(result.status).toBe(200)
			expect(result.body).toMatchObject({
				id: queued.body.id,
				type: "automation_run",
				automation_id: id,
				status: "started",
				trigger: { type: "manual" },
				agent: { id: agentId, version: 1 },
				session_id: `sess_${id}_1`,
				error: null,
			})
			const scheduled = yield* call(apiFetch, "POST", path, {
				schedule: weekdayMornings,
				revision: 1,
			})
			expect(scheduled.status).toBe(200)
			expect(scheduled.body).toMatchObject({ schedule: weekdayMornings, revision: 2 })
			const unscheduled = yield* call(apiFetch, "POST", path, { schedule: null, revision: 2 })
			expect(unscheduled.status).toBe(200)
			expect(unscheduled.body).toMatchObject({ schedule: null, status: "active", revision: 3 })
			expect((yield* (yield* AutomationClient).forAutomation(id).getDetails()).runs_count).toBe(1)
		}),
	))

it("rejects misplaced archive guards before changing an Automation", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { body: automation } = yield* call<AutomationBody>(
				apiFetch,
				"POST",
				"/v1/automations",
				{ name: "Report", start: "end", nodes: { end: { type: "end" } } },
			)
			const path = `/v1/automations/${automation.id}`
			const archive = path + "/archive"
			const current = archive + "?revision=1"
			for (const [url, body] of [
				[archive, { revision: 2 }],
				[archive, {}],
				[current, { revision: 2 }],
			] as const) {
				const response = yield* call<ErrorBody>(apiFetch, "POST", url, body)
				expect(response.status).toBe(400)
				expect(response.body.error.message).toContain("revision in the query")
			}
			expect((yield* call<AutomationBody>(apiFetch, "GET", path)).body).toMatchObject({
				archived_at: null,
				revision: 1,
			})
			expect((yield* call(apiFetch, "POST", archive + "?revision=2")).status).toBe(409)
			expect((yield* call(apiFetch, "POST", current)).status).toBe(200)
		}),
	))
it(
	"keeps idempotent create, guarded dependency archives, and idempotent automation archive",
	() =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const standard = yield* prerequisites(apiFetch)
				const idle = yield* prerequisites(apiFetch)
				const create = (key: string, target = standard) =>
					call<AutomationBody>(
						apiFetch,
						"POST",
						"/v1/automations",
						{
							name: "Guarded report",
							agent: target.agentId,
							environment_id: target.environmentId,
							initial_events: message("report"),
							schedule: weekdayMornings,
						},
						{ "idempotency-key": key },
					)
				const original = yield* create("default")
				expect(original.status).toBe(201)
				const resumed = yield* create("default")
				expect(resumed.status).toBe(201)
				expect(resumed.body.id).toBe(original.body.id)
				const archivePaths = (target: {
					readonly agentId: string
					readonly environmentId: string
				}) => [`/v1/agents/${target.agentId}`, `/v1/environments/${target.environmentId}`]
				for (const path of archivePaths(standard)) {
					const blocked = yield* call<ErrorBody>(apiFetch, "POST", `${path}/archive?version=1`)
					expect(blocked.status).toBe(409)
					expect(blocked.body.error.message).toContain(original.body.id)
					expect(
						(yield* call<{ archived_at: string | null }>(apiFetch, "GET", path)).body.archived_at,
					).toBeNull()
				}
				for (const path of archivePaths(idle)) {
					const archived = yield* call<{ archived_at: string | null }>(
						apiFetch,
						"POST",
						`${path}/archive?version=1`,
					)
					expect(archived.status).toBe(200)
					expect(archived.body.archived_at).not.toBeNull()
				}
				for (let retry = 0; retry < 2; retry++) {
					const archive = yield* call(
						apiFetch,
						"POST",
						`/v1/automations/${original.body.id}/archive?revision=1`,
					)
					expect(archive.status).toBe(200)
				}
				for (const path of archivePaths(standard)) {
					const unblocked = yield* call<{ archived_at: string | null }>(
						apiFetch,
						"POST",
						`${path}/archive?version=1`,
					)
					expect(unblocked.status).toBe(200)
					expect(unblocked.body.archived_at).not.toBeNull()
				}
			}),
		),
	60_000,
)

interface ListBody {
	readonly data: ReadonlyArray<AutomationBody>
	readonly next_page: string | null
}

const listed = (apiFetch: ApiFetch, query: string, count: number) =>
	call<ListBody>(apiFetch, "GET", `/v1/automations${query}`).pipe(
		Effect.repeat({
			schedule: Schedule.spaced("5 millis"),
			times: 400,
			until: (page) => page.body.data.length === count,
		}),
	)

const settledRuns = (apiFetch: ApiFetch, automationId: string, count: number) =>
	call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
		apiFetch,
		"GET",
		`/v1/automations/${automationId}/runs?order=asc`,
	).pipe(
		Effect.repeat({
			schedule: Schedule.spaced("5 millis"),
			times: 400,
			until: (page) =>
				page.body.data.filter(
					({ status }) => status !== "queued" && status !== "running" && status !== "waiting",
				).length >= count,
		}),
	)

it("replays committed Automation creation after a saved input is removed", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const memory = yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/memory_stores", {
				name: "Saved notes",
			})
			expect(memory.status).toBe(201)
			const body = {
				name: "Saved report",
				agent: agentId,
				environment_id: environmentId,
				resources: [{ type: "memory_store", memory_store_id: memory.body.id }],
				initial_events: message("Write the report."),
				schedule: weekdayMornings,
			}
			const send = (key: string, inputs = body) =>
				call<AutomationBody>(apiFetch, "POST", "/v1/automations", inputs, {
					"idempotency-key": key,
				})
			const created = yield* send("saved-input-replay")
			expect(created.status).toBe(201)
			const released = yield* call(apiFetch, "POST", `/v1/automations/${created.body.id}`, {
				resources: [],
			})
			expect(released.status).toBe(200)
			const deleted = yield* call(apiFetch, "DELETE", `/v1/memory_stores/${memory.body.id}`)
			expect(deleted.status).toBe(200)
			const replayed = yield* send("saved-input-replay")
			expect(replayed.status).toBe(201)
			expect(replayed.body.id).toBe(created.body.id)
			expect((yield* send("saved-input-replay", { ...body, name: "Another report" })).status).toBe(
				409,
			)
			expect((yield* send("saved-input-different")).status).toBe(404)
		}),
	))

it("rejects an overlapping set of resolved mounts when saving Automation inputs", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const repositories = ["report", "notes"].map((name) => ({
				type: "github_repository",
				url: `https://github.com/acme/${name}`,
				mount_path: "/workspace/shared",
			}))
			const body = {
				name: "Overlapping mounts",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Write the report."),
				schedule: weekdayMornings,
			}
			const response = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
				...body,
				resources: repositories,
			})
			expect(response.status).toBe(400)
			const [repository] = repositories
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				...body,
				resources: [repository],
			})
			expect(created.status).toBe(201)
			const path = `/v1/automations/${created.body.id}`
			expect((yield* call(apiFetch, "POST", path, { resources: repositories })).status).toBe(400)
			const saved = yield* call<AutomationBody>(apiFetch, "GET", path)
			expect(saved.body).toMatchObject({ resources: [repository] })
		}),
	))

it("preserves each run's captured prompt across edits and keeps both runs readable", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Independent receipts",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Write the original report."),
			})
			expect(created.status).toBe(201)
			const id = created.body.id
			const first = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
			expect(first.body).toMatchObject({ run: 1, status: "queued", session_id: `sess_${id}_1` })
			yield* settledRuns(apiFetch, id, 1)
			const updated = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
				revision: created.body.revision,
				initial_events: message("Write the revised report."),
			})
			expect(updated.status).toBe(200)
			const second = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
			expect(second.body).toMatchObject({ run: 2, status: "queued", session_id: `sess_${id}_2` })
			const history = yield* settledRuns(apiFetch, id, 2)
			expect(
				history.body.data.map((record) => [record.run, record.status, record.session_id]),
			).toEqual([
				[1, "started", first.body.session_id],
				[2, "started", second.body.session_id],
			])
			for (const [receipt, text] of [
				[first.body, "Write the original report."],
				[second.body, "Write the revised report."],
			] as const) {
				const byNumber = yield* call<RunBody>(
					apiFetch,
					"GET",
					`/v1/automations/${id}/runs/${receipt.run}`,
				)
				const expected = {
					status: 200,
					body: {
						id: receipt.id,
						run: receipt.run,
						status: "started",
						session_id: receipt.session_id,
					},
				}
				expect(byNumber).toMatchObject(expected)
				expect(yield* call(apiFetch, "GET", `/v1/automation_runs/${receipt.id}`)).toMatchObject(
					expected,
				)
				yield* waitForSession(
					apiFetch,
					receipt.session_id!,
					(state) => state.status === "idle" && state.turn === 1,
				)
				const events = yield* call<{
					data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
				}>(apiFetch, "GET", `/v1/sessions/${receipt.session_id}/events`)
				expect(events.status).toBe(200)
				expect(events.body.data.filter((event) => event.type === "user.message")).toEqual([
					expect.objectContaining({ content: [{ type: "text", text }] }),
				])
			}
		}),
	))

it("finishes a waiting run with the prompt, Environment and Session inputs it started with", () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Approved report",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Write the original report."),
				start: "review",
				nodes: {
					review: {
						type: "approve",
						message: "Write it?",
						then: { approved: "write", declined: null, timed_out: null },
					},
					write: { type: "agent", then: { done: null, needs_action: null, error: null } },
				},
			})
			expect(created.status).toBe(201)
			const path = `/v1/automations/${created.body.id}`
			const fired = yield* call<RunBody>(apiFetch, "POST", `${path}/run`)
			const runPath = `/v1/automation_runs/${fired.body.id}`
			const at = (status: string) =>
				call<RunBody>(apiFetch, "GET", runPath).pipe(
					Effect.repeat({
						until: ({ body }) => body.status === status,
						times: 40,
						schedule: Schedule.spaced("100 millis"),
					}),
				)
			expect((yield* at("waiting")).body.status).toBe("waiting")
			const later = yield* prerequisites(apiFetch)
			const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
				display_name: "Later",
			})
			const edited = yield* call<AutomationBody>(apiFetch, "POST", path, {
				agent: later.agentId,
				environment_id: later.environmentId,
				initial_events: message("Write the revised report."),
				vault_ids: [vault.body.id],
			})
			expect(edited.status).toBe(200)
			const approval = { node: "review", resolution: "approved" }
			expect((yield* call(apiFetch, "POST", `${runPath}/approval`, approval)).status).toBe(200)
			const finished = yield* at("succeeded")
			expect(finished.body).toMatchObject({
				status: "succeeded",
				automation_revision: created.body.revision,
			})
			const session = `/v1/sessions/${finished.body.steps?.at(-1)?.session_id}`
			expect((yield* call(apiFetch, "GET", session)).body).toMatchObject({
				agent: { id: agentId },
				environment_id: environmentId,
				vault_ids: [],
			})
			const events = yield* call<{ data: ReadonlyArray<{ type: string }> }>(
				apiFetch,
				"GET",
				`${session}/events`,
			)
			expect(events.body.data.filter((event) => event.type === "user.message")).toEqual([
				expect.objectContaining({
					content: [{ type: "text", text: "Write the original report." }],
				}),
			])
		}),
	))

describe("Automations API", () => {
	it("guards dependency archives after an automation repoint", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const target = yield* prerequisites(apiFetch)
				const other = yield* prerequisites(apiFetch)
				const agent = AgentId.make(target.agentId)
				const environment = EnvironmentId.make(target.environmentId)

				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: other.agentId,
					environment_id: other.environmentId,
					initial_events: message("Write the report."),
					schedule: weekdayMornings,
				})
				expect(created.status).toBe(201)
				const id = AutomationId.make(created.body.id)
				const url = `/v1/automations/${id}`
				const repointed = yield* call<AutomationBody>(apiFetch, "POST", url, {
					agent,
					environment_id: environment,
				})
				expect(repointed.status).toBe(200)
				const paused = yield* call<AutomationBody>(apiFetch, "POST", `${url}/pause`)
				expect(paused.body.status).toBe("paused")

				for (const path of [`/v1/agents/${agent}`, `/v1/environments/${environment}`]) {
					const staleArchive = yield* call<ErrorBody>(apiFetch, "POST", `${path}/archive?version=2`)
					expect(staleArchive.status).toBe(409)
					expect(staleArchive.body.error).not.toHaveProperty("automation_id")
					for (const archive of [`${path}/archive?version=1`, `${path}/archive`]) {
						const refused = yield* call<ErrorBody>(apiFetch, "POST", archive)
						expect(refused.status).toBe(409)
						expect(refused.body.error).toEqual({
							type: "conflict_error",
							message: `Automation ${id} still references this resource. Change or archive that Automation first.`,
							code: "automation_dependency_in_use",
							automation_id: id,
						})
					}
					const live = yield* call<{ archived_at: string | null }>(apiFetch, "GET", path)
					expect(live.body.archived_at).toBeNull()
				}
				expect((yield* call(apiFetch, "POST", `${url}/archive`)).status).toBe(200)
				for (const path of [`/v1/agents/${agent}`, `/v1/environments/${environment}`]) {
					expect((yield* call(apiFetch, "POST", `${path}/archive`)).status).toBe(200)
				}
			}),
		))

	it("creates an automation, reads it back, and shows when it will next fire", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const body = {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				}
				const key = { "idempotency-key": "create-morning-report-across-routes" }
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", body, key)
				expect(created.status).toBe(201)
				expect(created.body).toMatchObject({
					type: "automation",
					name: "Morning report",
					agent: { id: agentId, version: 1 },
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
					status: "active",
					pause_reason: null,
					run_count: 0,
					last_run_at: null,
					archived_at: null,
				})
				expect(created.body.id).toMatch(/^auto_[0-9a-f]{64}$/u)
				expect(created.body.upcoming_runs_at).toEqual([
					"2026-01-05T14:00:00.000Z",
					"2026-01-06T14:00:00.000Z",
					"2026-01-07T14:00:00.000Z",
					"2026-01-08T14:00:00.000Z",
					"2026-01-09T14:00:00.000Z",
				])
				expect(created.body).toMatchObject({ created_at: NOW, updated_at: NOW })

				const fetched = yield* call<AutomationBody>(
					apiFetch,
					"GET",
					`/v1/automations/${created.body.id}`,
				)
				expect(fetched.status).toBe(200)
				expect(fetched.body).toEqual(created.body)
				const replayed = yield* call(apiFetch, "POST", "/v1/automations", body, key)
				expect(replayed.status).toBe(201)
				expect(replayed.body).toMatchObject({
					id: created.body.id,
					type: "automation",
					revision: 1,
				})
				const automationPath = `/v1/automations/${created.body.id}`
				const updated = yield* call(apiFetch, "POST", automationPath, {
					name: "Morning summary",
					revision: 1,
				})
				expect(updated.status).toBe(200)
				expect(updated.body).toMatchObject({
					id: created.body.id,
					name: "Morning summary",
					revision: 2,
				})
				const afterUpdate = yield* call(apiFetch, "GET", `/v1/automations/${created.body.id}`)
				expect(afterUpdate.body).toMatchObject({
					id: created.body.id,
					name: "Morning summary",
					revision: 2,
				})

				const pinned = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Pinned",
					agent: { type: "agent", id: agentId, version: 1 },
					environment_id: environmentId,
					initial_events: message("Go."),
					schedule: { type: "cron", expression: "30 6 1 * *", timezone: "UTC" },
				})
				expect(pinned.status).toBe(201)
				expect(pinned.body.agent).toEqual({ id: agentId, version: 1 })
			}),
		))

	it("pins the agent version and only changes it when the agent is selected again", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const { body: automation } = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					{
						name: "Pinned report",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write a report."),
						schedule: weekdayMornings,
					},
				)
				const agent = yield* call(apiFetch, "POST", `/v1/agents/${agentId}`, {
					version: 1,
					system: "Use the current data.",
				})
				expect(agent.status).toBe(200)
				const path = `/v1/automations/${automation.id}`
				const renamed = yield* call<AutomationBody>(apiFetch, "POST", path, {
					name: "Updated report",
				})
				expect(renamed.body.agent.version).toBe(1)
				const repinned = yield* call<AutomationBody>(apiFetch, "POST", path, { agent: agentId })
				expect(repinned.body.agent.version).toBe(2)
				const unchanged = yield* call<AutomationBody>(apiFetch, "POST", path, { agent: agentId })
				expect(unchanged.body).toEqual(repinned.body)
			}),
		))

	it("opens its sessions whatever the network rules say or come to say, with no credentials", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const docs = "https://docs.mcp.example/mcp"
				const agent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
					name: "Reporter",
					model: "gpt-4o-mini",
					mcp_servers: [{ type: "url", name: "docs", url: docs }],
				})
				const open = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
					name: "Open",
				})
				const forbidding = {
					type: "cloud",
					networking: {
						type: "limited",
						allow_mcp_servers: false,
						allow_package_managers: false,
						allowed_hosts: [],
					},
				}
				const closed = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
					name: "Closed",
					config: forbidding,
				})
				const automationIn = (environmentId: string) =>
					call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Docs digest",
						agent: agent.body.id,
						environment_id: environmentId,
						initial_events: message("Summarize the docs."),
						schedule: weekdayMornings,
					})

				const allowed = yield* automationIn(open.body.id)
				yield* call(apiFetch, "POST", `/v1/automations/${allowed.body.id}/run`)
				const started = yield* settledRuns(apiFetch, allowed.body.id, 1)
				expect(started.body.data[0]).toMatchObject({ status: "started", error: null })
				const session = yield* call<{ mcp_server_credentials: ReadonlyArray<unknown> }>(
					apiFetch,
					"GET",
					`/v1/sessions/sess_${allowed.body.id}_1`,
				)
				expect(session.body.mcp_server_credentials).toEqual([])

				const tightened = yield* call(apiFetch, "POST", `/v1/environments/${open.body.id}`, {
					version: 1,
					config: forbidding,
				})
				expect(tightened.status).toBe(200)
				yield* call(apiFetch, "POST", `/v1/automations/${allowed.body.id}/run`)
				const both = yield* settledRuns(apiFetch, allowed.body.id, 2)
				expect(both.body.data.map((fired) => [fired.status, fired.error])).toEqual([
					["started", null],
					["started", null],
				])
				const fromTheStart = yield* automationIn(closed.body.id)
				yield* call(apiFetch, "POST", `/v1/automations/${fromTheStart.body.id}/run`)
				const opened = yield* settledRuns(apiFetch, fromTheStart.body.id, 1)
				expect(opened.body.data[0]).toMatchObject({ status: "started", error: null })
			}),
		))

	it(
		"gives each run's session the automation's resources and vault credentials, and stores no repository token",
		{ tags: ["acceptance"], timeout: 30_000 },
		() =>
			run((apiFetch) =>
				Effect.gen(function* () {
					const docs = "https://docs.mcp.example/mcp"
					const agent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Reporter",
						model: "gpt-4o-mini",
						mcp_servers: [{ type: "url", name: "docs", url: docs }],
					})
					const environment = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
						name: "Open",
					})
					const store = yield* call<{ id: string }>(apiFetch, "POST", "/v1/memory_stores", {
						name: "Report history",
					})
					expect(store.status).toBe(201)
					const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
						display_name: "Reports",
					})
					expect(vault.status).toBe(201)
					const credential = yield* call<{ id: string }>(
						apiFetch,
						"POST",
						`/v1/vaults/${vault.body.id}/credentials`,
						{
							auth: {
								type: "static_secret",
								token: "docs-token",
								scope: { match: "exact", targets: [docs] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							},
						},
					)
					expect(credential.status).toBe(201)
					const fields = {
						name: "Daily report",
						agent: agent.body.id,
						environment_id: environment.body.id,
						initial_events: message("Write the next report."),
						schedule: weekdayMornings,
					}
					const withToken = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
						...fields,
						resources: [
							{
								type: "github_repository",
								url: "https://github.com/acme/reports",
								authorization_token: "ghp_secret",
							},
						],
					})
					expect(withToken.status).toBe(400)
					const byRef = {
						type: "github_repository",
						url: "https://github.com/acme/reports",
						checkout: { type: "branch", name: "refs/heads/main" },
					}
					for (const refused of [
						{ resources: [byRef] },
						{
							start: "write",
							nodes: { write: { type: "agent", resources: [byRef] } },
						},
					]) {
						const answer = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
							...fields,
							...refused,
						})
						expect(answer.status).toBe(400)
						expect(answer.body.error.message).toContain("a branch name without refs/heads/")
					}
					expect(withToken.body.error.message).toContain("authorization_token")
					expect(withToken.body.error.message).not.toContain("ghp_secret")
					const missingStore = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
						...fields,
						resources: [{ type: "memory_store", memory_store_id: "memstore_missing" }],
					})
					expect(missingStore.status).toBe(404)
					expect((yield* call<ListBody>(apiFetch, "GET", "/v1/automations")).body.data).toEqual([])

					const memory = { type: "memory_store", memory_store_id: store.body.id }
					const repository = { type: "github_repository", url: "https://github.com/acme/reports" }
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...fields,
						resources: [memory, { ...repository, url: `${repository.url}.git` }],
						vault_ids: [vault.body.id],
						custom_tools: "wait",
						approvals: "wait",
					})
					expect(created.status).toBe(201)
					expect(created.body).toMatchObject({
						resources: [memory, repository],
						vault_ids: [vault.body.id],
						mcp_server_credentials: [],
						custom_tools: "wait",
						approvals: "wait",
					})
					const automation = created.body.id
					yield* call(apiFetch, "POST", `/v1/automations/${automation}/run`)
					const first = yield* settledRuns(apiFetch, automation, 1)
					expect(first.body.data[0]).toMatchObject({ status: "started", error: null })
					type SessionBody = {
						readonly resources: ReadonlyArray<{ readonly type: string }>
						readonly mcp_server_credentials: ReadonlyArray<unknown>
					}
					const session = yield* call<SessionBody>(
						apiFetch,
						"GET",
						`/v1/sessions/${first.body.data[0]?.session_id}`,
					)
					expect(session.status).toBe(200)
					expect(session.body.resources).toMatchObject([
						{ type: "memory_store", memory_store_id: store.body.id, name: "Report history" },
						{ type: "github_repository", url: repository.url, mount_path: "/workspace/reports" },
					])
					expect(session.body.mcp_server_credentials).toEqual([
						{ mcp_server_name: "docs", credential_id: credential.body.id, vault_id: vault.body.id },
					])

					const updated = yield* call<AutomationBody>(
						apiFetch,
						"POST",
						`/v1/automations/${automation}`,
						{ resources: [{ ...repository, url: `${repository.url}/` }], vault_ids: [] },
					)
					expect(updated.status).toBe(200)
					expect(updated.body).toMatchObject({
						resources: [repository],
						vault_ids: [],
						custom_tools: "wait",
						approvals: "wait",
					})
					const refusing = yield* call<AutomationBody>(
						apiFetch,
						"POST",
						`/v1/automations/${automation}`,
						{ approvals: "refuse" },
					)
					expect(refusing.body).toMatchObject({ custom_tools: "wait", approvals: "refuse" })
					const read = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${automation}`)
					expect(read.body).toMatchObject({ approvals: "refuse" })
					yield* call(apiFetch, "POST", `/v1/automations/${automation}/run`)
					const second = yield* settledRuns(apiFetch, automation, 2)
					const later = yield* call<SessionBody>(
						apiFetch,
						"GET",
						`/v1/sessions/${second.body.data[1]?.session_id}`,
					)
					expect(later.body.resources).toMatchObject([{ type: "github_repository" }])
					expect(later.body.mcp_server_credentials).toEqual([])
					const earlier = yield* call<SessionBody>(
						apiFetch,
						"GET",
						`/v1/sessions/${first.body.data[0]?.session_id}`,
					)
					expect(earlier.body.resources).toHaveLength(2)
					expect(
						(yield* call(apiFetch, "POST", `/v1/memory_stores/${store.body.id}/archive`)).status,
					).toBe(200)
					const archived = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
						...fields,
						resources: [memory],
					})
					expect(archived.status).toBe(409)
					expect(archived.body).toMatchObject({
						error: { code: "automation_memory_store_archived", resource_id: store.body.id },
					})
				}),
			),
	)

	it("binds a prefix credential only when named for an in-scope Automation MCP server", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const agent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
					name: "Reporter",
					model: "gpt-4o-mini",
					mcp_servers: [
						{ type: "url", name: "docs", url: "https://docs.example.com/team/mcp" },
						{ type: "url", name: "other", url: "https://docs.example.com/teams/mcp" },
					],
				})
				const environment = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
					name: "Open",
				})
				const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
					display_name: "Reports",
				})
				const credential = yield* call<{ id: string }>(
					apiFetch,
					"POST",
					`/v1/vaults/${vault.body.id}/credentials`,
					{
						auth: {
							type: "static_secret",
							token: "reports-token",
							scope: { match: "prefix", targets: ["https://docs.example.com/team"] },
							send: { type: "header", name: "X-API-Key", value: "{token}" },
						},
					},
				)
				expect(credential.status).toBe(201)

				const input = {
					name: "Daily report",
					agent: agent.body.id,
					environment_id: environment.body.id,
					initial_events: message("Summarize the docs."),
					schedule: weekdayMornings,
					vault_ids: [vault.body.id],
				}
				const frozen = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", input)
				expect(frozen.status).toBe(201)
				const path = `/v1/automations/${frozen.body.id}`
				const binding = { credential_id: credential.body.id, mcp_server_name: "docs" }
				const rejected = yield* call<ErrorBody>(apiFetch, "POST", path, {
					mcp_server_credentials: [{ ...binding, mcp_server_name: "other" }],
				})
				expect(rejected.status).toBe(400)
				expect(rejected.body.error.code).toBe("mcp_server_credential_invalid")

				type SessionBody = { readonly mcp_server_credentials: ReadonlyArray<unknown> }
				const runSession = (count: number) =>
					Effect.gen(function* () {
						yield* call(apiFetch, "POST", `${path}/run`)
						const runs = yield* settledRuns(apiFetch, frozen.body.id, count)
						const started = runs.body.data[count - 1]
						expect(started?.status).toBe("started")
						const session = yield* call<SessionBody>(
							apiFetch,
							"GET",
							`/v1/sessions/${started?.session_id}`,
						)
						expect(session.status).toBe(200)
						return session.body.mcp_server_credentials
					})

				expect(yield* runSession(1)).toEqual([])
				const chosen = yield* call(apiFetch, "POST", path, {
					mcp_server_credentials: [binding],
				})
				expect(chosen.status).toBe(200)
				expect(yield* runSession(2)).toEqual([{ ...binding, vault_id: vault.body.id }])
			}),
		))

	it("binds the automation's machine credentials to each run's machine, and refuses ones it can't use", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const agent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
					name: "Releaser",
					model: "gpt-4o-mini",
				})
				const environment = yield* call<{ id: string }>(apiFetch, "POST", "/v1/environments", {
					name: "Open",
				})
				const vault = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
					display_name: "Release",
				})
				const elsewhere = yield* call<{ id: string }>(apiFetch, "POST", "/v1/vaults", {
					display_name: "Elsewhere",
				})
				const credentialIn = (vaultId: string) =>
					call<{ id: string }>(apiFetch, "POST", `/v1/vaults/${vaultId}/credentials`, {
						auth: {
							type: "static_secret",
							token: "release-token",
							scope: { match: "prefix", targets: ["https://api.github.com/"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						},
					})
				const cli = yield* credentialIn(vault.body.id)
				const outside = yield* credentialIn(elsewhere.body.id)
				const input = {
					name: "Nightly release",
					agent: agent.body.id,
					environment_id: environment.body.id,
					initial_events: message("Cut the release."),
					schedule: weekdayMornings,
					vault_ids: [vault.body.id],
				}
				const refused = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					...input,
					machine_credentials: [{ credential_id: outside.body.id }],
				})
				expect(refused.status).toBe(400)
				expect(refused.body.error.code).toBe("machine_credential_invalid")
				const server = yield* call<{ id: string }>(
					apiFetch,
					"POST",
					`/v1/vaults/${vault.body.id}/credentials`,
					{
						auth: {
							type: "static_secret",
							token: "server-token",
							scope: { match: "exact", targets: ["https://docs.example.com/mcp"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						},
					},
				)
				const exact = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					...input,
					machine_credentials: [{ credential_id: server.body.id }],
				})
				expect(exact.status).toBe(400)
				expect(exact.body.error.message).toContain("needs a prefix scope")

				const machine_credentials = [{ credential_id: cli.body.id, env: "GH_TOKEN" }]
				const created = yield* call<AutomationBody & { machine_credentials: unknown }>(
					apiFetch,
					"POST",
					"/v1/automations",
					{ ...input, machine_credentials },
				)
				expect(created.status).toBe(201)
				expect(created.body.machine_credentials).toEqual(machine_credentials)
				expect(JSON.stringify(created.body)).not.toContain("release-token")

				yield* call(apiFetch, "POST", `/v1/automations/${created.body.id}/run`)
				const runs = yield* settledRuns(apiFetch, created.body.id, 1)
				const started = runs.body.data[0]
				expect(started?.status).toBe("started")
				const session = yield* call<{ machine_credentials: unknown }>(
					apiFetch,
					"GET",
					`/v1/sessions/${started?.session_id}`,
				)
				expect(session.body.machine_credentials).toEqual([
					{ credential_id: cli.body.id, vault_id: vault.body.id, env: "GH_TOKEN" },
				])

				const cleared = yield* call<{ machine_credentials: unknown }>(
					apiFetch,
					"POST",
					`/v1/automations/${created.body.id}`,
					{ machine_credentials: [] },
				)
				expect(cleared.status).toBe(200)
				expect(cleared.body.machine_credentials).toEqual([])
			}),
		))

	it("runs on request in a new session that receives the automation's message", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id

				const first = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
				expect(first.status).toBe(201)
				expect(first.body).toEqual({
					type: "automation_run",
					id: `arun_${id}_1`,
					automation_id: id,
					run: 1,
					status: "queued",
					trigger: { type: "manual" },
					session_id: `sess_${id}_1`,
				})

				const afterFirst = yield* settledRuns(apiFetch, id, 1)
				const recorded = afterFirst.body.data[0]
				if (recorded === undefined) {
					throw new Error("The first admitted run is missing from its history.")
				}
				expect(recorded).toMatchObject({
					run: 1,
					status: "started",
					trigger: { type: "manual" },
					agent: { id: agentId, version: 1 },
					session_id: `sess_${id}_1`,
					error: null,
				})
				for (const [path, status] of [
					[`/v1/automation_runs/arun_${id}_02`, 404],
					[`/v1/automation_runs/arun_${id}_2`, 404],
					[`/v1/automations/${id}/runs/2`, 404],
					[`/v1/automations/auto_missing/runs/1`, 404],
					[`/v1/automations/${id}/runs/0`, 400],
					[`/v1/automations/${id}/runs/1.5`, 400],
					[`/v1/automations/${id}/runs/1.00000000000000001`, 400],
					[`/v1/automations/${id}/runs/01`, 400],
				] as const) {
					const missing = yield* call<ErrorBody>(apiFetch, "GET", path)
					expect([path, missing.status]).toEqual([path, status])
				}
				yield* waitForSession(
					apiFetch,
					`sess_${id}_1`,
					(session) => session.status === "idle" && session.turn === 1,
				)
				const firstHistory = yield* settledRuns(apiFetch, id, 1)
				const firstResult = firstHistory.body.data[0]
				expect(firstResult?.first_turn).toMatchObject({
					status: "completed",
					stop_reason: "end_turn",
				})
				const one = yield* call<RunBody>(apiFetch, "GET", `/v1/automations/${id}/runs/1`)
				expect([one.status, one.body]).toEqual([200, firstResult])
				const byId = yield* call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${first.body.id}`)
				expect([byId.status, byId.body]).toEqual([200, firstResult])
				const session = yield* call<{
					agent: { id: string; version: number }
					environment_id: string
					title: string
				}>(apiFetch, "GET", `/v1/sessions/sess_${id}_1`)
				expect(session.body).toMatchObject({
					agent: { id: agentId, version: 1 },
					environment_id: environmentId,
					title: "Morning report",
				})
				const events = yield* call<{
					data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
				}>(apiFetch, "GET", `/v1/sessions/sess_${id}_1/events`)
				expect(
					events.body.data
						.filter((event) => event.type === "user.message" || event.type === "agent.message")
						.map((event) => [event.type, event.content?.[0]?.text]),
				).toEqual([
					["user.message", "Write the morning report."],
					["agent.message", "Done: Write the morning report."],
				])

				yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
				yield* waitForSession(
					apiFetch,
					`sess_${id}_2`,
					(session) => session.status === "idle" && session.turn === 1,
				)
				const afterSecond = yield* settledRuns(apiFetch, id, 2)
				const second = yield* call<RunBody>(apiFetch, "GET", `/v1/automations/${id}/runs/2`)
				expect([second.status, second.body]).toEqual([200, afterSecond.body.data[1]])
				expect(afterSecond.body.data.map((entry) => [entry.run, entry.session_id])).toEqual([
					[1, `sess_${id}_1`],
					[2, `sess_${id}_2`],
				])
				const newestFirst = yield* call<{ data: ReadonlyArray<RunBody> }>(
					apiFetch,
					"GET",
					`/v1/automations/${id}/runs`,
				)
				expect(newestFirst.body.data.map((entry) => entry.run)).toEqual([2, 1])
				const oldestFirst = yield* call<{
					data: ReadonlyArray<RunBody>
					next_page: string | null
				}>(apiFetch, "GET", `/v1/automations/${id}/runs?order=asc&limit=1`)
				expect(oldestFirst.body.data.map((entry) => entry.run)).toEqual([1])
				expect(oldestFirst.body.next_page).not.toBeNull()
				const rest = yield* call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
					apiFetch,
					"GET",
					`/v1/automations/${id}/runs?order=asc&limit=1&page=${oldestFirst.body.next_page}`,
				)
				expect(rest.body.data.map((entry) => entry.run)).toEqual([2])

				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(fetched.body.run_count).toBe(2)
				expect(fetched.body.last_run_at).not.toBeNull()
			}),
		))

	it("pages global automation runs with filters across multiple owners", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const ids: Array<string> = []
				for (const index of [0, 1, 2, 3]) {
					const made = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: `Report ${index}`,
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write the report."),
						schedule: weekdayMornings,
					})
					expect(made.status).toBe(201)
					ids.push(made.body.id)
					const count = index === 0 ? 4 : 1
					for (let run = 0; run < count; run++) {
						const queued = yield* call<RunBody>(
							apiFetch,
							"POST",
							`/v1/automations/${made.body.id}/run`,
						)
						expect(queued.status).toBe(201)
					}
					yield* settledRuns(apiFetch, made.body.id, count)
				}
				const owner = ids[0]!
				const base = "/v1/automation_runs?trigger_type=manual&has_error=false"
				const oneOwner = `${base}&automation_id=${owner}`
				const read = Effect.fnUntraced(function* (path: string) {
					const page = yield* call<{
						readonly data: ReadonlyArray<RunBody>
						readonly next_page: string | null
					}>(apiFetch, "GET", path)
					expect(page.status).toBe(200)
					return page.body
				})
				const first = yield* read(`${oneOwner}&limit=1`)
				expect(first.data.map(({ run }) => run)).toEqual([4])
				expect(first.next_page).not.toBeNull()
				const rest = yield* read(`${oneOwner}&limit=4&page=${encodeURIComponent(first.next_page!)}`)
				expect(rest.data.map(({ run }) => run)).toEqual([3, 2, 1])
				expect(rest.next_page).toBeNull()
				const four = yield* read(`${oneOwner}&limit=4`)
				expect(four.data.map(({ run }) => run)).toEqual([4, 3, 2, 1])
				const mixed = yield* read(`${base}&limit=7`)
				expect([...new Set(mixed.data.map(({ automation_id }) => automation_id))].sort()).toEqual(
					[...ids].sort(),
				)
				expect(mixed.next_page).toBeNull()

				const empty = yield* read(
					`/v1/automation_runs?automation_id=${owner}&trigger_type=schedule`,
				)
				expect(empty).toEqual({ data: [], next_page: null })
			}),
		))

	it(
		"tracks first_turn across either run lookup and refuses unissued runs immediately",
		{ timeout: 20_000 },
		() => {
			const entered = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			return run(
				(apiFetch) =>
					Effect.gen(function* () {
						const { agentId, environmentId } = yield* prerequisites(apiFetch)
						const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
							name: "Report",
							agent: agentId,
							environment_id: environmentId,
							initial_events: message("Write the report."),
							schedule: weekdayMornings,
						})
						const id = created.body.id
						const numbered = (automation: string, run: number) =>
							`/v1/automations/${automation}/runs/${run}`
						const byId = (run: string) => `/v1/automation_runs/${run}`
						const lookup = <B>(path: string) => call<B>(apiFetch, "GET", path)
						for (const path of [
							numbered("auto_missing", 1),
							byId("arun_auto_missing_1"),
							numbered(id, 2),
							byId(`arun_${id}_2`),
						]) {
							expect((yield* lookup<ErrorBody>(path)).status, path).toBe(404)
						}
						const key = { "idempotency-key": "test-run-read-retry" }
						const queued = yield* call<RunBody>(
							apiFetch,
							"POST",
							`/v1/automations/${id}/run`,
							undefined,
							key,
						)
						expect(queued.body).toMatchObject({
							status: "queued",
							run: 1,
							session_id: `sess_${id}_1`,
						})
						yield* Effect.promise(() => entered.promise)
						const started = yield* lookup<RunBody>(byId(queued.body.id)).pipe(
							Effect.repeat({
								while: ({ body }) => body.first_turn?.status !== "running",
								schedule: Schedule.spaced("20 millis"),
								times: 20,
							}),
						)
						expect(started.body).toMatchObject({
							status: "started",
							session_id: queued.body.session_id,
							first_turn: { status: "running" },
						})
						release.resolve()
						yield* waitForSession(apiFetch, `sess_${id}_1`, (session) => session.status === "idle")
						const numberedRun = yield* lookup<RunBody>(numbered(id, queued.body.run)).pipe(
							Effect.repeat({
								while: ({ body }) => body.first_turn?.status !== "completed",
								schedule: Schedule.spaced("20 millis"),
								times: 20,
							}),
						)
						const { first_turn: runningTurn, ...startedReport } = started.body
						const { first_turn: completedTurn, ...numberedReport } = numberedRun.body
						expect(numberedRun.status).toBe(200)
						expect(numberedReport).toEqual(startedReport)
						expect(completedTurn).toMatchObject({ status: "completed" })
						expect(completedTurn?.event_seq).toBeGreaterThan(runningTurn?.event_seq ?? 0)
						expect(
							(yield* (yield* AutomationClient).forAutomation(id).getDetails()).runs_count,
						).toBe(1)
					}).pipe(Effect.ensuring(Effect.sync(() => release.resolve()))),
				undefined,
				undefined,
				undefined,
				undefined,
				{
					respond: async (model) => {
						entered.resolve()
						await release.promise
						return makeAssistantReply(model, null, "The report is complete.", 4, 2)
					},
				},
			)
		},
	)

	it("blocks delivery replay once deletion commits while preserving earlier reruns and other runs", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Delivery replay",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Review the input."),
					start: "done",
					nodes: { done: { type: "end", result: "{{trigger.body.item}}" } },
				})
				expect(saved.status).toBe(201)
				const id = AutomationId.make(saved.body.id)
				const start = (item: string) =>
					call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run_with_input`, {
						input: { item },
					})
				const first = yield* start("first")
				const second = yield* start("second")
				for (const accepted of [first, second]) {
					expect(accepted, JSON.stringify(accepted.body)).toMatchObject({ status: 201 })
				}
				const firstRun = `/v1/automation_runs/${first.body.id}`
				const secondRun = `/v1/automation_runs/${second.body.id}`
				for (const path of [firstRun, secondRun]) {
					const finished = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
					expect(finished, JSON.stringify(finished.body)).toMatchObject({
						status: 200,
						body: { status: "succeeded" },
					})
				}

				const earlier = yield* call<RunBody>(apiFetch, "POST", `${firstRun}/rerun?start=done`)
				expect(earlier.status).toBe(201)
				expect(earlier.body.run).toBe(3)
				const earlierDelivery = `/v1/automation_runs/${earlier.body.id}/delivery`

				expect((yield* call(apiFetch, "DELETE", `${firstRun}/delivery`)).status).toBe(200)
				expect((yield* call(apiFetch, "GET", `${firstRun}/delivery`)).status).toBe(404)
				const rejected = yield* call<ErrorBody>(apiFetch, "POST", `${firstRun}/rerun?start=done`)
				expect(rejected.status).toBe(409)
				expect((yield* (yield* AutomationClient).forAutomation(id).getDetails()).runs_count).toBe(3)
				expect((yield* call(apiFetch, "GET", earlierDelivery)).body).toMatchObject({
					body: { item: "first" },
				})

				const other = yield* call<RunBody>(apiFetch, "POST", `${secondRun}/rerun?start=done`)
				expect(other.status).toBe(201)
				expect(other.body.run).toBe(4)
				expect(
					(yield* call(apiFetch, "GET", `/v1/automation_runs/${other.body.id}/delivery`)).body,
				).toMatchObject({ body: { item: "second" } })
			}),
		))

	it("acknowledges a repeated delivery deletion idempotently", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Previously erased delivery",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Review the input."),
					start: "done",
					nodes: { done: { type: "end" } },
				})
				expect(saved.status).toBe(201)
				const id = AutomationId.make(saved.body.id)
				const accepted = yield* call<RunBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/run_with_input`,
					{
						input: { item: "the original input" },
					},
				)
				expect(accepted.status).toBe(201)
				const runPath = `/v1/automation_runs/${accepted.body.id}`
				const previousResult = yield* readSettledRun(call<RunBody>(apiFetch, "GET", runPath))
				expect(previousResult.body.status).toBe("succeeded")
				const delivery = `${runPath}/delivery`
				expect(yield* call(apiFetch, "DELETE", delivery)).toEqual({
					status: 200,
					body: { deleted: true },
				})
				expect((yield* call(apiFetch, "GET", delivery)).status).toBe(404)
				expect(yield* call(apiFetch, "DELETE", delivery)).toEqual({
					status: 200,
					body: { deleted: true },
				})
				expect(yield* call(apiFetch, "GET", runPath)).toEqual(previousResult)
			}),
		))

	it("replays the original run and session for the same key, including after later runs", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Idempotent report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				const trigger = (key?: string) =>
					call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${id}/run`,
						undefined,
						key === undefined ? {} : { "idempotency-key": key },
					)
				const [first, duplicate] = yield* Effect.all([trigger("same-key"), trigger("same-key")], {
					concurrency: "unbounded",
				})
				expect(first.status).toBe(201)
				expect(first.body).toMatchObject({ run: 1, session_id: `sess_${id}_1` })
				expect(duplicate).toEqual(first)
				const afterFirst = yield* settledRuns(apiFetch, id, 1)
				expect(afterFirst.body.data.map((entry) => entry.session_id)).toEqual([
					first.body.session_id,
				])

				const unkeyed = yield* trigger()
				expect(unkeyed.body).toMatchObject({ run: 2, session_id: `sess_${id}_2` })
				expect(yield* trigger("same-key")).toEqual(first)
				const another = yield* trigger("another-key")
				expect(another.body).toMatchObject({ run: 3, session_id: `sess_${id}_3` })
				const history = yield* settledRuns(apiFetch, id, 3)
				expect(history.body.data.map((entry) => [entry.run, entry.session_id])).toEqual(
					[first, unkeyed, another].map(({ body }) => [body.run, body.session_id]),
				)
				type RunPage = {
					readonly data: ReadonlyArray<{ readonly id: string }>
					readonly next_page: string | null
				}
				const runs = `/v1/automation_runs?automation_id=${id}`
				const manual = `${runs}&has_error=false&trigger_type=manual`
				const page = yield* call<RunPage>(apiFetch, "GET", `${manual}&limit=1`)
				expect(page.status).toBe(200)
				expect(page.body.data.map(({ id }) => id)).toEqual([another.body.id])
				const rest = yield* call<RunPage>(
					apiFetch,
					"GET",
					`${manual}&page=${encodeURIComponent(page.body.next_page!)}`,
				)
				expect(rest.body.data.map(({ id }) => id)).toEqual([unkeyed.body.id, first.body.id])
				expect(rest.body.next_page).toBeNull()
				const schedule = yield* call<RunPage>(apiFetch, "GET", `${runs}&trigger_type=schedule`)
				expect(schedule.body).toEqual({ data: [], next_page: null })
				const wrongOwner = yield* call(apiFetch, "GET", `${runs}&page=arun_auto_another_1`)
				expect(wrongOwner.status).toBe(400)
			}),
		))

	it("gives each of several concurrent run requests its own run number", { timeout: 20_000 }, () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				const requested = yield* Effect.forEach(
					Array.from({ length: 25 }),
					() => call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`),
					{ concurrency: 25 },
				)
				expect(requested.map((entry) => entry.status)).toEqual(
					Array.from({ length: 25 }, () => 201),
				)
				const numbers = requested.map((entry) => entry.body.run).toSorted((a, b) => a - b)
				expect(numbers).toEqual(Array.from({ length: 25 }, (_, index) => index + 1))

				const settled = yield* settledRuns(apiFetch, id, 25)
				expect(
					settled.body.data.map((entry) => [entry.run, entry.status, entry.session_id]),
				).toEqual(numbers.map((number) => [number, "started", `sess_${id}_${number}`]))
			}),
		),
	)

	it("accepts named GMT aliases and serves a sparse schedule's next firings without recomputing them", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const create = (expression: string, timezone: string) =>
					call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Morning report",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write the morning report."),
						schedule: { type: "cron", expression, timezone },
					})
				for (const timezone of ["GMT+0", "GMT-0"]) {
					const created = yield* create("0 9 * * *", timezone)
					expect([timezone, created.status]).toEqual([timezone, 201])
				}
				const sparse = yield* create("59 23 29 2 */7", "America/New_York")
				expect(sparse.status).toBe(201)
				expect(sparse.body.upcoming_runs_at).toHaveLength(5)
				for (let read = 0; read < 20; read++) {
					const fetched = yield* call<AutomationBody>(
						apiFetch,
						"GET",
						`/v1/automations/${sparse.body.id}`,
					)
					expect(fetched.body.upcoming_runs_at).toEqual(sparse.body.upcoming_runs_at)
				}
			}),
		))

	it("answers a lifecycle request that changes nothing at once, after a run has been recorded", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				yield* call(apiFetch, "POST", `/v1/automations/${id}/run`)
				yield* settledRuns(apiFetch, id, 1)
				const unpaused = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/unpause`,
				)
				expect([unpaused.status, unpaused.body.status]).toEqual([200, "active"])

				yield* call(apiFetch, "POST", `/v1/automations/${id}/pause`)
				yield* call(apiFetch, "POST", `/v1/automations/${id}/run`)
				yield* settledRuns(apiFetch, id, 2)
				const pausedAgain = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/pause`,
				)
				expect([pausedAgain.status, pausedAgain.body.status]).toEqual([200, "paused"])
			}),
		))

	it("keeps an edit and an archive that land while a pause or unpause is under way", () => {
		let meanwhile: Effect.Effect<unknown> = Effect.void
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Before",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Report."),
					})
					const url = `/v1/automations/${created.body.id}`
					meanwhile = Effect.orDie(call(apiFetch, "POST", url, { name: "After" }))
					const paused = yield* call<AutomationBody>(apiFetch, "POST", `${url}/pause`)
					expect(paused.body).toMatchObject({ name: "After", revision: 2, status: "paused" })
					meanwhile = Effect.orDie(call(apiFetch, "POST", `${url}/archive`))
					expect((yield* call(apiFetch, "POST", `${url}/unpause`)).status).toBe(409)
					expect((yield* call(apiFetch, "GET", url)).body).toMatchObject({ status: "archived" })
				}),
			undefined,
			undefined,
			undefined,
			undefined,
			{
				wrapAutomationClient: (client) => ({
					...client,
					forAutomation: (id) => ({
						...client.forAutomation(id),
						getRecord: (cursorKeys) =>
							client
								.forAutomation(id)
								.getRecord(cursorKeys)
								.pipe(
									Effect.tap(() => {
										const now = meanwhile
										meanwhile = Effect.void
										return now
									}),
								),
					}),
				}),
			},
		)
	})

	it("pauses, unpauses and archives, and refuses changes once archived", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id

				const paused = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}/pause`)
				expect(paused.status).toBe(200)
				expect(paused.body).toMatchObject({
					status: "paused",
					pause_reason: "manual",
					upcoming_runs_at: [],
				})
				const pausedAgain = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/pause`,
				)
				expect(pausedAgain.body.status).toBe("paused")

				const whilePaused = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
				expect(whilePaused.status).toBe(201)
				expect(whilePaused.body.run).toBe(1)

				const unpaused = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/unpause`,
				)
				expect(unpaused.body).toMatchObject({ status: "active", pause_reason: null })
				expect(unpaused.body.upcoming_runs_at).toHaveLength(5)

				const archived = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/archive`,
				)
				expect(archived.body.status).toBe("archived")
				expect(archived.body.archived_at).not.toBeNull()
				expect(archived.body.upcoming_runs_at).toEqual([])
				const listed = yield* call(apiFetch, "GET", "/v1/automations?include_archived=true")
				expect(listed.body).toEqual({ data: [archived.body], next_page: null })

				for (const action of ["pause", "unpause", "run"]) {
					const refused = yield* call<ErrorBody>(
						apiFetch,
						"POST",
						`/v1/automations/${id}/${action}`,
					)
					expect([action, refused.status, refused.body.error.type]).toEqual([
						action,
						409,
						"conflict_error",
					])
				}
				const archivedAgain = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/archive`,
				)
				expect(archivedAgain.status).toBe(200)
			}),
		))

	it("lists automations a page at a time in either order, by agent, with or without archived ones", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const otherAgent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
					name: "Other",
					model: "gpt-4o-mini",
				})
				const empty = yield* call<ListBody>(apiFetch, "GET", "/v1/automations")
				expect(empty).toEqual({
					status: 200,
					body: { data: [], next_page: null },
				})
				const ids: Array<string> = []
				for (const [name, agent] of [
					["First", agentId],
					["Second", agentId],
					["Third", otherAgent.body.id],
				] as const) {
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name,
						agent,
						environment_id: environmentId,
						initial_events: message(`Run ${name}.`),
						schedule: weekdayMornings,
					})
					ids.push(created.body.id)
				}
				const all = yield* listed(apiFetch, "", 3)
				const order = all.body.data.map((automation) => automation.id)
				expect(order.toSorted()).toEqual(ids.toSorted())
				expect(all.body).toMatchObject({ next_page: null })
				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${ids[0]}`)
				expect(all.body.data.find((automation) => automation.id === ids[0])).toEqual(fetched.body)

				const pages = (query: string) =>
					Effect.gen(function* () {
						const seen: Array<string> = []
						let token: string | null = null
						do {
							const cursor: string = token === null ? "" : `&page=${encodeURIComponent(token)}`
							const page = yield* call<ListBody>(
								apiFetch,
								"GET",
								`/v1/automations?limit=1${query}${cursor}`,
							)
							seen.push(...page.body.data.map((automation) => automation.id))
							token = page.body.next_page
						} while (token !== null)
						return seen
					})
				expect(yield* pages("")).toEqual(order)
				expect(yield* pages("&order=asc")).toEqual(order.toReversed())

				const byAgent = yield* call<ListBody>(
					apiFetch,
					"GET",
					`/v1/automations?agent_id=${agentId}`,
				)
				expect(byAgent.body.data.map((automation) => automation.id).toSorted()).toEqual(
					ids.slice(0, 2).toSorted(),
				)

				yield* call(apiFetch, "POST", `/v1/automations/${ids[1]}`, { agent: otherAgent.body.id })
				const stayed = yield* listed(apiFetch, `?agent_id=${agentId}`, 1)
				expect(stayed.body.data.map((automation) => automation.id)).toEqual([ids[0]])
				const moved = yield* listed(apiFetch, `?agent_id=${otherAgent.body.id}`, 2)
				expect(moved.body.data.map((automation) => automation.id).toSorted()).toEqual(
					ids.slice(1).toSorted(),
				)

				yield* call(apiFetch, "POST", `/v1/automations/${ids[1]}/pause`)
				yield* call(apiFetch, "POST", `/v1/automations/${ids[0]}/archive`)
				const remaining = yield* listed(apiFetch, "", 2)
				expect(
					Object.fromEntries(
						remaining.body.data.map((automation) => [automation.id, automation.status]),
					),
				).toEqual({ [String(ids[1])]: "paused", [String(ids[2])]: "active" })
				const withArchived = yield* call<ListBody>(
					apiFetch,
					"GET",
					"/v1/automations?include_archived=true",
				)
				expect(withArchived.body.data.map((automation) => automation.id)).toEqual(order)
				expect(withArchived.body.data.find((automation) => automation.id === ids[0])?.status).toBe(
					"archived",
				)
			}),
		))

	it(
		"combines literal Automation name search with the agent and archive filters",
		{ tags: ["acceptance"] },
		() =>
			run((apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const otherAgent = yield* call<{ id: string }>(apiFetch, "POST", "/v1/agents", {
						name: "Other catalog agent",
						model: "gpt-4o-mini",
					})
					const create = (name: string, agent = agentId) =>
						call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
							name,
							agent,
							environment_id: environmentId,
							initial_events: message("Review the reading list."),
						})
					const archived = yield* create("Café %_ North")
					const renamed = yield* create("Evening reading list")
					yield* create("Café %_ Another agent", otherAgent.body.id)
					yield* create("Café ABC Decoy")
					const changed = yield* call<AutomationBody>(
						apiFetch,
						"POST",
						`/v1/automations/${renamed.body.id}`,
						{
							revision: renamed.body.revision,
							name: "Café %_ South",
						},
					)
					expect(changed.status).toBe(200)
					expect(
						(yield* call(apiFetch, "POST", `/v1/automations/${archived.body.id}/archive`)).status,
					).toBe(200)
					const query = new URLSearchParams({ name: "  cafe\u0301 %_ ", agent_id: agentId })
					const list = () => call<ListBody>(apiFetch, "GET", `/v1/automations?${query}`)
					const active = yield* list()
					expect(active.status).toBe(200)
					expect(active.body.data.map(({ id }) => id)).toEqual([renamed.body.id])
					query.set("include_archived", "true")
					expect((yield* list()).body.data.map(({ id }) => id).toSorted()).toEqual(
						[archived.body.id, renamed.body.id].toSorted(),
					)
					query.set("name", "Evening reading list")
					expect((yield* list()).body).toEqual({ data: [], next_page: null })
				}),
			),
	)

	it("patches workflow metadata without changing the saved graph", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const body = {
					name: "Tagged report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the report."),
				}
				const plain = yield* call<{ metadata: unknown }>(apiFetch, "POST", "/v1/automations", body)
				expect(plain.body.metadata).toEqual({})
				const graph = {
					start: "finish",
					nodes: { finish: { type: "end", result: "The tagged workflow finished." } },
				}
				const created = yield* call<{ id: string; revision: number; metadata: unknown }>(
					apiFetch,
					"POST",
					"/v1/automations",
					{ ...body, ...graph, metadata: { a: "1", ticket: "OPS-1" } },
				)
				expect(created.status).toBe(201)
				expect(created.body).toMatchObject({ ...graph, metadata: { a: "1", ticket: "OPS-1" } })
				const path = `/v1/automations/${created.body.id}`
				expect((yield* call<{ metadata: unknown }>(apiFetch, "GET", path)).body.metadata).toEqual({
					a: "1",
					ticket: "OPS-1",
				})

				const patched = yield* call<{ revision: number; metadata: unknown }>(
					apiFetch,
					"POST",
					path,
					{ metadata: { a: null, b: "2" } },
				)
				expect(patched.status).toBe(200)
				expect(patched.body).toMatchObject({ ...graph, metadata: { b: "2", ticket: "OPS-1" } })
				expect(patched.body.revision).toBe(created.body.revision + 1)

				const tooMany = Object.fromEntries(
					Array.from({ length: 17 }, (_, index) => [`k${index}`, "v"]),
				)
				expect((yield* call(apiFetch, "POST", path, { metadata: tooMany })).status).toBe(400)

				const cleared = yield* call<{ metadata: unknown }>(apiFetch, "POST", path, {
					metadata: null,
				})
				expect(cleared.status).toBe(200)
				expect(cleared.body.metadata).toEqual({})
				expect(cleared.body).toMatchObject(graph)
			}),
		))

	it("updates the fields it is given, keeps the rest, and runs later sessions with the update", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					description: "Every weekday morning.",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				expect(created.body.description).toBe("Every weekday morning.")

				const renamed = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					name: "Weekday report",
				})
				expect(renamed.status).toBe(200)
				const revisionOf = (yield* AutomationClient)
					.forAutomation(id)
					.getDetails()
					.pipe(Effect.map((found) => found.revision))
				const again = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					name: "Weekday report",
				})
				expect([again.status, again.body]).toEqual([200, renamed.body])
				expect(yield* revisionOf).toBe(2)
				expect(renamed.body).toEqual({
					...created.body,
					name: "Weekday report",
					revision: 2,
					updated_at: renamed.body.updated_at,
				})

				const stale = yield* call<ErrorBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					revision: created.body.revision,
					description: "Replace with a stale edit.",
				})
				expect(stale.status).toBe(409)
				expect(stale.body.error.message).toContain("revision conflict")

				const noon = { type: "cron", expression: "0 13 * * *", timezone: "UTC" }
				const changed = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					revision: renamed.body.revision,
					description: null,
					agent: { type: "agent", id: agentId, version: 1 },
					initial_events: message("Write the noon report."),
					schedule: noon,
				})
				expect(changed.status).toBe(200)
				expect(changed.body).toMatchObject({
					name: "Weekday report",
					description: null,
					agent: { id: agentId, version: 1 },
					environment_id: environmentId,
					initial_events: message("Write the noon report."),
					schedule: noon,
					status: "active",
				})
				expect(changed.body.upcoming_runs_at).toEqual([
					"2026-01-05T13:00:00.000Z",
					"2026-01-06T13:00:00.000Z",
					"2026-01-07T13:00:00.000Z",
					"2026-01-08T13:00:00.000Z",
					"2026-01-09T13:00:00.000Z",
				])
				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(fetched.body).toEqual(changed.body)
				expect(yield* revisionOf).toBe(3)

				yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
				yield* settledRuns(apiFetch, id, 1)
				yield* waitForSession(
					apiFetch,
					`sess_${id}_1`,
					(session) => session.status === "idle" && session.turn === 1,
				)
				const session = yield* call<{ title: string }>(apiFetch, "GET", `/v1/sessions/sess_${id}_1`)
				expect(session.body.title).toBe("Weekday report")
				const events = yield* call<{
					data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
				}>(apiFetch, "GET", `/v1/sessions/sess_${id}_1/events`)
				expect(
					events.body.data
						.filter((event) => event.type === "user.message")
						.map((event) => event.content?.[0]?.text),
				).toEqual(["Write the noon report."])
			}),
		))

	it("advances revision on guarded edits, skips no-ops, and keeps paused schedules unarmed", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const first = yield* prerequisites(apiFetch)
				const second = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Report",
					agent: first.agentId,
					environment_id: first.environmentId,
					initial_events: message("Write the report."),
					schedule: { type: "cron", expression: "0 15 * * *", timezone: "UTC" },
				})
				expect(created.status).toBe(201)
				const id = AutomationId.make(created.body.id)
				const path = `/v1/automations/${id}`
				const automations = yield* AutomationClient
				const cases = [
					{ label: "name", body: { name: "Renamed" }, revision: 2 },
					{ label: "description", body: { description: "Daily" }, revision: 3 },
					{
						label: "environment",
						body: { environment_id: second.environmentId },
						revision: 4,
					},
					{
						label: "agent",
						body: { agent: second.agentId },
						revision: 5,
					},
					{
						label: "agent version",
						body: { agent: { type: "agent", id: second.agentId, version: 2 } },
						revision: 6,
					},
					{
						label: "timezone",
						body: { schedule: { timezone: "Europe/Paris" } },
						revision: 7,
					},
					{
						label: "expression",
						body: { schedule: { expression: "0 14 * * *" } },
						revision: 8,
					},
					{
						label: "unchanged schedule",
						body: { schedule: { expression: "0 14 * * *", timezone: "Europe/Paris" } },
						revision: 8,
					},
				] as const
				let revision = created.body.revision
				for (const expected of cases) {
					if (expected.label === "agent version") {
						const upgraded = yield* call(apiFetch, "POST", `/v1/agents/${second.agentId}`, {
							version: 1,
							system: "Use the current data.",
						})
						expect(upgraded.status).toBe(200)
					}
					const next = yield* call<AutomationBody>(apiFetch, "POST", path, {
						revision,
						...expected.body,
					})
					expect([next.status, next.body.revision], expected.label).toEqual([
						200,
						expected.revision,
					])
					expect((yield* automations.forAutomation(id).getDetails()).revision, expected.label).toBe(
						expected.revision,
					)
					revision = expected.revision
				}
				const stale = yield* call(apiFetch, "POST", path, {
					revision: revision - 1,
					schedule: { expression: "0 16 * * *" },
				})
				expect(stale.status).toBe(409)
				expect((yield* automations.forAutomation(id).getDetails()).revision).toBe(revision)

				const paused = yield* call<AutomationBody>(apiFetch, "POST", `${path}/pause`)
				const pausedEdit = yield* call<AutomationBody>(apiFetch, "POST", path, {
					revision: paused.body.revision,
					schedule: { expression: "30 14 * * *" },
				})
				expect([
					pausedEdit.status,
					pausedEdit.body.status,
					pausedEdit.body.upcoming_runs_at,
				]).toEqual([200, "paused", []])
				expect(yield* automations.forAutomation(id).getDetails()).toMatchObject({
					revision: revision + 1,
					runs_count: 0,
				})
			}),
		))

	it("keeps both of two concurrent updates that change different fields", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				const afternoon = { type: "cron", expression: "0 13 * * *", timezone: "UTC" }
				const [renamed, rescheduled] = yield* Effect.all(
					[
						call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, { name: "Renamed" }),
						call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
							schedule: afternoon,
						}),
					],
					{ concurrency: "unbounded" },
				)
				expect([renamed.status, rescheduled.status]).toEqual([200, 200])
				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(fetched.body).toMatchObject({ name: "Renamed", schedule: afternoon })
			}),
		))

	it("applies guarded and unguarded edits and refuses stale or archived edits", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "A",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				yield* call(apiFetch, "POST", `/v1/automations/${id}`, { name: "B" })

				const guarded = { revision: 2, description: "Changed at revision two" }
				const applied = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}`,
					guarded,
				)
				expect(applied.status).toBe(200)
				expect(applied.body).toMatchObject({
					revision: 3,
					name: "B",
					description: guarded.description,
				})
				expect(
					(yield* call(apiFetch, "POST", `/v1/automations/${id}`, { ...guarded, revision: 4 }))
						.status,
				).toBe(409)
				expect((yield* call(apiFetch, "POST", `/v1/automations/${id}`, guarded)).status).toBe(409)

				const back = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					name: "A",
				})
				expect([back.status, back.body.name]).toEqual([200, "A"])
				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(fetched.body.name).toBe("A")

				yield* call(apiFetch, "POST", `/v1/automations/${id}/archive`)
				const archived = yield* call<ErrorBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					name: "A",
				})
				expect([archived.status, archived.body.error.type]).toEqual([409, "conflict_error"])
			}),
		))

	it("reports the committed revision for both no-op and advancing edits", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const graph = {
					start: "done",
					nodes: { done: { type: "end", result: "Review complete." } },
				} as const
				const schedule = { type: "once", at: "2026-01-06T09:00:00.000Z" } as const
				const { status: createdStatus, body: created } = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					{
						name: "Morning report",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Report."),
						...graph,
						schedule,
					},
				)
				expect(createdStatus).toBe(201)
				expect(created).toMatchObject({ ...graph, schedule, revision: 1 })
				const path = "/v1/automations/" + created.id
				for (const [name, revision] of [
					["Morning report", 1],
					["Afternoon report", 2],
				] as const) {
					const result = yield* call(apiFetch, "POST", path, { name, revision: 1 })
					expect(result).toMatchObject({
						status: 200,
						body: { id: created.id, type: "automation", name, revision, ...graph, schedule },
					})
					expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ name, revision })
				}
				expect(
					(yield* call(apiFetch, "POST", path, { revision: 1, name: "Stale edit" })).status,
				).toBe(409)
			}),
		))

	it("changes the cron expression and the timezone separately, keeping both of two concurrent edits", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				const zoned = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					schedule: { timezone: "Europe/London" },
				})
				expect(zoned.body.schedule).toEqual({ ...weekdayMornings, timezone: "Europe/London" })
				yield* Effect.all(
					[
						call(apiFetch, "POST", `/v1/automations/${id}`, {
							schedule: { timezone: "Asia/Tokyo" },
						}),
						call(apiFetch, "POST", `/v1/automations/${id}`, {
							schedule: { expression: "0 13 * * *" },
						}),
					],
					{ concurrency: "unbounded" },
				)
				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(fetched.body.schedule).toEqual({
					type: "cron",
					expression: "0 13 * * *",
					timezone: "Asia/Tokyo",
				})
			}),
		))

	it("updates a paused automation without starting it, and refuses what it cannot update", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				yield* call(apiFetch, "POST", `/v1/automations/${id}/pause`)
				const noon = { type: "cron", expression: "0 13 * * *", timezone: "UTC" }
				const paused = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					schedule: noon,
				})
				expect(paused.body).toMatchObject({
					status: "paused",
					schedule: noon,
					upcoming_runs_at: [],
				})
				const unpaused = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/unpause`,
				)
				expect(unpaused.body.upcoming_runs_at[0]).toBe("2026-01-05T13:00:00.000Z")

				const refusals: ReadonlyArray<readonly [string, unknown, number]> = [
					["/v1/automations/auto_missing", { name: "x" }, 404],
					[
						`/v1/automations/${id}`,
						{ schedule: { type: "cron", expression: "* * * * *", timezone: "UTC" } },
						400,
					],
					[`/v1/automations/${id}`, { agent: "agent_missing" }, 404],
					[`/v1/automations/${id}`, { agent: { type: "agent", id: agentId, version: 9 } }, 404],
					[`/v1/automations/${id}`, { environment_id: "env_missing" }, 404],
					[`/v1/automations/${id}`, { initial_events: [] }, 400],
					[`/v1/automations/${id}`, { name: "" }, 400],
					[`/v1/automations/${id}`, { description: "x".repeat(2049) }, 400],
				]
				for (const [path, body, status] of refusals) {
					const refused = yield* call<ErrorBody>(apiFetch, "POST", path, body)
					expect([path, body, refused.status]).toEqual([path, body, status])
				}
				const unchanged = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(unchanged.body).toEqual(unpaused.body)

				yield* call(apiFetch, "POST", `/v1/automations/${id}/archive`)
				const archived = yield* call<ErrorBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					name: "Too late",
				})
				expect([archived.status, archived.body.error.type]).toEqual([409, "conflict_error"])
				const unusable = yield* call<ErrorBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					schedule: { timezone: "Mars/Olympus" },
				})
				expect(unusable.status).toBe(400)
			}),
		))

	it("pauses itself when a run cannot start because its agent was archived", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				yield* archiveUsedAgent(agentId, [id])
				const queued = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)

				const runs = yield* settledRuns(apiFetch, id, 1)
				expect(runs.body.data[0]).toMatchObject({
					run: 1,
					status: "failed",
					agent: { id: agentId, version: 1 },
					session_id: null,
					error: { type: "agent_unavailable" },
				})
				expect(runs.body.data[0]?.steps).toMatchObject([
					{ type: "agent", exit: "error", error: runs.body.data[0]?.error },
				])
				for (const path of [
					`/v1/automation_runs/${queued.body.id}`,
					`/v1/automations/${id}/runs/${queued.body.run}`,
				]) {
					const failed = yield* call<RunBody>(apiFetch, "GET", path)
					expect([failed.status, failed.body]).toEqual([200, runs.body.data[0]])
				}
				const fetched = yield* call<AutomationBody>(apiFetch, "GET", `/v1/automations/${id}`)
				expect(fetched.body).toMatchObject({
					status: "paused",
					pause_reason: "agent_unavailable",
				})
				const session = yield* call<ErrorBody>(apiFetch, "GET", `/v1/sessions/sess_${id}_1`)
				expect(session.status).toBe(404)
				const archived = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					`/v1/automations/${id}/archive`,
				)
				expect([archived.status, archived.body.status]).toEqual([200, "archived"])
				const retained = yield* call<RunBody>(
					apiFetch,
					"GET",
					`/v1/automation_runs/${queued.body.id}`,
				)
				expect([retained.status, retained.body]).toEqual([200, runs.body.data[0]])
			}),
		))

	it("arms a five-minute workflow and refuses an update that starts with an Agent step", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const schedule = { type: "cron", expression: "*/5 * * * *", timezone: "UTC" }
				const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Check every five minutes",
					schedule,
					start: "check",
					nodes: { check: { type: "code", script: "return 1", then: { out: null, error: null } } },
				})
				expect(saved.status).toBe(201)
				const [first, second] = saved.body.upcoming_runs_at.map((at) => Date.parse(at))
				expect((second ?? 0) - (first ?? 0)).toBe(300_000)
				const update = yield* call<ErrorBody>(
					apiFetch,
					"POST",
					`/v1/automations/${saved.body.id}`,
					{
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Check the report."),
						start: "wake",
						nodes: { wake: { type: "agent" } },
					},
				)
				expect([update.status, update.body.error.code]).toEqual([
					400,
					"automation_schedule_unusable",
				])
			}),
		))

	it("refuses schedules it cannot run and resources that are not available", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const base = {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				}
				const schedule = (expression: string, timezone = "UTC") => ({
					schedule: { type: "cron", expression, timezone },
				})

				const refusals = [
					["every minute", schedule("* * * * *"), 400],
					["every half hour", schedule("*/30 * * * *"), 400],
					["twice an hour", schedule("0,30 * * * *"), 400],
					["two firings in one minute", schedule("*/30 0 9 * * *"), 400],
					["four fields", schedule("0 9 * *"), 400],
					["macro", schedule("@daily"), 400],
					["hour out of range", schedule("0 24 * * *"), 400],
					["never fires", schedule("0 0 31 2 *"), 400],
					["unknown time zone", schedule("0 9 * * *", "Mars/Olympus"), 400],
					["offset time zone", schedule("0 9 * * *", "+02:00"), 400],
					["impossible offset", schedule("0 9 * * *", "+99:99"), 400],
					["hour-only offset", schedule("0 9 * * *", "+02"), 400],
					["negative zero offset", schedule("0 9 * * *", "-00"), 400],
					["empty time zone", schedule("0 9 * * *", ""), 400],
					["interval type", { schedule: { type: "interval", every: "1 hour" } }, 400],
					["two messages", { initial_events: [...message("a"), ...message("b")] }, 400],
					["no message", { initial_events: [] }, 400],
					["field the schema does not declare", { budget: { max: 1 } }, 400],
					["unknown agent", { agent: "agent_missing" }, 404],
					["agent reference that is not an id", { agent: "team/agent" }, 404],
					[
						"pinned agent reference that is not an id",
						{ agent: { type: "agent", id: "..", version: 1 } },
						404,
					],
					["environment reference that is not an id", { environment_id: "team/env" }, 404],
					["unknown agent version", { agent: { type: "agent", id: agentId, version: 9 } }, 404],
					["unknown environment", { environment_id: "env_missing" }, 404],
				] as const
				const everyMinute = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					...base,
					...schedule("* * * * *"),
				})
				expect(everyMinute.body.error.message).toContain("fires at most once per clock hour")
				for (const [overrides, reason] of [
					[schedule("0 9 * * *", "Mars/Olympus"), "Mars/Olympus is not an IANA time zone name"],
					[schedule("61 * * * *"), 'unusable at "61": expected a value between 0 and 59'],
					[schedule("0 9 * *"), '"0 9 * *" has 4.'],
					[schedule("0 0 31 2 *"), "never fires"],
				] as const) {
					const refused = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
						...base,
						...overrides,
					})
					expect([refused.status, refused.body.error.message]).toEqual([
						400,
						expect.stringContaining(reason),
					])
					expect(refused.body.error.message).not.toContain("fires at most once per clock hour")
				}
				for (const [label, overrides, status] of refusals) {
					const refused = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
						...base,
						...overrides,
					})
					expect([label, refused.status]).toEqual([label, status])
				}

				const offset = yield* call<ErrorBody>(apiFetch, "POST", "/v1/automations", {
					...base,
					...schedule("0 9 * * *", "+02:00"),
				})
				expect(offset.body.error.message).toContain("IANA time zone name")

				yield* call(apiFetch, "POST", `/v1/environments/${environmentId}/archive`)
				const archivedEnvironment = yield* call<ErrorBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					base,
				)
				expect(archivedEnvironment.status).toBe(409)

				for (const [method, path] of [
					["GET", "/v1/automations/auto_missing"],
					["GET", "/v1/automations/auto_missing/runs"],
					["POST", "/v1/automations/auto_missing/pause"],
					["POST", "/v1/automations/auto_missing/unpause"],
					["POST", "/v1/automations/auto_missing/archive"],
					["POST", "/v1/automations/auto_missing/run"],
				] as const) {
					const missing = yield* call<ErrorBody>(apiFetch, method, path)
					expect([path, missing.status]).toEqual([path, 404])
				}
			}),
		))

	it("returns the same automation for a retried create, refuses a changed one, and creates a new one each time without a key", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const body = {
					name: "Morning report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Write the morning report."),
					schedule: weekdayMornings,
				}
				const corrected = { "idempotency-key": "create-after-a-bad-schedule" }
				const unusable = yield* call<ErrorBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					{ ...body, schedule: { type: "cron", expression: "0 0 31 2 *", timezone: "UTC" } },
					corrected,
				)
				expect(unusable.status).toBe(400)
				expect(unusable.body.error.code).toBe("automation_schedule_unusable")
				const afterCorrection = yield* call<AutomationBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					body,
					corrected,
				)
				expect(afterCorrection.status).toBe(201)

				const createUnkeyed = Effect.flatMap(
					sendRequest(apiFetch, {
						method: "POST",
						path: "/v1/automations",
						headers: AUTH_HEADERS,
						body,
					}),
					(response) =>
						Effect.promise(async () => ({
							status: response.status,
							body: (await response.json()) as AutomationBody,
						})),
				)
				const unkeyed = yield* createUnkeyed
				const unkeyedAgain = yield* createUnkeyed
				expect([unkeyed.status, unkeyedAgain.status]).toEqual([201, 201])
				expect(unkeyed.body.id).not.toBe(unkeyedAgain.body.id)
				expect(unkeyed.body.id).not.toBe(afterCorrection.body.id)
				const key = { "idempotency-key": "create-morning-report" }
				const first = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", body, key)
				expect(first.status).toBe(201)
				const unusableUpdate = yield* call<ErrorBody>(
					apiFetch,
					"POST",
					`/v1/automations/${first.body.id}`,
					{ schedule: { type: "cron", expression: "0 0 31 2 *", timezone: "UTC" } },
				)
				expect(unusableUpdate.status).toBe(400)
				expect(unusableUpdate.body.error).toEqual(unusable.body.error)
				yield* archiveUsedAgent(
					agentId,
					[afterCorrection, unkeyed, unkeyedAgain, first].map(({ body: { id } }) => id),
				)
				const retried = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", body, key)
				expect(retried.status).toBe(201)
				expect(retried.body.id).toBe(first.body.id)
				const changed = yield* call<ErrorBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					{ ...body, name: "Evening report" },
					key,
				)
				expect(changed.status).toBe(409)
				expect(changed.body.error.code).toBe("idempotency_key_reused")
				const unusableUnderTheSameKey = yield* call<ErrorBody>(
					apiFetch,
					"POST",
					"/v1/automations",
					{
						...body,
						schedule: { type: "cron", expression: "0 9 * * *", timezone: "Mars/Olympus" },
					},
					key,
				)
				expect(unusableUnderTheSameKey.status).toBe(400)
				expect(unusableUnderTheSameKey.body.error).toMatchObject({
					code: unusable.body.error.code,
					message: "Mars/Olympus is not an IANA time zone name such as America/New_York.",
				})
			}),
		))

	it(
		"lets exactly one of two competing creates take the last slot, and frees a slot on archive",
		() =>
			run((apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const body = {
						name: "Morning report",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write the morning report."),
						schedule: weekdayMornings,
					}
					const create = call<AutomationBody>(apiFetch, "POST", "/v1/automations", body)
					const filled = yield* Effect.forEach(
						Array.from({ length: MAX_LIVE_AUTOMATIONS - 1 }),
						() => create,
						{ concurrency: 10 },
					)
					expect(filled.map((entry) => entry.status)).toEqual(
						Array.from({ length: MAX_LIVE_AUTOMATIONS - 1 }, () => 201),
					)

					const competing = yield* Effect.all([create, create], { concurrency: 2 })
					expect(competing.map((entry) => entry.status).toSorted((a, b) => a - b)).toEqual([
						201, 429,
					])
					const refused = yield* callWithHeaders<ErrorBody>(
						apiFetch,
						"POST",
						"/v1/automations",
						body,
					)
					expect(refused.status).toBe(429)
					expect(refused.body.error.type).toBe("rate_limit_error")
					expect(refused.headers.get("retry-after")).toBe("30")

					const first = filled[0]
					if (first === undefined) {
						return yield* Effect.die(new Error("no automation was created"))
					}
					yield* call(apiFetch, "POST", `/v1/automations/${first.body.id}/archive`)
					const admitted = yield* create.pipe(
						Effect.repeat({
							schedule: Schedule.spaced("5 millis"),
							times: 400,
							until: (response) => response.status === 201,
						}),
					)
					expect(admitted.status).toBe(201)
					expect((yield* create).status).toBe(429)
				}),
			),
		30_000,
	)
})

it.each(["save", "publish", "discard", "restore", "edit", "archive", "unguarded", "mid-read"])(
	"keeps the winning Automation revision when a stale %s resumes",
	{ timeout: 30_000 },
	(mode) =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const original = {
					name: "Initial",
					start: "done",
					nodes: { done: { type: "end", result: "ok" } },
				}
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", original)
				const id = created.body.id
				const path = "/v1/automations/" + id
				const draft = path + "/draft"
				const save = (revision: number, name: string) => ({
					revision,
					base_revision: mode === "restore" ? 2 : 1,
					definition: { ...original, name },
				})
				const publishing = mode === "publish" || mode === "discard"
				const merge = mode === "unguarded" || mode === "mid-read"
				const direct = mode === "edit" || mode === "archive" || merge
				if (publishing) {
					expect((yield* call(apiFetch, "PUT", draft, save(0, "Older"))).status).toBe(200)
				}
				if (mode === "restore") {
					expect((yield* call(apiFetch, "POST", path, { name: "Second" })).status).toBe(200)
				}
				const slowAgent = yield* prerequisites(apiFetch)
				const fastAgent = yield* prerequisites(apiFetch)
				const ready = yield* Deferred.make<void>()
				const release = yield* Deferred.make<void>()
				const clients = yield* AutomationClient
				let pause = true
				const barrier = Effect.gen(function* () {
					if (pause) {
						pause = false
						yield* Deferred.succeed(ready, undefined)
						yield* Deferred.await(release)
					}
				})
				const slow = yield* makeApiHandler.pipe(
					Effect.provideService(AutomationClient, {
						...clients,
						forAutomation: (key) => {
							const stub = clients.forAutomation(key)
							if (key !== id) {
								return stub
							}
							return {
								...stub,
								getPollingCursor: (key) =>
									mode === "mid-read"
										? Effect.andThen(barrier, stub.getPollingCursor(key))
										: stub.getPollingCursor(key),
								getDraft: () =>
									direct ? stub.getDraft() : Effect.tap(stub.getDraft(), () => barrier),
								publishRevision: (input) =>
									direct
										? Effect.andThen(barrier, stub.publishRevision(input))
										: stub.publishRevision(input),
							}
						},
					}),
				)
				const pending = direct
					? call(
							slow.fetch,
							"POST",
							path,
							merge
								? { description: "Merged" }
								: {
										revision: 1,
										name: "Older",
										agent: slowAgent.agentId,
										environment_id: slowAgent.environmentId,
									},
						)
					: publishing
						? call(slow.fetch, "POST", draft + "/publish", { revision: 1 })
						: mode === "restore"
							? call(slow.fetch, "POST", draft + "/restore", {
									revision: 0,
									base_revision: 2,
									source_revision: 1,
								})
							: call(slow.fetch, "PUT", draft, save(0, "Older"))
				const fiber = yield* Effect.forkScoped(pending)
				try {
					yield* Deferred.await(ready).pipe(Effect.timeout("5 seconds"), Effect.orDie)
					const won =
						mode === "archive"
							? yield* call(apiFetch, "POST", path + "/archive?revision=1")
							: direct
								? yield* call(apiFetch, "POST", path, {
										revision: 1,
										name: "Newer",
										agent: fastAgent.agentId,
										environment_id: fastAgent.environmentId,
									})
								: mode === "discard"
									? yield* call(apiFetch, "POST", draft + "/discard", { revision: 1 })
									: yield* call(apiFetch, "PUT", draft, save(publishing ? 1 : 0, "Newer"))
					expect(won.status, JSON.stringify(won.body)).toBe(200)
				} finally {
					yield* Deferred.succeed(release, undefined)
				}
				const stale = yield* Fiber.join(fiber).pipe(Effect.timeout("5 seconds"), Effect.orDie)
				expect(stale.status, JSON.stringify(stale.body)).toBe(merge ? 200 : 409)
				const current = yield* call(apiFetch, "GET", path)
				if (mode === "archive") {
					expect(current.body).toMatchObject({ status: "archived" })
					return
				}
				if (direct) {
					expect(current.body).toMatchObject({
						name: "Newer",
						agent: { id: fastAgent.agentId },
						...(merge ? { description: "Merged", revision: 3 } : { revision: 2 }),
					})
					expect((yield* call(apiFetch, "GET", path + "/versions/2")).body).toMatchObject({
						name: "Newer",
					})
					expect(
						(yield* call(
							apiFetch,
							"POST",
							"/v1/agents/" + fastAgent.agentId + "/archive?version=1",
						)).status,
					).toBe(409)
					expect(
						(yield* call(
							apiFetch,
							"POST",
							"/v1/agents/" + slowAgent.agentId + "/archive?version=1",
						)).status,
					).toBe(200)
				} else {
					expect(current.body).toMatchObject(
						mode === "restore" ? { revision: 2, name: "Second" } : { revision: 1, name: "Initial" },
					)
					expect((yield* call(apiFetch, "GET", draft)).body).toMatchObject({
						revision: publishing ? 2 : 1,
						draft:
							mode === "discard"
								? { status: "empty" }
								: { status: "saved", definition: { name: "Newer" } },
					})
				}
			}),
		),
)
