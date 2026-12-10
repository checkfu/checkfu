import { openApiEachPreviewGraph, openApiPreviewGraph } from "./helpers/OpenApiPreviewGraph.ts"
import { Checkfu } from "@checkfu/sdk"
import {
	AutomationCapacity,
	MAX_LIVE_AUTOMATIONS,
} from "@checkfu/domain/Automation/AutomationCapacity.aggregate"
import { AgentId } from "@checkfu/domain/Agent/Agent.id"
import {
	ArchiveAgentIfCurrent,
	ArchiveAgentIfCurrentDecision,
	ArchiveEnvironmentIfCurrent,
	ArchiveEnvironmentIfCurrentDecision,
} from "@checkfu/domain/Automation/GuardedArchives"
import { EnvironmentId } from "@checkfu/domain/Environment/Environment.id"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { Internals } from "@alchemy.run/domain/Model"
import { Platform } from "@alchemy.run/domain/Platform"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { describe, expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as DateTime from "effect/DateTime"
import * as Deferred from "effect/Deferred"
import * as Fiber from "effect/Fiber"
import * as Effect from "effect/Effect"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import type * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { WorkflowEngine } from "effect/workflow"
import { makeApiHandler } from "../src/Http/Router.ts"
import { FileId } from "@checkfu/domain/File/File.id"
import { makeStoreFile } from "../src/Files/StoreFile.ts"
import { AutomationCapacityScope } from "../src/Http/AutomationCapacityScope.ts"
import { AUTOMATION_CAPACITY } from "@checkfu/domain/Automation/AutomationCapacity.id"
import { AutomationReadWaitTimeout } from "../src/Http/AutomationsHandlers.ts"
import { AutomationView } from "@checkfu/domain/Automation/AutomationView.view"
import { AutomationRunView } from "@checkfu/domain/Automation/AutomationRunView.view"
import { RouteAutomationRunDecision } from "@checkfu/domain/Automation/RouteAutomationRun.decision"
import { AutomationRunReportSettled } from "@checkfu/domain/Automation/AutomationRunLifecycle.command"
import type { AutomationSnapshot } from "@checkfu/domain/Automation/AutomationView.view"
import {
	AutomationId,
	automationRunId,
	sessionIdOfNextRun,
} from "@checkfu/domain/Automation/Automation.id"
import { EraseAutomationDelivery } from "@checkfu/domain/Automation/EraseAutomationDelivery.rewrite"
import { FireAutomation } from "@checkfu/domain/Automation/FireAutomation.command"
import { AutomationFired, RunAutomation } from "@checkfu/domain/Automation/RunAutomation.command"
import {
	AutomationRunCompleted,
	RouteAutomationRun,
} from "@checkfu/domain/Automation/RouteAutomationRun.command"
import {
	DEFAULT_WORKSPACE_ID,
	MAX_AUTOMATION_DESCRIPTION_LENGTH,
	MAX_AUTOMATION_FIRINGS_PER_MINUTE,
	MAX_AUTOMATION_INFLIGHT_RUNS,
	MAX_AUTOMATION_NAME_LENGTH,
	WORKSPACE_HEADER,
} from "@checkfu/sdk/Schemas"
import type { AutomationGraph, AutomationRunStep } from "@checkfu/sdk/Schemas"
import { OpenAutomationSession } from "@checkfu/domain/Automation/OpenAutomationSession.command"
import { OpenAutomationSessionDecision } from "@checkfu/domain/Automation/OpenAutomationSession.decision"
import { BoundedAgentId, BoundedEnvironmentId } from "@checkfu/domain/Session/AdmitSession.command"
import { SessionId } from "@checkfu/domain/Session/Session.id"
import { SessionView } from "@checkfu/domain/Session/SessionView.view"
import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import { PauseAutomation } from "@checkfu/domain/Automation/PauseAutomation.command"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import {
	ConfirmSessionAutomation,
	ConfirmSessionAutomationDecision,
} from "@checkfu/domain/Automation/ConfirmSessionAutomation.decision"
import { SessionAutomationCustody } from "@checkfu/domain/Automation/SessionAutomationCustody"
import type { SessionAutomationOwner } from "@checkfu/domain/Automation/SessionAutomationCustody"
import { makeSessionAutomationMcp } from "../src/Workflow/SessionAutomationMcp.ts"
import { refuseWorkflowResource } from "../src/Workflow/WorkflowResourceAccess.ts"
import { makeWorkflowSessions, WorkflowSessionAccess } from "../src/Workflow/WorkflowSessions.ts"
import {
	SESSION_AUTOMATION_MCP_NAME,
	SESSION_AUTOMATION_MCP_URL,
} from "../src/Workflow/SessionAutomationConnector.ts"
import { makePlatformAutomationDispatch } from "@checkfu/domain/Automation/DispatchPlatformAutomations"
import { LISTED, makeListingStoreMemory } from "@checkfu/domain/Listing/ListingStore"
import type { ListingStore } from "@checkfu/domain/Listing/ListingStore"
import { AutomationRunDeadline } from "@checkfu/domain/Automation/AutomationRunDeadline"
import { AutomationRunControl } from "@checkfu/domain/Automation/AutomationRunControl.aggregate"
import {
	automationAgentSignal,
	automationCancelSignal,
	automationWaitSignal,
} from "@checkfu/domain/Automation/AutomationRunActivities"
import { OpenAutomationRunWait } from "@checkfu/domain/Automation/AutomationRunWait.command"
import { AutomationSlotReleased } from "@checkfu/domain/Automation/ReleaseAutomationSlot.command"
import * as Domain from "@alchemy.run/domain"
import * as Option from "effect/Option"
import * as Layer from "effect/Layer"
import * as Predicate from "effect/Predicate"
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
	at = Date.parse(NOW),
): Effect.Effect<A, E, R> =>
	Effect.clockWith((clock) =>
		Effect.provideService(effect, Clock.Clock, {
			currentTimeMillisUnsafe: () => at,
			currentTimeMillis: Effect.succeed(at),
			currentTimeNanosUnsafe: () => BigInt(at) * 1_000_000n,
			currentTimeNanos: Effect.succeed(BigInt(at) * 1_000_000n),
			monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
			monotonicTimeNanos: clock.monotonicTimeNanos,
			sleep: (duration) => clock.sleep(duration),
		}),
	)

type Hosted = Layer.Success<ReturnType<typeof makePiDurableTestLayer>["layer"]>

const run = async <A>(
	body: (apiFetch: ApiFetch) => Effect.Effect<A, never, Hosted | Scope.Scope>,
	platform = InMemory.make({ now: () => Date.parse(NOW) }),
	systemOneNetwork?: typeof fetch,
	automationHttpNetwork?: typeof fetch,
	deadlineSeconds?: number,
	{
		respond = async (model, context) =>
			makeAssistantReply(model, null, `Done: ${extractLastUserText(context)}`, 4, 2),
		mcpTools,
	}: Pick<NonNullable<Parameters<typeof makePiDurableTestLayer>[1]>, "mcpTools"> & {
		readonly respond?: Parameters<typeof makePiDurableTestLayer>[0]
	} = {},
): Promise<A> => {
	const { layer, closeAll } = makePiDurableTestLayer(respond, {
		platform: platform.layer,
		...(mcpTools === undefined ? {} : { mcpTools }),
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
			: layer.pipe(Layer.provide(Layer.succeed(AutomationRunDeadline, deadlineSeconds)))
	try {
		return await Effect.runPromise(
			Effect.gen(function* () {
				const { fetch: apiFetch } = yield* makeApiHandler
				return yield* body(apiFetch)
			}).pipe(atTime, Effect.scoped, Effect.provide(live)),
		)
	} finally {
		await closeAll()
	}
}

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
					const automations = yield* Automation
					const responds = yield* makeSessionAutomationMcp.pipe(
						Effect.provideService(SessionAutomationCustody, {
							confirm: (owner) =>
								Effect.gen(function* () {
									custodyAttempts.push(owner)
									if (custodyAttempts.length === 1) {
										return "unavailable" as const
									}
									if (custodyAttempts.length === 2) {
										yield* automations
											.send(new PauseAutomation({ automation_id: owner.automationId }))
											.pipe(Effect.orDie)
									}
									return "confirmed" as const
								}),
							close: () => Effect.void,
						}),
					)
					const standaloneResponds = yield* makeSessionAutomationMcp
					const sessions = yield* Session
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
						const state = yield* sessions.get(id).pipe(
							Effect.repeat({
								schedule: Schedule.spaced("20 millis"),
								until: (session) => session._tag === "Running",
								times: 200,
							}),
						)
						if (state._tag !== "Running") {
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
					const confirm = yield* ConfirmSessionAutomationDecision
					const request = {
						automation_id: premature.automationId,
						session_id: first.id,
						name: premature.name,
					}
					const foreignConfirmation = yield* confirm
						.send(new ConfirmSessionAutomation({ ...request, session_id: second.id }))
						.pipe(Effect.result)
					expect(foreignConfirmation).toMatchObject({
						_tag: "Failure",
						failure: { _tag: "SessionAutomationUnavailable" },
					})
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
					expect(
						(yield* confirm.send(new ConfirmSessionAutomation(request)).pipe(Effect.orDie)).events,
					).toEqual([])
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
					const standaloneReceipts = yield* call<{ data: ReadonlyArray<{ type: string }> }>(
						apiFetch,
						"GET",
						`/v1/sessions/${second.id}/events`,
					)
					expect(
						standaloneReceipts.body.data.filter(({ type }) => type === "agent.mcp_tool_result"),
					).toHaveLength(1)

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
					const idle = yield* sessions.get(first.id).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("20 millis"),
							until: (session) => session._tag === "Idle",
							times: 200,
						}),
					)
					expect(idle._tag).toBe("Idle")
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
					const automations = yield* Automation
					const fire = (summary: string) =>
						automations.send(
							new RunAutomation({
								automation_id: AutomationId.make(id),
								delivery: { source: "webhook", body: JSON.stringify(fixture(summary)) },
							}),
						)
					for (const [index, summary] of ["noise", "action", "maybe", "expired"].entries()) {
						yield* Effect.orDie(fire(summary))
						const number = index + 1
						const path = `/v1/automation_runs/arun_${id}_${number}`
						const outcome = yield* call<RunBody>(apiFetch, "GET", path)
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
					const replayPath = `/v1/automation_runs/${original}/rerun`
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
		let now = Date.parse(NOW)
		const platform = InMemory.make({ now: () => now })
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
					const activeDelivery = `/v1/automation_runs/${first.body.id}/delivery`
					expect((yield* call(apiFetch, "DELETE", activeDelivery)).status).toBe(409)
					expect((yield* call(apiFetch, "GET", activeDelivery)).body).toMatchObject({
						body: { item: 7 },
					})
					yield* platform.control.drain
					now += 1001
					yield* platform.control.drain
					const finish = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${first.body.id}`),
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
			platform,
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
				expect(
					(yield* call(apiFetch, "POST", `${path}/approval`, {
						node: "wrong",
						resolution: "approved",
					})).status,
				).toBe(409)
				expect(
					(yield* call(apiFetch, "POST", `${path}/approval`, {
						node: "review",
						resolution: "declined",
					})).status,
				).toBe(200)
				expect(
					(yield* call(apiFetch, "POST", `${path}/approval`, {
						node: "review",
						resolution: "approved",
					})).status,
				).toBe(409)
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
				const first = `${queued.body.session_id}_review`
				const second = `${queued.body.session_id}_verify`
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

it(
	"routes only the completion of a Session still owned by the workflow",
	{ timeout: 20_000 },
	() => {
		const runtime = InMemory.make({ now: () => Date.parse(NOW) })
		const followup = Deferred.makeUnsafe<void>()
		let finishedSession: string | undefined
		let followupSignal: string | undefined
		let forwarded = 0
		const watchSignals = Layer.effect(
			WorkflowEngine.WorkflowEngine,
			Effect.map(WorkflowEngine.WorkflowEngine, (engine) => ({
				...engine,
				deferredDone: (deferred, options) => {
					if (options.deferredName === followupSignal) {
						forwarded += 1
					}
					return engine.deferredDone(deferred, options)
				},
			})),
		)
		const awaitDelivery = Layer.effect(
			Platform,
			Effect.map(Platform, (platform) => ({
				...platform,
				model: (model) =>
					Effect.map(platform.model(model), (host) => ({
						...host,
						policy: (policy, kit) =>
							host.policy(
								policy,
								kit.name !== "SignalAutomationAgent"
									? kit
									: {
											...kit,
											run: (delivery) => {
												const complete = kit.run(delivery)
												return delivery.envelope.id === finishedSession &&
													delivery.tag === "session.status_idle"
													? complete.pipe(Effect.ensuring(Deferred.succeed(followup, undefined)))
													: complete
											},
										},
							),
					})),
			})),
		)
		const layer = Layer.merge(watchSignals, awaitDelivery).pipe(Layer.provideMerge(runtime.layer))
		return run(
			(apiFetch) =>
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
					finishedSession = original.body.steps?.find((step) => step.node === "review")?.session_id
					if (finishedSession === undefined) {
						throw new Error("The approval did not retain its completed Agent Session.")
					}
					followupSignal = automationAgentSignal(SessionId.make(finishedSession), 2).name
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
					yield* Deferred.await(followup)
					expect(forwarded).toBe(0)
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
			{ ...runtime, layer },
		)
	},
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
		const platform = InMemory.make({ now: () => Date.parse(NOW) })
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
						while: (response) => response.status !== 200,
						schedule: Schedule.spaced("50 millis"),
						times: 10,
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
				const routing = yield* RouteAutomationRunDecision
				const reported = yield* routing.send(
					new RouteAutomationRun({
						automation_id: AutomationId.make(child.body.id),
						run_id: automationRunId(AutomationId.make(child.body.id), sibling.body.run),
						run: sibling.body.run,
						trigger: "manual",
						scheduled_at: null,
						revision: child.body.revision,
						agent_id: agentId,
						agent_version: 1,
						steps: "[]",
						parent: { run_id: parentRun.body.id, activity: "child", ancestors: [] },
						verdict: { _tag: "Completed", result: "Unrelated result" },
					}),
				)
				expect(reported.events).toMatchObject([
					{ _tag: "automation.run_completed", run: sibling.body.run },
					{ _tag: "automation_run.report_settled" },
				])
				yield* platform.control.drain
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
						{ type: "run", exit: "out", output: { run_id: pending.body.id, status: "succeeded" } },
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
		return run(exercise, platform)
	},
)

it(
	"recovers a delayed child reply without paging through later turns when view deliveries are suppressed",
	{ timeout: 60_000 },
	() => {
		const runtime = InMemory.make({ now: () => Date.parse(NOW) })
		const sources = new Map<string, string>()
		const replyPageLimits: Array<number | undefined> = []
		const terminal = Deferred.makeUnsafe<{ session: string; receive: Effect.Effect<void> }>()
		const followup = Deferred.makeUnsafe<void>()
		let admittedFollowup: string | undefined
		const layer = Layer.effect(
			Platform,
			Effect.map(Platform, (platform) => ({
				...platform,
				model: (model) =>
					Effect.map(platform.model(model), (host) => ({
						...host,
						view: (view, kit) =>
							Effect.map(host.view(view, kit), (store) =>
								view !== SessionView
									? store
									: {
											...store,
											list: (key, range) => {
												if (range?.order === "desc") {
													replyPageLimits.push(range.limit)
												}
												return store.list(key, range)
											},
										},
							),
						policy: (policy, kit) => {
							const isFollowup = (id: string, tag: string) =>
								kit.name === "SignalAutomationAgent" &&
								id === admittedFollowup &&
								tag === "session.status_idle"
							const watchedKit: typeof kit = {
								...kit,
								run: (delivery) => {
									const complete = kit.run(delivery)
									return isFollowup(delivery.envelope.id, delivery.tag)
										? complete.pipe(Effect.ensuring(Deferred.succeed(followup, undefined)))
										: complete
								},
							}
							return Effect.map(host.policy(policy, watchedKit), (store) => {
								if (kit.name !== "SignalAutomationAgent" && kit.name !== "SignalAutomationParent") {
									return store
								}
								return {
									...store,
									receive: (delivery) => {
										sources.set(kit.name, delivery.origin)
										if (
											delivery.origin === "SessionView" ||
											delivery.origin === "AutomationRunView"
										) {
											return Effect.void
										}
										if (isFollowup(delivery.envelope.id, delivery.tag)) {
											return store.receive(delivery)
										}
										if (
											kit.name === "SignalAutomationAgent" &&
											delivery.tag === "session.status_idle"
										) {
											return Deferred.succeed(terminal, {
												session: delivery.envelope.id,
												receive: store.receive(delivery),
											}).pipe(Effect.asVoid)
										}
										return store.receive(delivery)
									},
								}
							})
						},
					})),
			})),
		).pipe(Layer.provideMerge(runtime.layer))
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const defaults = {
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Review the child request."),
					}
					const child = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...defaults,
						name: "Terminal agent",
					})
					expect(child.status).toBe(201)
					const parent = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...defaults,
						name: "Await terminal agent",
						start: "call_child",
						nodes: {
							call_child: {
								type: "run",
								automation_id: child.body.id,
								then: { out: "complete", error: null },
							},
							complete: { type: "end", result: "{{nodes.call_child.output.result}}" },
						},
					})
					expect(parent.status).toBe(201)
					const run = yield* call<RunBody>(
						apiFetch,
						"POST",
						`/v1/automations/${parent.body.id}/run`,
					)
					expect(run.status).toBe(201)
					const original = yield* Deferred.await(terminal)
					yield* waitForSession(apiFetch, original.session, (state) => state.status === "idle")
					// Deliver the next turn while the workflow still owns the first turn.
					admittedFollowup = original.session
					for (let turn = 2; turn <= 10; turn++) {
						const sent = yield* call(apiFetch, "POST", `/v1/sessions/${original.session}/events`, {
							events: message(`Later reply ${turn}`),
						})
						expect(sent.status).toBe(200)
						yield* waitForSession(
							apiFetch,
							original.session,
							(state) => state.status === "idle" && state.turn === turn,
						)
						if (turn === 2) {
							yield* Deferred.await(followup)
							admittedFollowup = undefined
							expect(replyPageLimits).toEqual([])
						}
					}
					replyPageLimits.length = 0
					yield* original.receive
					const outcome = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `/v1/automation_runs/${run.body.id}`),
					)
					expect(outcome.status).toBe(200)
					expect(outcome.body).toMatchObject({
						status: "succeeded",
						result: "Done: Review the child request.",
						steps: [
							{ node: "call_child", exit: "out", output: { status: "succeeded" } },
							{ node: "complete" },
						],
					})
					const result = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `/v1/automations/${child.body.id}/runs/1`),
					)
					expect(result.status).toBe(200)
					expect(result.body).toMatchObject({
						status: "succeeded",
						parent_run_id: run.body.id,
						steps: [{ type: "agent", exit: "done", session_id: expect.any(String) }],
					})
					expect(sources.get("SignalAutomationAgent")).toBe("Session")
					expect(sources.get("SignalAutomationParent")).toBe("Automation")
					expect(replyPageLimits).toHaveLength(1)
					expect(replyPageLimits[0]).toEqual(expect.any(Number))
				}),
			{ ...runtime, layer },
		)
	},
)

it(
	"fires from platform events with typed delivery metadata and deduplicates repeats",
	{ timeout: 60_000 },
	() => {
		const platform = InMemory.make({ now: () => Date.parse(NOW) })
		return run(
			(apiFetch) =>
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
					const createStore = (name: string) =>
						call<{ readonly id: string }>(
							apiFetch,
							"POST",
							"/v1/memory_stores",
							{ name },
							{ "idempotency-key": name },
						)
					const first = yield* createStore("platform-trigger-first")
					expect(first.status).toBe(201)
					const path = `/v1/automations/${automation.body.id}`
					const fired = yield* call<RunBody>(apiFetch, "GET", `${path}/runs/1`).pipe(
						Effect.repeat({
							schedule: Schedule.recurs(120).pipe(
								Schedule.addDelay(() => Effect.succeed("25 millis" as const)),
							),
							until: ({ status, body }) => status === 200 && body.status === "succeeded",
						}),
					)
					expect(fired.body).toMatchObject({
						status: "succeeded",
						trigger: { type: "platform" },
						result: `memory_store.created ${first.body.id}`,
					})
					expect(
						(yield* call(apiFetch, "GET", `/v1/automation_runs/${fired.body.id}/delivery`)).body,
					).toMatchObject({
						source: "platform",
						event: "memory_store.created",
						body: { resource: { type: "memory_store", id: first.body.id } },
					})
					const duplicate = yield* createStore("platform-trigger-duplicate")
					expect(duplicate.status).toBe(201)
					yield* platform.control.drain
					const inventory = makeListingStoreMemory()
					yield* inventory.record([
						{
							kind: "automation",
							id: automation.body.id,
							created_at: Date.parse(NOW),
							agent_id: null,
							status: LISTED,
						},
					])
					const dispatch = yield* makePlatformAutomationDispatch(inventory)
					const dispatched = yield* dispatch({
						event_id: "evt_platform_deduplicated",
						event_type: "memory_store.created",
						resource_type: "memory_store",
						resource_id: duplicate.body.id,
						occurred_at: Date.parse(NOW),
					}).pipe(Effect.result)
					expect(dispatched).toMatchObject({ _tag: "Success" })
					expect(platform.control.failures).toEqual([])
					expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ run_count: 1 })
					expect((yield* call(apiFetch, "POST", path, { platform_triggers: [] })).status).toBe(200)
					expect((yield* createStore("platform-trigger-removed")).status).toBe(201)
					yield* platform.control.drain
					expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ run_count: 1 })
				}),
			platform,
		)
	},
)

it(
	"keeps the origin of a captured file when dispatching platform events",
	{ timeout: 60_000 },
	() => {
		const platform = InMemory.make({ now: () => Date.parse(NOW) })
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const definition = {
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Write a report."),
						platform_triggers: [{ event: "file.created" }],
					}
					const producer = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...definition,
						name: "File producer",
					})
					const receiver = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...definition,
						name: "File observer",
						start: "finish",
						nodes: {
							finish: { type: "end", result: "Source: {{trigger.body.automation_id}}" },
						},
					})
					expect([producer.status, receiver.status]).toEqual([201, 201])
					const producerPath = `/v1/automations/${producer.body.id}`
					const receiverPath = `/v1/automations/${receiver.body.id}`
					expect((yield* call(apiFetch, "POST", `${producerPath}/run`)).status).toBe(201)
					yield* platform.control.drain
					const first = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `${producerPath}/runs/1`),
					)
					expect(first.body).toMatchObject({ status: "started", trigger: { type: "manual" } })
					const sessionId = first.body.session_id
					if (sessionId === null) {
						throw new Error("The producing automation did not open its session.")
					}
					const storeFile = yield* makeStoreFile
					const bytes = new TextEncoder().encode("Report")
					const file = {
						filename: "report.txt",
						content_type: "text/plain",
						size: bytes.length,
						body: Stream.make(bytes),
					}
					const captured = yield* storeFile({
						...file,
						id: FileId.make("file_platform_capture"),
						origin: { session_id: sessionId, turn: 1, path: "report.txt" },
					}).pipe(Effect.orDie)
					expect(captured._tag).toBe("Stored")
					yield* platform.control.drain
					const views = yield* AutomationView
					yield* views
						.waitFor(
							Automation.ref(AutomationId.make(receiver.body.id)),
							{ runs: { gte: 1 } },
							{ timeout: "10 seconds" },
						)
						.pipe(Effect.orDie)
					const observed = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `${receiverPath}/runs/1`),
					)
					yield* platform.control.drain
					const automations = yield* Automation
					expect((yield* automations.get(AutomationId.make(producer.body.id))).runs).toBe(1)
					expect(observed.body).toMatchObject({
						status: "succeeded",
						trigger: { type: "platform" },
						result: `Source: ${producer.body.id}`,
					})
					const uploaded = yield* storeFile({
						...file,
						id: FileId.make("file_platform_upload"),
						origin: null,
					}).pipe(Effect.orDie)
					expect(uploaded._tag).toBe("Stored")
					yield* Effect.forEach([producer.body.id, receiver.body.id], (id) =>
						views.waitFor(
							Automation.ref(AutomationId.make(id)),
							{ runs: { gte: 2 } },
							{ timeout: "10 seconds" },
						),
					).pipe(Effect.orDie)
					const uploadRun = yield* readSettledRun(
						call<RunBody>(apiFetch, "GET", `${receiverPath}/runs/2`),
					)
					expect(uploadRun.body).toMatchObject({ status: "succeeded", result: "Source: " })
					const sessions = yield* SessionView
					let sessionVisible = false
					const inventory = makeListingStoreMemory()
					yield* inventory.record([
						{
							kind: "automation",
							id: producer.body.id,
							created_at: Date.parse(NOW) - 1,
							agent_id: null,
							status: LISTED,
						},
					])
					const dispatch = yield* makePlatformAutomationDispatch(inventory).pipe(
						Effect.provideService(SessionView, {
							...sessions,
							get: (ref, options) =>
								ref.id === sessionId && !sessionVisible
									? Effect.succeedNone
									: sessions.get(ref, options),
							waitFor: (ref, where, options) =>
								Effect.tap(sessions.waitFor(ref, where, options), () =>
									Effect.sync(() => {
										if (ref.id === sessionId) {
											sessionVisible = true
										}
									}),
								),
						}),
					)
					yield* dispatch(
						{
							event_id: "evt_delayed_file_source_session",
							event_type: "file.created",
							resource_type: "file",
							resource_id: "file_platform_capture",
							occurred_at: Date.parse(NOW),
						},
						sessionId,
					).pipe(Effect.orDie)
					yield* platform.control.drain
					expect((yield* automations.get(AutomationId.make(producer.body.id))).runs).toBe(2)
					expect(sessionVisible).toBe(true)
				}),
			platform,
		)
	},
)

it(
	"delivers a platform event past subscribers with a stale or missing view and safely retries",
	{ timeout: 60_000 },
	() => {
		const now = Date.parse(NOW)
		const platform = InMemory.make({ now: () => now })
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const create = (name: string) =>
						call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
							name,
							agent: agentId,
							environment_id: environmentId,
							initial_events: message("Observe."),
							platform_triggers: [{ event: "memory_store.created" }],
							start: "finish",
							nodes: { finish: { type: "end", result: name } },
						})
					const racing = yield* create("Racing subscriber")
					const healthy = yield* create("Healthy subscriber")
					expect([racing.status, healthy.status]).toEqual([201, 201])
					const views = yield* AutomationView
					const reference = Automation.ref(AutomationId.make(racing.body.id))
					const listing = makeListingStoreMemory()
					yield* listing.record(
						[racing.body.id, healthy.body.id].map((id, index) => ({
							kind: "automation",
							id,
							created_at: now - 2 + index,
							agent_id: null,
							status: LISTED,
						})),
					)
					const inventory: ListingStore["Service"] = {
						...listing,
						page: (filter, page) => listing.page(filter, { ...page, take: 1 }),
					}
					const publication = {
						event_id: "evt_memory_store_created_retry",
						event_type: "memory_store.created",
						resource_type: "memory_store",
						resource_id: "mem_platform_retry",
						occurred_at: now,
					} as const
					const dispatch = makePlatformAutomationDispatch(inventory)
					const viewRead = yield* Deferred.make<void>()
					const editCommitted = yield* Deferred.make<void>()
					const lagging = yield* dispatch.pipe(
						Effect.provideService(AutomationView, {
							...views,
							get: (target, options) =>
								views
									.get(target, options)
									.pipe(
										Effect.tap(() =>
											target.id === reference.id
												? Deferred.succeed(viewRead, undefined).pipe(
														Effect.andThen(Deferred.await(editCommitted)),
													)
												: Effect.void,
										),
									),
						}),
					)
					const delivering = yield* lagging(publication).pipe(
						Effect.flip,
						Effect.orDie,
						Effect.forkScoped,
					)
					yield* Deferred.await(viewRead)
					const updated = yield* call<AutomationBody>(
						apiFetch,
						"POST",
						`/v1/automations/${racing.body.id}`,
						{ description: "Edited while the event is being dispatched." },
					)
					expect(updated.status).toBe(200)
					expect(updated.body.revision).toBeGreaterThan(racing.body.revision)
					yield* Deferred.succeed(editCommitted, undefined)
					const failure = yield* Fiber.join(delivering)
					expect(failure).toMatchObject({ _tag: "AutomationRevisionConflict" })
					const automations = yield* Automation
					const runCount = (id: string) =>
						automations.get(AutomationId.make(id)).pipe(Effect.map(({ runs }) => runs))
					expect(yield* runCount(racing.body.id)).toBe(0)
					expect(yield* runCount(healthy.body.id)).toBe(1)

					yield* (yield* dispatch)(publication).pipe(Effect.orDie)
					expect(yield* runCount(racing.body.id)).toBe(1)
					expect(yield* runCount(healthy.body.id)).toBe(1)

					let catchUpTimedOut = false
					const projecting = yield* dispatch.pipe(
						Effect.provideService(AutomationView, {
							...views,
							get: (target, options) =>
								target.id === reference.id ? Effect.succeedNone : views.get(target, options),
							waitFor: (target, where, options) =>
								Effect.suspend(() => {
									if (target.id !== reference.id || catchUpTimedOut) {
										return views.waitFor(target, where, options)
									}
									catchUpTimedOut = true
									return Effect.fail(
										new Domain.WaitTimeout({ view: "AutomationView", key: target.id }),
									)
								}),
						}),
					)
					const later = { ...publication, event_id: "evt_memory_store_created_missing_subscriber" }
					const attempt = yield* projecting(later).pipe(Effect.result)
					expect(yield* runCount(racing.body.id)).toBe(1)
					expect(yield* runCount(healthy.body.id)).toBe(2)
					expect(attempt).toMatchObject({ _tag: "Failure", failure: { _tag: "WaitTimeout" } })

					yield* projecting(later).pipe(Effect.orDie)
					expect(yield* runCount(racing.body.id)).toBe(2)
					expect(yield* runCount(healthy.body.id)).toBe(2)
				}),
			platform,
		)
	},
)

it(
	"looks up a platform event's lineage only for a matching subscription",
	{ timeout: 60_000 },
	() => {
		const now = Date.parse(NOW)
		const platform = InMemory.make({ now: () => now })
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Subscribe after the first publication",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Observe."),
						platform_triggers: [{ event: "memory_store.created" }],
						start: "finish",
						nodes: { finish: { type: "end", result: "Delivered" } },
					})
					expect(saved.status).toBe(201)
					const id = AutomationId.make(saved.body.id)
					const listing = makeListingStoreMemory()
					yield* listing.record([
						{ kind: "automation", id, created_at: now, agent_id: null, status: LISTED },
					])
					const sessions = yield* SessionView
					const sessionId = SessionId.make("sess_platform_origin_delayed")
					let lookups = 0
					const dispatch = yield* makePlatformAutomationDispatch(listing).pipe(
						Effect.provideService(SessionView, {
							...sessions,
							get: (ref, options) =>
								ref.id === sessionId
									? Effect.sync(() => {
											lookups += 1
											return Option.none()
										})
									: sessions.get(ref, options),
							waitFor: (ref, where, options) =>
								ref.id === sessionId
									? Effect.fail(new Domain.WaitTimeout({ view: "SessionView", key: sessionId }))
									: sessions.waitFor(ref, where, options),
						}),
					)
					const publication = {
						event_id: "evt_session_idled_delayed_origin",
						event_type: "session.status_idled",
						resource_type: "session",
						resource_id: sessionId,
						occurred_at: now,
					} as const

					yield* dispatch(publication).pipe(Effect.orDie)
					expect(lookups).toBe(0)
					const updated = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
						platform_triggers: [{ event: "session.status_idled" }],
					})
					expect(updated.status).toBe(200)
					expect(yield* dispatch(publication).pipe(Effect.result)).toMatchObject({
						_tag: "Failure",
						failure: { _tag: "WaitTimeout" },
					})
					expect(lookups).toBe(1)
					expect((yield* (yield* Automation).get(id)).runs).toBe(0)
				}),
			platform,
		)
	},
)

it(
	"dispatches platform events using the committed subscription and pause state",
	{ timeout: 60_000 },
	() => {
		const now = Date.parse(NOW)
		const platform = InMemory.make({ now: () => now })
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Changing subscriber",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Observe."),
						start: "finish",
						nodes: { finish: { type: "end", result: "Delivered" } },
					})
					expect(saved.status).toBe(201)
					const id = AutomationId.make(saved.body.id)
					const path = `/v1/automations/${id}`
					const ref = Automation.ref(id)
					const views = yield* AutomationView
					const unsubscribed = yield* views.get(ref).pipe(Effect.orDie)
					const listing = makeListingStoreMemory()
					yield* listing.record([
						{ kind: "automation", id, created_at: now, agent_id: null, status: LISTED },
					])
					const dispatchAgainst = (snapshot: typeof unsubscribed, delivery: string) =>
						Effect.gen(function* () {
							const dispatch = yield* makePlatformAutomationDispatch(listing).pipe(
								Effect.provideService(AutomationView, {
									...views,
									get: (target, options) =>
										target.id === id ? Effect.succeed(snapshot) : views.get(target, options),
								}),
							)
							yield* dispatch({
								event_id: delivery,
								event_type: "memory_store.created",
								resource_type: "memory_store",
								resource_id: "mem_changing_subscriber",
								occurred_at: now,
							}).pipe(Effect.orDie)
						})

					const updated = yield* call<AutomationBody>(apiFetch, "POST", path, {
						platform_triggers: [{ event: "memory_store.created" }],
					})
					expect(updated.status).toBe(200)
					const subscribed = yield* views.get(ref).pipe(Effect.orDie)
					const automations = yield* Automation
					yield* dispatchAgainst(unsubscribed, "evt_new_subscription")
					expect((yield* automations.get(id)).runs).toBe(1)

					expect((yield* call(apiFetch, "POST", `${path}/pause`)).status).toBe(200)
					const paused = yield* views.get(ref).pipe(Effect.orDie)
					expect(paused).toMatchObject({
						value: { status: "paused", revision: updated.body.revision },
					})
					yield* dispatchAgainst(subscribed, "evt_paused_subscription")
					expect((yield* automations.get(id)).runs).toBe(1)
					expect((yield* call(apiFetch, "POST", `${path}/unpause`)).status).toBe(200)
					yield* dispatchAgainst(paused, "evt_resumed_subscription")
					expect((yield* automations.get(id)).runs).toBe(2)

					expect((yield* call(apiFetch, "POST", path, { platform_triggers: [] })).status).toBe(200)
					yield* dispatchAgainst(subscribed, "evt_removed_subscription")
					expect((yield* automations.get(id)).runs).toBe(2)
					const history = yield* settledRuns(apiFetch, id, 2)
					expect(history.body).toMatchObject({
						data: [
							{ run: 1, status: "succeeded", trigger: { type: "platform" } },
							{ run: 2, status: "succeeded", trigger: { type: "platform" } },
						],
					})
				}),
			platform,
		)
	},
)

it(
	"keeps a delegated child's platform event from restarting its parent",
	{ timeout: 60_000 },
	() => {
		const platform = InMemory.make({ now: () => Date.parse(NOW) })
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const definition = {
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Observe."),
					}
					const child = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...definition,
						name: "Child that completes",
						start: "finish",
						nodes: { finish: { type: "end", result: "Child finished" } },
					})
					const parent = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						...definition,
						name: "Parent that delegates",
						platform_triggers: [
							{ event: "memory_store.created" },
							{ event: "automation_run.succeeded" },
						],
						start: "source",
						nodes: {
							source: {
								type: "if",
								cases: [
									{
										when: {
											all: [
												{
													value: "{{trigger.body.type}}",
													op: "equals",
													to: "memory_store.created",
												},
											],
										},
										then: "child",
									},
								],
								else: "finish",
							},
							child: {
								type: "run",
								automation_id: child.body.id,
								input: null,
								then: { out: "finish", error: null },
							},
							finish: { type: "end", result: "Parent finished" },
						},
					})
					expect([child.status, parent.status]).toEqual([201, 201])
					expect(
						(yield* call(
							apiFetch,
							"POST",
							"/v1/memory_stores",
							{ name: "Mixed lineage" },
							{ "idempotency-key": "mixed-lineage" },
						)).status,
					).toBe(201)
					const first = yield* call<RunBody>(
						apiFetch,
						"GET",
						`/v1/automations/${parent.body.id}/runs/1`,
					).pipe(
						Effect.repeat({
							schedule: Schedule.recurs(120).pipe(
								Schedule.addDelay(() => Effect.succeed("25 millis" as const)),
							),
							until: ({ status, body }) => status === 200 && body.status === "succeeded",
						}),
					)
					expect(first.body).toMatchObject({ status: "succeeded", result: "Parent finished" })
					const delegated = yield* call<RunBody>(
						apiFetch,
						"GET",
						`/v1/automations/${child.body.id}/runs/1`,
					)
					expect(delegated.body).toMatchObject({ status: "succeeded", result: "Child finished" })
					yield* platform.control.drain
					const automations = yield* Automation
					expect((yield* automations.get(AutomationId.make(parent.body.id))).runs).toBe(1)
					const views = yield* AutomationView
					const producer = AutomationId.make(child.body.id)
					let firingVisible = false
					const inventory = makeListingStoreMemory()
					yield* inventory.record([
						{
							kind: "automation",
							id: parent.body.id,
							created_at: Date.parse(NOW) - 1,
							agent_id: null,
							status: LISTED,
						},
					])
					const dispatch = yield* makePlatformAutomationDispatch(inventory).pipe(
						Effect.provideService(AutomationView, {
							...views,
							list: (ref, options) =>
								Effect.suspend(() =>
									ref.id === producer && !firingVisible
										? Effect.succeed({ entries: [], cursor: null })
										: views.list(ref, options),
								),
							waitFor: (ref, where, options) =>
								Effect.tap(views.waitFor(ref, where, options), () =>
									Effect.sync(() => {
										if (ref.id === producer) {
											firingVisible = true
										}
									}),
								),
						}),
					)
					yield* dispatch({
						event_id: "evt_delayed_child_firing",
						event_type: "automation_run.succeeded",
						resource_type: "automation_run",
						resource_id: delegated.body.id,
						automation_id: producer,
						occurred_at: Date.parse(NOW),
					}).pipe(Effect.orDie)
					yield* platform.control.drain
					expect((yield* automations.get(AutomationId.make(parent.body.id))).runs).toBe(1)
					expect(firingVisible).toBe(true)
				}),
			platform,
		)
	},
)

it("refuses to delegate back to a platform trigger ancestor", { timeout: 60_000 }, () => {
	const platform = InMemory.make({ now: () => Date.parse(NOW) })
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const definition = {
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Observe."),
				}
				const ancestor = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					...definition,
					name: "Platform trigger ancestor",
					start: "finish",
					nodes: { finish: { type: "end", result: "Ancestor finished" } },
				})
				const fallback = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					...definition,
					name: "Delegates back to its trigger source",
					platform_triggers: [{ event: "automation_run.succeeded" }],
					start: "delegate",
					nodes: {
						delegate: {
							type: "run",
							automation_id: ancestor.body.id,
							then: { out: "unexpected", error: "blocked" },
						},
						unexpected: { type: "end", result: "Ancestor ran again" },
						blocked: { type: "end", result: "Ancestor was blocked" },
					},
				})
				expect([ancestor.status, fallback.status]).toEqual([201, 201])
				expect(
					(yield* call(apiFetch, "POST", `/v1/automations/${ancestor.body.id}/run`)).status,
				).toBe(201)
				const result = yield* call<RunBody>(
					apiFetch,
					"GET",
					`/v1/automations/${fallback.body.id}/runs/1`,
				).pipe(
					Effect.repeat({
						schedule: Schedule.recurs(120).pipe(
							Schedule.addDelay(() => Effect.succeed("25 millis" as const)),
						),
						until: ({ status, body }) => status === 200 && body.status === "succeeded",
					}),
				)
				expect(result.body).toMatchObject({ status: "succeeded", result: "Ancestor was blocked" })
				expect(result.body.steps?.[0]).toMatchObject({
					node: "delegate",
					exit: "error",
					error: { type: "workflow_child_cycle_or_depth" },
				})
				const automations = yield* Automation
				expect((yield* automations.get(AutomationId.make(ancestor.body.id))).runs).toBe(1)
			}),
		platform,
	)
})

it("stops a platform event chain after three firings", { timeout: 60_000 }, () => {
	const platform = InMemory.make({ now: () => Date.parse(NOW) })
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const observer = (name: string, from?: string) =>
					call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name,
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Observe."),
						platform_triggers: [
							{ event: from === undefined ? "memory_store.created" : "automation_run.succeeded" },
						],
						start: from === undefined ? "finish" : "source",
						nodes: {
							finish: { type: "end", result: name },
							...(from === undefined
								? {}
								: {
										source: {
											type: "if",
											cases: [
												{
													when: {
														all: [
															{ value: "{{trigger.body.automation_id}}", op: "equals", to: from },
														],
													},
													then: "finish",
												},
											],
											else: null,
										},
									}),
						},
					})
				const first = yield* observer("First observer")
				const second = yield* observer("Second observer", first.body.id)
				const third = yield* observer("Third observer", second.body.id)
				const fourth = yield* observer("Fourth observer", third.body.id)
				expect([first.status, second.status, third.status, fourth.status]).toEqual([
					201, 201, 201, 201,
				])
				expect(
					(yield* call(
						apiFetch,
						"POST",
						"/v1/memory_stores",
						{ name: "Platform chain" },
						{
							"idempotency-key": "platform-chain",
						},
					)).status,
				).toBe(201)
				yield* platform.control.drain
				const succeeded = (id: string) =>
					call<{ data: ReadonlyArray<RunBody> }>(
						apiFetch,
						"GET",
						`/v1/automations/${id}/runs?status=succeeded`,
					)
				const waitForSuccess = (id: string) =>
					succeeded(id).pipe(
						Effect.repeat({
							schedule: Schedule.recurs(150).pipe(
								Schedule.addDelay(() => Effect.succeed("25 millis" as const)),
							),
							until: ({ status, body }) => status === 200 && body.data.length > 0,
						}),
					)
				expect((yield* waitForSuccess(second.body.id)).body.data).toHaveLength(1)
				expect((yield* waitForSuccess(third.body.id)).body.data).toHaveLength(1)
				yield* platform.control.drain
				expect((yield* succeeded(fourth.body.id)).body.data).toEqual([])
			}),
		platform,
	)
})

it(
	"bounds concurrent firings and retries a polling page after a slot opens",
	{ timeout: 120_000 },
	() => {
		let now = Date.parse(NOW)
		const platform = InMemory.make({ now: () => now })
		const offsets: Array<string | null> = []
		const network: typeof fetch = async (input) => {
			offsets.push(new URL(new Request(input).url).searchParams.get("offset"))
			return Response.json({ items: [{ id: "report" }], cursor: "page-1" })
		}
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const saved = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Firing limits",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Wait for the signal."),
						polling: {
							url: "https://poll.example.com/feed",
							every_seconds: 60,
							cursor_parameter: "offset",
						},
						start: "source",
						nodes: {
							source: {
								type: "if",
								cases: [
									{
										when: { all: [{ value: "{{trigger.type}}", op: "equals", to: "poll" }] },
										then: "done",
									},
								],
								else: "pause",
							},
							pause: {
								type: "wait",
								until: { signal: "ready", timeout: 3600 },
								then: { out: "done", timed_out: null },
							},
							done: { type: "end", result: "{{trigger.body.items.0.id}}" },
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
					const others = yield* Effect.forEach(
						Array.from({ length: MAX_AUTOMATION_INFLIGHT_RUNS + 2 }, (_, index) => index + 1),
						request,
						{ concurrency: 8 },
					)
					expect(others.filter(({ status }) => status === 201)).toHaveLength(
						MAX_AUTOMATION_INFLIGHT_RUNS - 1,
					)
					const limited = others.filter(({ status }) => status === 429)
					expect(limited).toHaveLength(3)
					expect(limited.map(({ headers }) => headers.get("retry-after"))).toEqual([
						"30",
						"30",
						"30",
					])
					const replayed = yield* request(0)
					expect(replayed.body).toEqual(original.body)
					yield* platform.control.drain
					const poll = Effect.gen(function* () {
						now += 60_001
						yield* platform.control.drain
						return yield* call<
							AutomationBody & {
								readonly last_poll?: { readonly at: string; readonly problem: string | null }
							}
						>(apiFetch, "GET", path).pipe(
							Effect.repeat({
								schedule: Schedule.spaced("100 millis"),
								times: 100,
								until: ({ body }) => body.last_poll?.at === new Date(now).toISOString(),
							}),
						)
					})
					expect((yield* poll).body).toMatchObject({
						run_count: MAX_AUTOMATION_INFLIGHT_RUNS,
						last_poll: {
							problem: "The automation reached its firing limit. The next poll will retry.",
						},
					})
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
					expect((yield* poll).body.last_poll?.problem).toBeNull()
					expect(offsets).toEqual([null, null])
					const pollRun = MAX_AUTOMATION_INFLIGHT_RUNS + 1
					expect((yield* waitForRun(`${path}/runs/${pollRun}`, "succeeded")).body).toMatchObject({
						run: pollRun,
						trigger: { type: "poll" },
						status: "succeeded",
						result: "report",
					})
					expect((yield* poll).body).toMatchObject({ run_count: pollRun })
					expect(offsets).toEqual([null, null, "page-1"])
					expect((yield* call(apiFetch, "GET", `${path}/runs/${pollRun + 1}`)).status).toBe(404)
				}),
			platform,
			undefined,
			network,
		)
	},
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

					const view = yield* AutomationRunView
					let terminalWaits = 0
					const { fetch: read } = yield* makeApiHandler.pipe(
						Effect.provideService(AutomationReadWaitTimeout, "50 millis"),
						Effect.provideService(AutomationRunView, {
							...view,
							waitFor: (...args) => {
								terminalWaits += 1
								return view.waitFor(...args)
							},
						}),
					)
					for (const path of [detail, `${automation}/runs/${queued.body.run}`]) {
						const live = yield* call<RunBody>(read, "GET", path)
						expect(live.status).toBe(200)
						expect(live.body).toMatchObject({
							id: queued.body.id,
							status: "running",
							steps: [{ node: "review", exit: "approved" }],
						})
						expect(live.body).not.toHaveProperty("wait")
					}
					expect(terminalWaits).toBe(0)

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
				expect((yield* call(apiFetch, "POST", `${path}/cancel`)).status).toBe(409)
			}),
		undefined,
		undefined,
		fetch,
	)
})

it.each(["parent cancellation", "node timeout"] as const)(
	"stops the child waiting for approval on %s",
	{ timeout: 25_000 },
	(stop) => {
		let now = Date.parse(NOW)
		const platform = InMemory.make({ now: () => now })
		const deadlineArmed = Deferred.makeUnsafe<void>()
		const clockRegistration = Layer.effect(
			WorkflowEngine.WorkflowEngine,
			Effect.map(WorkflowEngine.WorkflowEngine, (engine) => {
				const observed: WorkflowEngine.WorkflowEngine["Service"] = {
					...engine,
					scheduleClock: (workflow, options) => {
						const scheduled = engine.scheduleClock(workflow, options)
						return options.clock.name.startsWith("child-timeout/")
							? scheduled.pipe(Effect.tap(() => Deferred.succeed(deadlineArmed, undefined)))
							: scheduled
					},
				}
				return {
					...observed,
					register: (workflow, execute) =>
						engine.register(workflow, (payload, id) =>
							execute(payload, id).pipe(
								Effect.provideService(WorkflowEngine.WorkflowEngine, observed),
							),
						),
				}
			}),
		).pipe(Layer.provideMerge(platform.layer))
		return run(
			(apiFetch) =>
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
						// The child can request approval before the parent has armed its timeout.
						yield* Deferred.await(deadlineArmed)
						now += 999
						yield* platform.control.drain
						expect((yield* call(apiFetch, "GET", parentPath)).body).toMatchObject({
							status: "running",
							steps: [],
						})
						now += 2
						yield* platform.control.drain
						expect(
							(yield* readSettledRun(call<RunBody>(apiFetch, "GET", parentPath))).body,
						).toMatchObject({
							status: "succeeded",
							steps: [
								{ node: "child", exit: "error", error: { type: "workflow_child_timeout" } },
								{ node: "end" },
							],
						})
					}
					const stopped = yield* call<RunBody>(apiFetch, "GET", childPath).pipe(
						Effect.repeat({
							until: ({ body }) => body.status === "cancelled",
							schedule: Schedule.spaced("50 millis"),
							times: 6,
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
			{ ...platform, layer: clockRegistration },
		)
	},
)

it("cancels the delegated turn despite a stale Session checkpoint", { timeout: 25_000 }, () => {
	const entered = Promise.withResolvers<void>()
	const interrupted = Promise.withResolvers<void>()
	const prompts: Array<string> = []
	const platform = InMemory.make({ now: () => Date.parse(NOW) })
	let staleSession: string | undefined
	const layer = Layer.effect(
		Platform,
		Effect.map(Platform, (runtime) => ({
			...runtime,
			model: (model) =>
				Effect.map(runtime.model(model), (host) => ({
					...host,
					view: (view, kit) =>
						Effect.map(host.view(view, kit), (store) =>
							view === SessionView
								? {
										...store,
										read: (key) =>
											Effect.map(store.read(key), (snapshot) =>
												key === staleSession ? { ...snapshot, checkpoints: {} } : snapshot,
											),
									}
								: store,
						),
				})),
		})),
	).pipe(Layer.provideMerge(platform.layer))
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
				const sessionId = `${queued.body.session_id}_runner`
				expect(
					(yield* call(apiFetch, "POST", `/v1/sessions/${sessionId}/events`, {
						events: message("Independent follow-up."),
					})).status,
				).toBe(200)
				const path = `/v1/automation_runs/${queued.body.id}`
				staleSession = sessionId
				expect((yield* call(apiFetch, "POST", `${path}/cancel`)).status).toBe(200)
				const stopped = yield* Effect.promise(() => interrupted.promise).pipe(
					Effect.timeoutOption("2 seconds"),
				)
				expect(Option.isSome(stopped)).toBe(true)
				staleSession = undefined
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
		{ ...platform, layer },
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
})

it("expires the entire run while it is waiting for a signal", { timeout: 60_000 }, () => {
	let now = Date.parse(NOW)
	const runtime = InMemory.make({ now: () => now })
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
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
				yield* runtime.control.drain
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
				now += 2001
				const { fetch: expiredApi } = yield* atTime(makeApiHandler, now)
				expect((yield* call(expiredApi, "GET", `${path}/signal_token`)).status).toBe(409)
				expect((yield* call(apiFetch, "POST", `${path}/resume`, secret.body)).status).toBe(409)
				expect((yield* call(apiFetch, "POST", `${path}/cancel`)).status).toBe(409)
				yield* runtime.control.drain
				const ended = yield* call<RunBody>(apiFetch, "GET", path).pipe(
					Effect.repeat({
						until: ({ body }) => body.status === "failed",
						schedule: Schedule.spaced("200 millis"),
						times: 70,
					}),
				)
				expect(ended.body).toMatchObject({ status: "failed", error: { type: "workflow_deadline" } })
				expect((yield* call(apiFetch, "GET", `${path}/signal_token`)).status).toBe(409)
			}),
		runtime,
		undefined,
		undefined,
		2,
	)
})

it("honors approval and cancellation for guarded requests", { timeout: 60_000 }, () => {
	const targets: Array<string> = []
	const approval = Promise.withResolvers<void>()
	const cancellation = Promise.withResolvers<void>()
	let holdSignals = false
	const platform = InMemory.make({ now: () => Date.parse(NOW) })
	const approvalSignal = automationWaitSignal("send")
	// Persist both commands before delivering the approval, while the cancellation wake is delayed.
	const gatedSignals = Layer.effect(
		WorkflowEngine.WorkflowEngine,
		Effect.map(WorkflowEngine.WorkflowEngine, (engine) => ({
			...engine,
			deferredDone: (deferred, options) => {
				const done = engine.deferredDone(deferred, options)
				if (!holdSignals) {
					return done
				}
				if (options.deferredName === approvalSignal.name) {
					return Effect.promise(() => approval.promise).pipe(Effect.andThen(done))
				}
				if (options.deferredName === automationCancelSignal.name) {
					return Effect.promise(() => cancellation.promise).pipe(Effect.andThen(done))
				}
				return done
			},
		})),
	).pipe(Layer.provideMerge(platform.layer))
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
				const approved = yield* call(apiFetch, "POST", `${path}/approval`, {
					node: "send",
					resolution: "approved",
				})
				expect(approved.status).toBe(200)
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

				holdSignals = true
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
				expect(
					(yield* call(apiFetch, "POST", `${secondPath}/approval`, {
						node: "send",
						resolution: "approved",
					})).status,
				).toBe(200)
				expect((yield* call(apiFetch, "POST", `${secondPath}/cancel`)).status).toBe(200)
				approval.resolve()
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
		{ ...platform, layer: gatedSignals },
		judge,
		send,
	).finally(() => {
		approval.resolve()
		cancellation.resolve()
	})
})

it("does not call Agent criteria after accepting cancellation", { timeout: 20_000 }, () => {
	const platform = InMemory.make({ now: () => Date.parse(NOW) })
	const replyArrived = Promise.withResolvers<void>()
	const releaseReply = Promise.withResolvers<void>()
	const releaseCancellation = Promise.withResolvers<void>()
	const layer = Layer.effect(
		WorkflowEngine.WorkflowEngine,
		Effect.map(WorkflowEngine.WorkflowEngine, (engine) => ({
			...engine,
			deferredDone: (deferred, options) => {
				const done = engine.deferredDone(deferred, options)
				if (options.deferredName.startsWith("agent-completion/")) {
					replyArrived.resolve()
					return Effect.promise(() => releaseReply.promise).pipe(Effect.andThen(done))
				}
				if (options.deferredName === automationCancelSignal.name) {
					return Effect.promise(() => releaseCancellation.promise).pipe(Effect.andThen(done))
				}
				return done
			},
		})),
	).pipe(Layer.provideMerge(platform.layer))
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
				yield* Effect.promise(() => replyArrived.promise)
				const path = `/v1/automation_runs/${queued.body.id}`
				expect((yield* call(apiFetch, "POST", `${path}/cancel`)).status).toBe(200)
				const controls = yield* AutomationRunControl
				expect((yield* controls.get(queued.body.id)).cancellation_requested).toBe(true)
				// Let the reply wake the workflow before delivering the cancellation signal.
				releaseReply.resolve()
				const cancelled = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
				expect(cancelled.body).toMatchObject({ status: "cancelled" })
				expect(judged).toEqual([])
			}),
		{ ...platform, layer },
		judge,
	).finally(() => {
		releaseReply.resolve()
		releaseCancellation.resolve()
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
			expect((yield* resume("guessed")).status).toBe(409)
			expect((yield* resume(token)).body).toMatchObject({
				run_id: queued.body.id,
				resolution: "received",
			})
			expect((yield* resume(token)).status).toBe(409)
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
			() =>
				Effect.gen(function* () {
					const runHistory = yield* AutomationRunView
					let settlementReads = 0
					const { fetch: apiFetch } = yield* makeApiHandler.pipe(
						Effect.provideService(AutomationReadWaitTimeout, "50 millis"),
						Effect.provideService(AutomationRunView, {
							...runHistory,
							waitFor: (...args) => {
								settlementReads += 1
								return runHistory.waitFor(...args)
							},
							events: (...args) => {
								settlementReads += 1
								return runHistory.events(...args)
							},
						}),
					)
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
					expect(settlementReads).toBe(0)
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
								session_id: `${queued.body.session_id}_draft`,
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

it(
	"polls on its alarm, retains cursors on failure, and fires only for new pages",
	{ timeout: 60_000 },
	() => {
		let now = Date.parse(NOW)
		const platform = InMemory.make({ now: () => now })
		const cursors: Array<string | null> = []
		const network = (async (input: RequestInfo | URL) => {
			const url = new URL(new Request(input).url)
			cursors.push(url.searchParams.get("offset"))
			if (cursors.length === 3) {
				return new Response(null, { status: 503 })
			}
			const cursor = cursors.length < 4 ? "alpha + one" : "beta"
			return Response.json({ items: [{ id: cursor }], cursor })
		}) as typeof fetch
		return run(
			(apiFetch) =>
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
					const path = `/v1/automations/${saved.body.id}`
					yield* platform.control.drain
					const tick = Effect.gen(function* () {
						now += 60_001
						yield* platform.control.drain
					})
					const poll = Effect.gen(function* () {
						const expected = DateTime.formatIso(DateTime.makeUnsafe(now))
						const read = call<{
							readonly last_poll?: { readonly at: string; readonly problem: string | null }
						}>(apiFetch, "GET", path)
						return yield* read.pipe(
							Effect.repeat({
								schedule: Schedule.spaced("100 millis"),
								times: 100,
								until: ({ body }) => body.last_poll?.at === expected,
							}),
						)
					})
					yield* tick
					expect(
						(yield* poll).body,
						JSON.stringify({ cursors, failures: platform.control.failures }),
					).toMatchObject({
						last_poll: { at: DateTime.formatIso(DateTime.makeUnsafe(now)), problem: null },
					})
					const first = yield* settledRuns(apiFetch, saved.body.id, 1)
					expect(first.body).toMatchObject({
						data: [{ status: "succeeded", trigger: { type: "poll" }, result: "alpha + one" }],
					})
					yield* tick
					expect((yield* poll).body).toMatchObject({ run_count: 1, last_poll: { problem: null } })
					yield* tick
					expect((yield* poll).body).toMatchObject({
						run_count: 1,
						last_poll: { problem: "The polling endpoint could not be reached." },
					})
					yield* tick
					const updated = yield* settledRuns(apiFetch, saved.body.id, 2)
					expect(updated.body).toMatchObject({
						data: [{ result: "alpha + one" }, { result: "beta" }],
					})
					expect(cursors).toEqual([null, "alpha + one", "alpha + one", "alpha + one"])
					expect((yield* call(apiFetch, "POST", path, { polling: null })).status).toBe(200)
					yield* tick
					expect(cursors).toHaveLength(4)
				}),
			platform,
			undefined,
			network,
		)
	},
)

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

it("fires a one-time schedule once and retires its alarm", { timeout: 60_000 }, () => {
	let now = Date.parse(NOW)
	const platform = InMemory.make({ now: () => now })
	const at = new Date(now + 60_000).toISOString()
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
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					...automation,
					schedule: { type: "once", at },
				})
				expect(created.status).toBe(201)
				expect(created.body).toMatchObject({
					schedule: { type: "once", at },
					upcoming_runs_at: [at],
				})
				yield* platform.control.drain
				now += 60_001
				yield* platform.control.drain
				const path = `/v1/automations/${created.body.id}`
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
				now += 3_600_000
				yield* platform.control.drain
				const settled = yield* call(apiFetch, "GET", path)
				expect(settled.body).toMatchObject({
					run_count: 1,
					pause_reason: "schedule_exhausted",
					upcoming_runs_at: [],
				})
			}),
		platform,
	)
})

it("retries a one-time schedule after the firing limit clears", { timeout: 60_000 }, () => {
	let now = Date.parse(NOW)
	const platform = InMemory.make({ now: () => now })
	const at = new Date(now + 60_000).toISOString()
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Once with a full run queue",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Wait."),
					schedule: { type: "once", at },
					start: "source",
					nodes: {
						source: {
							type: "if",
							cases: [
								{
									when: { all: [{ value: "{{trigger.type}}", op: "equals", to: "schedule" }] },
									then: "done",
								},
							],
							else: "wait",
						},
						wait: {
							type: "wait",
							until: { signal: "ready", timeout: 3600 },
							then: { out: "done", timed_out: null },
						},
						done: { type: "end", result: "once" },
					},
				})
				expect(created.status).toBe(201)
				const id = AutomationId.make(created.body.id)
				const path = `/v1/automations/${id}`
				const request = (index: number) =>
					call<RunBody>(apiFetch, "POST", `${path}/run`, undefined, {
						"idempotency-key": `once-firing-limit-${index}`,
					})
				const first = yield* request(0)
				expect(first.status).toBe(201)
				const manual = yield* Effect.forEach(
					Array.from({ length: MAX_AUTOMATION_INFLIGHT_RUNS - 1 }, (_, index) => index + 1),
					request,
					{ concurrency: 8 },
				)
				expect(manual.every(({ status }) => status === 201)).toBe(true)
				yield* platform.control.drain
				now += 60_001
				yield* platform.control.drain
				const pending = (retryAt: number) => {
					const expected = DateTime.formatIso(DateTime.makeUnsafe(retryAt))
					return atTime(call<AutomationBody>(apiFetch, "GET", path), now).pipe(
						Effect.map(({ body }) => body),
						Effect.repeat({
							schedule: Schedule.spaced("50 millis"),
							times: 100,
							until: ({ upcoming_runs_at }) => upcoming_runs_at?.[0] === expected,
						}),
					)
				}
				const firstRetryAt = now + 60_000
				expect(yield* pending(firstRetryAt)).toMatchObject({
					status: "active",
					pause_reason: null,
					run_count: MAX_AUTOMATION_INFLIGHT_RUNS,
					upcoming_runs_at: [DateTime.formatIso(DateTime.makeUnsafe(firstRetryAt))],
				})
				now = firstRetryAt
				yield* platform.control.drain
				expect(yield* pending(now + 60_000)).toMatchObject({
					run_count: MAX_AUTOMATION_INFLIGHT_RUNS,
					upcoming_runs_at: [DateTime.formatIso(DateTime.makeUnsafe(now + 60_000))],
				})
				expect(
					(yield* call(apiFetch, "POST", `/v1/automation_runs/${first.body.id}/cancel`)).status,
				).toBe(200)
				const runPath = `${path}/runs/${MAX_AUTOMATION_INFLIGHT_RUNS + 1}`
				const automations = yield* Automation
				const { reported, activation } = yield* automations.get(id).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("100 millis"),
						times: 100,
						until: (state) => state.reported === 1,
					}),
				)
				expect(reported).toBe(1)
				const stale = yield* automations.send(
					new FireAutomation({
						automation_id: id,
						activation,
						scheduled_at: Date.parse(at),
						retry_at: firstRetryAt,
					}),
				)
				expect(stale.events).toEqual([])
				expect((yield* call(apiFetch, "GET", runPath)).status).toBe(404)
				now += 60_000
				yield* platform.control.drain
				const scheduled = yield* call<RunBody>(apiFetch, "GET", runPath).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("100 millis"),
						times: 100,
						until: ({ body }) => body.status === "succeeded",
					}),
				)
				expect(scheduled.body).toMatchObject({
					status: "succeeded",
					result: "once",
					trigger: { type: "schedule", scheduled_at: at },
				})
				now += 120_000
				yield* platform.control.drain
				const exhausted = yield* atTime(call<AutomationBody>(apiFetch, "GET", path), now).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("50 millis"),
						times: 100,
						until: ({ body }) => body.pause_reason === "schedule_exhausted",
					}),
				)
				expect(exhausted.body).toMatchObject({
					status: "paused",
					pause_reason: "schedule_exhausted",
					run_count: MAX_AUTOMATION_INFLIGHT_RUNS + 1,
					upcoming_runs_at: [],
				})
			}),
		platform,
	)
})

it("keeps a one-time schedule visible after a polling run", { timeout: 60_000 }, () => {
	let now = Date.parse(NOW)
	const platform = InMemory.make({ now: () => now })
	const at = DateTime.formatIso(DateTime.makeUnsafe(now + 90_000))
	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Poll and schedule",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Finish."),
					start: "end",
					nodes: { end: { type: "end", result: "done" } },
					schedule: { type: "once", at },
					polling: { url: "https://poll.example.com/feed", every_seconds: 60 },
				})
				expect(created.status).toBe(201)
				yield* platform.control.drain
				now += 60_001
				yield* platform.control.drain
				expect((yield* settledRuns(apiFetch, created.body.id, 1)).body).toMatchObject({
					data: [{ trigger: { type: "poll" }, status: "succeeded" }],
				})
				const path = `/v1/automations/${created.body.id}`
				expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ upcoming_runs_at: [at] })
				now += 30_000
				yield* platform.control.drain
				expect((yield* settledRuns(apiFetch, created.body.id, 2)).body).toMatchObject({
					data: [
						{ trigger: { type: "poll" }, status: "succeeded" },
						{ trigger: { type: "schedule", scheduled_at: at }, status: "succeeded" },
					],
				})
				const filtered = yield* call(
					apiFetch,
					"GET",
					`/v1/automation_runs?automation_id=${created.body.id}&trigger_type=poll`,
				)
				expect(filtered.status).toBe(200)
				expect(filtered.body).toMatchObject({
					data: [{ run: 1, trigger: { type: "poll" } }],
					next_page: null,
				})
				expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({
					status: "active",
					upcoming_runs_at: [],
				})
			}),
		platform,
		undefined,
		async () => Response.json({ items: ["new item"], cursor: "next" }),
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

it("returns the same rerun receipt after an edit removes the original start node", () =>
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
			const replay = `/v1/automation_runs/${original.body.id}/rerun?start=old_end`
			const headers = { "idempotency-key": "retry-old-start" }
			const accepted = yield* call<RunBody>(apiFetch, "POST", replay, undefined, headers)
			expect(accepted.status).toBe(201)
			const changed = yield* call(apiFetch, "POST", path, {
				start: "new_end",
				nodes: { new_end: { type: "end" } },
			})
			expect(changed.status).toBe(200)
			expect(yield* call(apiFetch, "POST", replay, undefined, headers)).toEqual(accepted)
			expect((yield* call<ErrorBody>(apiFetch, "POST", replay)).body.error.code).toBe(
				"automation_graph_unusable",
			)
			expect((yield* call(apiFetch, "GET", path)).body).toMatchObject({ run_count: 2 })
		}),
	))

it("prevents versioned archive of an agent or environment used only by a workflow node", () =>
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
			for (const target of [`agents/${node.agentId}`, `environments/${node.environmentId}`]) {
				const result = yield* call<ErrorBody>(apiFetch, "POST", `/v1/${target}/archive?version=1`)
				expect(result.status).toBe(409)
				expect(result.body.error).toEqual({
					type: "conflict_error",
					message: `Automation ${created.body.id} still references this resource.`,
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

it(
	"calibrates labelled decisions from saved predictions and replays them after a question edit",
	{ timeout: 60_000 },
	() => {
		const requests: Array<string> = []
		const judge: typeof fetch = async (input, init) => {
			const body = Schema.decodeUnknownSync(Schema.Struct({ state: Schema.String }))(
				await new Request(input, init).json(),
			)
			requests.push(body.state)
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
					const updated = yield* call(apiFetch, "POST", path, {
						start: graph.start,
						nodes: {
							...graph.nodes,
							gate: {
								...graph.nodes.gate,
								question: { type: "yes_no", ask: "Does this meet the revised criteria?" },
							},
						},
					})
					expect(updated.status).toBe(200)
					const replay = yield* call(apiFetch, "GET", route)
					expect(replay.body).toEqual(calibrated.body)
					expect(requests.slice(2).toSorted()).toEqual(["discard", "keep"])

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
					expect(requests.slice(4)).toEqual(["discard"])
					const view = yield* AutomationView
					const firings = yield* view.list(Automation.ref(AutomationId.make(saved.body.id)), {
						where: { _tag: "automation.fired" },
					})
					expect(firings.entries).toHaveLength(2)
					expect(firings.entries[0]?.event).toMatchObject({ run: 1, delivery_erased: true })
					expect(firings.entries[0]?.event).not.toHaveProperty("delivery")
					expect(firings.entries[0]?.event).not.toHaveProperty("incoming_event")
					let firingReads = 0
					const { fetch: observed } = yield* makeApiHandler.pipe(
						Effect.provideService(AutomationView, {
							...view,
							list: (target, options) => {
								if (target.id === saved.body.id) {
									firingReads += 1
								}
								return view.list(target, options)
							},
						}),
					)
					const reportPage = yield* call<{ data: ReadonlyArray<RunBody> }>(
						observed,
						"GET",
						`${path}/runs?order=asc`,
					)
					expect(reportPage.status).toBe(200)
					expect(reportPage.body.data.map(({ run }) => run)).toEqual([1, 2])
					expect(firingReads).toBe(1)
					const clear = yield* sendRequest(apiFetch, {
						method: "DELETE",
						path: `${path}/nodes/gate/feedback`,
						headers: AUTH_HEADERS,
					})
					expect(clear.status).toBe(200)
					expect((yield* call(apiFetch, "GET", route)).body).toMatchObject({
						samples: 0,
						suggested_sure_at: null,
					})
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
		const platform = InMemory.make({ now: () => now })
		const queued = Deferred.makeUnsafe<Effect.Effect<void>>()
		const layer = Layer.effect(
			Platform,
			Effect.map(Platform, (underlying) => ({
				...underlying,
				model: (model) =>
					Effect.map(underlying.model(model), (host) => ({
						...host,
						policy: (policy, kit) =>
							Effect.map(host.policy(policy, kit), (store) => {
								switch (kit.name) {
									case "StartAutomationRun":
										return {
											...store,
											receive: (delivery) =>
												Deferred.succeed(queued, store.receive(delivery)).pipe(Effect.asVoid),
										}
									case "EnsureAutomationRunStarted":
										return { ...store, receive: () => Effect.void }
									default:
										return store
								}
							}),
					})),
			})),
		).pipe(Layer.provideMerge(platform.layer))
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
					const dispatch = yield* Deferred.await(queued).pipe(
						Effect.timeout("3 seconds"),
						Effect.orDie,
					)
					now += 17_000
					const startedAt = DateTime.formatIso(DateTime.makeUnsafe(now))
					yield* dispatch
					yield* platform.control.drain
					const path = `/v1/automation_runs/${accepted.body.id}`
					const waiting = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
					expect(waiting.body).toMatchObject({ status: "waiting", created_at: NOW })
					yield* platform.control.drain
					now += 31_000
					const { fetch: laterFetch } = yield* atTime(makeApiHandler, now)
					const approved = yield* call(laterFetch, "POST", `${path}/approval`, {
						node: "review",
						resolution: "approved",
					})
					expect(approved.status).toBe(200)
					yield* platform.control.drain

					const finished = yield* readSettledRun(call<RunBody>(apiFetch, "GET", path))
					expect(finished.body.status).toBe("succeeded")
					expect(finished.body.created_at).toBe(NOW)
					expect(
						(yield* call<RunBody>(apiFetch, "GET", `${endpoint}/runs/${accepted.body.run}`)).body,
					).toMatchObject({
						id: accepted.body.id,
						created_at: NOW,
					})
					const history = (createdAt: string) => {
						const params = new URLSearchParams({
							automation_id: created.body.id,
							status: "succeeded",
							"created_at[gte]": createdAt,
							"created_at[lte]": createdAt,
						})
						return call<{ data: ReadonlyArray<RunBody> }>(
							apiFetch,
							"GET",
							`/v1/automation_runs?${params}`,
						)
					}
					const included = yield* history(NOW).pipe(
						Effect.repeat({
							schedule: Schedule.spaced("10 millis"),
							times: 20,
							until: ({ body }) => body.data.some(({ id }) => id === accepted.body.id),
						}),
					)
					expect(included.status).toBe(200)
					expect(included.body.data).toMatchObject([
						{ id: accepted.body.id, status: "succeeded", created_at: NOW },
					])
					expect((yield* history(startedAt)).body.data).toEqual([])
					expect((yield* history(DateTime.formatIso(DateTime.makeUnsafe(now)))).body.data).toEqual(
						[],
					)
				}),
			{ ...platform, layer },
		)
	},
)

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

it(
	"tells a caller over the per-minute firing limit when the window reopens",
	{ timeout: 60_000 },
	() => {
		let now = Date.parse(NOW) - 15_500
		const platform = InMemory.make({ now: () => now })
		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Busy minute",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message("Review."),
						start: "done",
						nodes: { done: { type: "end" } },
					})
					expect(created.status).toBe(201)
					const id = AutomationId.make(created.body.id)
					const seeded = MAX_AUTOMATION_FIRINGS_PER_MINUTE - 1
					yield* (yield* Automation)
						.import(
							Automation.ref(id),
							Array.from({ length: seeded }, (_, index) => {
								const fired = { run: index + 1, trigger: "manual" as const, scheduled_at: null }
								return [
									new AutomationFired({ ...fired, session_id: sessionIdOfNextRun(id, index) }),
									new AutomationRunCompleted({
										...fired,
										agent_id: agentId,
										agent_version: 1,
										steps: '[{"node":"done","type":"end","exit":null}]',
									}),
								]
							}).flat(),
							{ commandId: "seed-busy-minute", expectedVersion: 1 },
						)
						.pipe(Effect.orDie)
					const path = `/v1/automations/${created.body.id}/run`
					expect((yield* call(apiFetch, "POST", path)).status).toBe(201)
					now = Date.parse(NOW)
					const refused = yield* callWithHeaders<ErrorBody>(apiFetch, "POST", path)
					expect(refused.status).toBe(429)
					expect(refused.body.error.message).toBe(
						"This automation reached its firing limit for the last minute.",
					)
					expect(refused.headers.get("retry-after")).toBe("45")
				}),
			platform,
		)
	},
)

it("limits workflow history reads and keeps settling runs visible", { timeout: 60_000 }, () =>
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
			const automation = `/v1/automations/${created.body.id}`
			const id = AutomationId.make(created.body.id)
			const ref = Automation.ref(id)
			const automations = yield* Automation
			yield* automations
				.import(
					ref,
					Array.from({ length: 50 }, (_, index) => {
						const run = { run: index + 1, trigger: "manual" as const, scheduled_at: null }
						return [
							new AutomationFired({ ...run, session_id: sessionIdOfNextRun(id, index) }),
							new AutomationRunCompleted({
								...run,
								agent_id: agentId,
								agent_version: 1,
								steps: '[{"node":"done","type":"end","exit":null}]',
							}),
						]
					}).flat(),
					{ commandId: "seed-workflow-history", expectedVersion: 1 },
				)
				.pipe(Effect.orDie)
			yield* (yield* AutomationRunView)
				.waitFor(ref, { recorded: { gte: 50 } }, { timeout: "10 seconds" })
				.pipe(Effect.orDie)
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
			expect(waiting.body).toMatchObject({ run: 51, status: "waiting" })

			const controls = yield* AutomationRunControl
			let laterReads = 0
			const { fetch: observedApi } = yield* makeApiHandler.pipe(
				Effect.provideService(AutomationRunControl, {
					...controls,
					get: (target) => {
						if (target === queued.body.id) {
							laterReads += 1
						}
						return controls.get(target)
					},
				}),
			)
			const first = yield* call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
				observedApi,
				"GET",
				`${automation}/runs?order=asc&limit=1`,
			)
			expect(first.status).toBe(200)
			expect(first.body.data.map(({ run }) => run)).toEqual([1])
			expect(first.body.next_page).toBe("1")
			expect(laterReads).toBe(0)

			const last = yield* call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
				observedApi,
				"GET",
				`${automation}/runs?limit=1`,
			)
			expect(last.status).toBe(200)
			expect(last.body.data).toMatchObject([{ id: queued.body.id, status: "waiting" }])
			expect(laterReads).toBe(1)

			const runs = yield* AutomationRunView
			const runPath = `/v1/automation_runs/${queued.body.id}`
			const { fetch: settlingApi } = yield* makeApiHandler.pipe(
				Effect.provideService(AutomationRunView, {
					...runs,
					list: (target, options) =>
						runs.list(target, options).pipe(
							Effect.tap(() =>
								Effect.gen(function* () {
									const approved = yield* call(apiFetch, "POST", `${runPath}/approval`, {
										node: "review",
										resolution: "approved",
									})
									expect(approved.status).toBe(200)
									const finished = yield* readSettledRun(call<RunBody>(apiFetch, "GET", runPath))
									expect(finished.body.status).toBe("succeeded")
								}),
							),
						),
				}),
			)
			const duringSettlement = yield* call<{
				data: ReadonlyArray<RunBody>
				next_page: string | null
			}>(settlingApi, "GET", `${automation}/runs?order=desc&limit=1`)
			expect(duringSettlement.status).toBe(200)
			expect(duringSettlement.body.data).toMatchObject([{ id: queued.body.id }])
			expect(duringSettlement.body.next_page).toBe("51")
		}),
	),
)

it("bounds active history reads across an inherited run backlog", { timeout: 60_000 }, () =>
	run((apiFetch) =>
		Effect.gen(function* () {
			const { agentId, environmentId } = yield* prerequisites(apiFetch)
			const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
				name: "Inherited backlog",
				agent: agentId,
				environment_id: environmentId,
				initial_events: message("Review."),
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
			expect(created.status).toBe(201)
			const id = AutomationId.make(created.body.id)
			const ref = Automation.ref(id)
			const automations = yield* Automation
			const backlog = 205
			yield* automations
				.import(
					ref,
					Array.from(
						{ length: backlog },
						(_, index) =>
							new AutomationFired({
								run: index + 1,
								trigger: "manual",
								scheduled_at: null,
								session_id: sessionIdOfNextRun(id, index),
							}),
					),
					{ commandId: "import-outstanding-runs", expectedVersion: 1 },
				)
				.pipe(Effect.orDie)
			const firings = yield* AutomationView
			yield* firings
				.waitFor(ref, { runs: { gte: backlog } }, { timeout: "10 seconds" })
				.pipe(Effect.orDie)
			const controls = yield* AutomationRunControl
			yield* controls.send(
				new OpenAutomationRunWait({
					run_id: automationRunId(id, backlog),
					automation_id: id,
					trigger: "manual",
					wait: {
						kind: "approval",
						node: "review",
						message: "Approve the item",
						deadline: Date.parse(NOW) + 60_000,
					},
				}),
			)
			let reads = 0
			let firingReads = 0
			const { fetch: observedApi } = yield* makeApiHandler.pipe(
				Effect.provideService(AutomationRunControl, {
					...controls,
					get: (target) => {
						reads += 1
						return controls.get(target)
					},
				}),
				Effect.provideService(AutomationView, {
					...firings,
					list: (target, options) => {
						firingReads += 1
						return firings.list(target, options)
					},
				}),
			)
			const list = Effect.fnUntraced(function* (query: string) {
				reads = 0
				firingReads = 0
				const page = yield* call<{ data: ReadonlyArray<RunBody>; next_page: string | null }>(
					observedApi,
					"GET",
					`/v1/automations/${id}/runs?limit=1&${query}`,
				)
				expect(page.status).toBe(200)
				return {
					runs: page.body.data.map(({ run }) => run),
					next: page.body.next_page,
					reads,
					firingReads,
				}
			})
			const first = yield* list("status=queued&order=asc")
			expect(first).toMatchObject({ runs: [1], next: "1" })
			expect(first.reads).toBeLessThanOrEqual(50)

			// Reporting out of order splits the historical suffix around the completed run.
			yield* automations
				.import(
					ref,
					[
						new AutomationRunCompleted({
							run: 2,
							trigger: "manual",
							scheduled_at: null,
							agent_id: agentId,
							agent_version: 1,
							steps: "[]",
						}),
					],
					{ commandId: "report-run-out-of-order", expectedVersion: backlog + 1 },
				)
				.pipe(Effect.orDie)
			yield* controls
				.import(
					AutomationRunControl.ref(automationRunId(id, 2)),
					[new AutomationRunReportSettled({})],
					{
						commandId: "settle-run-out-of-order",
						expectedVersion: 0,
					},
				)
				.pipe(Effect.orDie)
			expect((yield* controls.get(automationRunId(id, 2))).report).toBe("settled")
			expect(yield* list(`status=queued&order=asc&page=${first.next}`)).toMatchObject({
				runs: [3],
				next: "3",
			})
			expect(yield* list("status=queued&order=desc&page=3")).toMatchObject({ runs: [1] })
			const descending = yield* list("status=queued")
			expect(descending).toMatchObject({ runs: [204], next: "204" })
			expect(descending.reads).toBeLessThanOrEqual(50)
			expect(yield* list(`status=queued&order=desc&page=${descending.next}`)).toMatchObject({
				runs: [203],
				next: "203",
			})
			const sparse = yield* list("status=waiting&order=asc")
			expect(sparse).toMatchObject({ runs: [], next: "200", firingReads: 0 })
			expect(sparse.reads).toBeLessThanOrEqual(200)

			const requested: Array<string | null> = []
			const fetchWithContext = Effect.runPromiseWith(yield* Effect.context<never>())
			const sdk = new Checkfu({
				baseURL: "http://localhost",
				apiKey: TEST_API_KEY,
				maxRetries: 0,
				fetch: (input, init) => {
					const request = new Request(input, init)
					const url = new URL(request.url)
					requested.push(url.searchParams.get("page"))
					return fetchWithContext(
						sendRequest(observedApi, {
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
			expect(found).toEqual([backlog])
			expect(requested).toEqual([null, sparse.next])
		}),
	),
)

it("keeps a closed workflow visible while its result is being recorded", () => {
	const runtime = InMemory.make({ now: () => Date.parse(NOW) })
	const recording = Deferred.makeUnsafe<void>()
	const release = Deferred.makeUnsafe<void>()
	const layer = Layer.effect(
		Platform,
		Effect.map(Platform, (platform) => ({
			...platform,
			model: (model) =>
				Effect.map(platform.model(model), (host) => ({
					...host,
					decision: (decision, kit) =>
						Effect.map(host.decision!(decision, kit), (store) => ({
							...store,
							send: (command, meta) => {
								const send = store.send(command, meta)
								return Predicate.hasProperty(command, "_tag") &&
									command._tag === "RouteAutomationRun"
									? Deferred.succeed(recording, undefined).pipe(
											Effect.andThen(Deferred.await(release)),
											Effect.andThen(send),
										)
									: send
							},
						})),
				})),
		})),
	).pipe(Layer.provideMerge(runtime.layer))

	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Workflow result",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Record the result."),
					start: "done",
					nodes: { done: { type: "end", result: "Recorded" } },
				})
				expect(created.status).toBe(201)
				const path = `/v1/automations/${created.body.id}`
				const started = yield* call<RunBody>(apiFetch, "POST", `${path}/run`)
				expect(started.status).toBe(201)
				yield* Deferred.await(recording).pipe(Effect.timeout("5 seconds"), Effect.orDie)
				expect(yield* (yield* AutomationRunControl).get(started.body.id)).toMatchObject({
					stop: "finished",
					wait: null,
				})
				for (const suffix of ["", "?status=running"]) {
					const history = yield* call(apiFetch, "GET", `${path}/runs${suffix}`)
					expect(history.status).toBe(200)
					expect(history.body).toMatchObject({ data: [{ id: started.body.id, status: "running" }] })
				}
				const { fetch: readWhileSettling } = yield* makeApiHandler.pipe(
					Effect.provideService(AutomationReadWaitTimeout, "50 millis"),
				)
				for (const route of [`${path}/runs/1`, `/v1/automation_runs/${started.body.id}`]) {
					const detail = yield* call<RunBody>(readWhileSettling, "GET", route)
					expect(detail.status).toBe(200)
					expect(detail.body).toMatchObject({ id: started.body.id, status: "running" })
				}
				const all = yield* call(
					readWhileSettling,
					"GET",
					`/v1/automation_runs?automation_id=${created.body.id}&status=running`,
				)
				expect(all.status).toBe(200)
				expect(all.body).toMatchObject({ data: [{ id: started.body.id, status: "running" }] })
				yield* Deferred.succeed(release, undefined)
				const finished = yield* settledRuns(apiFetch, created.body.id, 1)
				expect(finished.body).toMatchObject({
					data: [{ id: started.body.id, status: "succeeded", result: "Recorded" }],
				})
			}).pipe(Effect.ensuring(Deferred.succeed(release, undefined))),
		{ ...runtime, layer },
	)
})

it("keeps the original turn outcome across all run reads after a later turn and archive", () =>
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
		}),
	))

it("runs an on-demand automation and cancels its schedule without reviving stale alarms", () =>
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
			const owner = yield* Automation
			const automation_id = AutomationId.make(id)
			const scheduled_at = Date.parse(NOW) + 60_000
			const idle = yield* owner.get(automation_id)
			expect(
				(yield* owner.send(
					new FireAutomation({ automation_id, activation: idle.activation, scheduled_at }),
				)).events,
			).toEqual([])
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
			const result = yield* call(apiFetch, "GET", `/v1/automation_runs/${queued.body.id}`)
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
			const active = yield* owner.get(automation_id)
			const unscheduled = yield* call(apiFetch, "POST", path, { schedule: null, revision: 2 })
			expect(unscheduled.status).toBe(200)
			expect(unscheduled.body).toMatchObject({ schedule: null, status: "active", revision: 3 })
			expect(
				(yield* owner.send(
					new FireAutomation({ automation_id, activation: active.activation, scheduled_at }),
				)).events,
			).toEqual([])
			expect((yield* owner.get(automation_id)).runs).toBe(1)
		}),
	))

it(
	"keeps capacity assignment through an idempotent create, guarded archive, and slot release",
	() =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const standard = yield* prerequisites(apiFetch)
				const partitioned = yield* prerequisites(apiFetch)
				const unrelated = yield* prerequisites(apiFetch)
				const shared = yield* prerequisites(apiFetch)
				const idle = yield* prerequisites(apiFetch)
				const scope = (capacityId: string, ids: ReadonlyArray<AutomationId> | null) => ({
					capacityId,
					archiveInventory: Effect.succeed(ids),
				})
				const create = (key: string, capacityId: string, target = standard) =>
					call<AutomationBody>(
						apiFetch,
						"POST",
						"/v1/automations",
						{
							name: "Partitioned report",
							agent: target.agentId,
							environment_id: target.environmentId,
							initial_events: message("report"),
							schedule: weekdayMornings,
						},
						{ "idempotency-key": key },
					).pipe(Effect.provideService(AutomationCapacityScope, scope(capacityId, [])))
				const original = yield* create("default", AUTOMATION_CAPACITY)
				expect(original.status).toBe(201)
				const resumed = yield* create("default", "partition:one")
				expect(resumed.status).toBe(201)
				expect(resumed.body.id).toBe(original.body.id)

				const first = yield* create("scoped-one", "partition:one", partitioned)
				const second = yield* create("scoped-two", "partition:two", unrelated)
				const cotenant = yield* create("scoped-peer", "partition:one", shared)
				expect(first.status).toBe(201)
				expect(second.status).toBe(201)
				expect(cotenant.status).toBe(201)
				const capacity = yield* AutomationCapacity
				expect((yield* capacity.get(AUTOMATION_CAPACITY)).reserved).toBe(1)
				expect((yield* capacity.get("partition:one")).reserved).toBe(2)
				expect((yield* capacity.get("partition:two")).reserved).toBe(1)
				const firstId = AutomationId.make(first.body.id)
				const secondId = AutomationId.make(second.body.id)
				const partitionScope = scope("partition:one", [
					firstId,
					AutomationId.make(cotenant.body.id),
				])
				const archivePaths = (target: {
					readonly agentId: string
					readonly environmentId: string
				}) => [`/v1/agents/${target.agentId}`, `/v1/environments/${target.environmentId}`]
				for (const path of archivePaths(partitioned)) {
					const blocked = yield* call<ErrorBody>(
						apiFetch,
						"POST",
						`${path}/archive?version=1`,
					).pipe(Effect.provideService(AutomationCapacityScope, partitionScope))
					expect(blocked.status).toBe(409)
					expect(blocked.body.error.message).toContain(firstId)
					expect(
						(yield* call<{ archived_at: string | null }>(apiFetch, "GET", path)).body.archived_at,
					).toBeNull()
				}
				for (const path of archivePaths(idle)) {
					const archived = yield* call<{ archived_at: string | null }>(
						apiFetch,
						"POST",
						`${path}/archive?version=1`,
					).pipe(Effect.provideService(AutomationCapacityScope, partitionScope))
					expect(archived.status).toBe(200)
					expect(archived.body.archived_at).not.toBeNull()
				}
				const unavailableId = AutomationId.make("auto_ffffffffffffffffffffffffffffffff")
				for (const ids of [null, [], [unavailableId], [secondId], [firstId, firstId]]) {
					const incomplete = yield* call<ErrorBody>(
						apiFetch,
						"POST",
						`/v1/agents/${partitioned.agentId}/archive?version=1`,
					).pipe(Effect.provideService(AutomationCapacityScope, scope("partition:one", ids)))
					expect(incomplete.status).toBe(503)
					expect(incomplete.body.error.message).not.toContain(unavailableId)
					expect(incomplete.body.error.message).not.toContain(secondId)
				}
				const mixedOwners = scope("partition:one", [firstId, secondId])
				for (const path of archivePaths(unrelated)) {
					const refused = yield* call<ErrorBody>(
						apiFetch,
						"POST",
						`${path}/archive?version=1`,
					).pipe(Effect.provideService(AutomationCapacityScope, mixedOwners))
					expect(refused.status).toBe(503)
					expect(refused.body.error.message).not.toContain(secondId)
					expect(
						(yield* call<{ archived_at: string | null }>(apiFetch, "GET", path)).body.archived_at,
					).toBeNull()
				}
				for (const automation of [original, first]) {
					for (let retry = 0; retry < 2; retry++) {
						const archive = yield* call(
							apiFetch,
							"POST",
							`/v1/automations/${automation.body.id}/archive?revision=1`,
						)
						expect(archive.status).toBe(200)
					}
				}
				yield* Effect.gen(function* () {
					const unpartitioned = yield* capacity.get(AUTOMATION_CAPACITY)
					const one = yield* capacity.get("partition:one")
					if (unpartitioned.reserved !== 0 || one.reserved !== 1) {
						return yield* Effect.fail("slot release still queued")
					}
				}).pipe(Effect.retry({ times: 50, schedule: Schedule.spaced("20 millis") }), Effect.orDie)
				expect((yield* capacity.get("partition:two")).reserved).toBe(1)

				const hosted = yield* Internals
				const readEvents = hosted.aggregates.get(AutomationCapacity.aggregateName)?.events
				if (readEvents === undefined) {
					throw new Error("The fixture did not expose the capacity journal.")
				}
				const releases = (owner: string) =>
					Effect.gen(function* () {
						const history = yield* readEvents(owner)
						const decoded = yield* Effect.forEach(history, ({ event }) =>
							hosted.kernel.decodeEvent(event),
						)
						return decoded.filter(Schema.is(AutomationSlotReleased))
					})
				expect(yield* releases(AUTOMATION_CAPACITY)).toEqual([
					{ _tag: "automation_slot.released", automation_id: original.body.id },
				])
				expect(yield* releases("partition:one")).toEqual([
					{ _tag: "automation_slot.released", automation_id: first.body.id },
				])
				expect(yield* releases("partition:two")).toEqual([])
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

it("replays committed Automation creation after a saved input is removed", () => {
	const runtime = InMemory.make({ now: () => Date.parse(NOW) })
	const resolving = Deferred.makeUnsafe<void>()
	const release = Deferred.makeUnsafe<void>()
	let blockNextLookup = false
	const layer = Layer.effect(
		Platform,
		Effect.map(Platform, (platform) => ({
			...platform,
			model: (model) =>
				Effect.map(platform.model(model), (host) => ({
					...host,
					aggregate: (aggregate, kit) =>
						Effect.map(host.aggregate(aggregate, kit), (store) =>
							kit.name !== "MemoryStore"
								? store
								: {
										...store,
										state: (id) =>
											Effect.suspend(() => {
												if (!blockNextLookup) {
													return store.state(id)
												}
												blockNextLookup = false
												return Deferred.succeed(resolving, undefined).pipe(
													Effect.andThen(Deferred.await(release)),
													Effect.andThen(store.state(id)),
												)
											}),
									},
						),
				})),
		})),
	).pipe(Layer.provideMerge(runtime.layer))
	return run(
		(apiFetch) =>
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
				blockNextLookup = true
				const inFlight = yield* Effect.forkChild(send("saved-input-replay"))
				yield* Deferred.await(resolving).pipe(Effect.timeout("3 seconds"), Effect.orDie)
				const created = yield* send("saved-input-replay")
				expect(created.status).toBe(201)
				const deleted = yield* call(apiFetch, "DELETE", `/v1/memory_stores/${memory.body.id}`)
				expect(deleted.status).toBe(200)
				yield* Deferred.succeed(release, undefined)
				const concurrent = yield* Fiber.join(inFlight)
				expect(concurrent.status).toBe(201)
				expect(concurrent.body.id).toBe(created.body.id)
				const replayed = yield* send("saved-input-replay")
				expect(replayed.status).toBe(201)
				expect(replayed.body.id).toBe(created.body.id)
				expect(
					(yield* send("saved-input-replay", { ...body, name: "Another report" })).status,
				).toBe(409)
				expect((yield* send("saved-input-different")).status).toBe(404)
			}).pipe(Effect.ensuring(Deferred.succeed(release, undefined))),
		{ ...runtime, layer },
	)
})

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

it.each([
	{ mounted: false, activePolicy: "StartAutomationRun" },
	{ mounted: true, activePolicy: "StartAutomationRun" },
	{ mounted: false, activePolicy: "EnsureAutomationRunStarted" },
	{ mounted: true, activePolicy: "EnsureAutomationRunStarted" },
])(
	"recovers committed opening when $activePolicy is redelivered with mounts $mounted",
	({ mounted, activePolicy }) => {
		const runtime = InMemory.make({ now: () => Date.parse(NOW) })
		const interrupted = Deferred.makeUnsafe<void>()
		const redelivery = Deferred.makeUnsafe<Effect.Effect<void>>()
		let stopFirstReport = true
		const layer = Layer.effect(
			Platform,
			Effect.map(Platform, (platform) => ({
				...platform,
				model: (model) =>
					Effect.map(platform.model(model), (host) => ({
						...host,
						decision: (decision, kit) =>
							Effect.map(host.decision!(decision, kit), (store) => ({
								...store,
								send: (command, meta) =>
									Effect.suspend(() => {
										if (
											stopFirstReport &&
											Predicate.hasProperty(command, "_tag") &&
											command._tag === "RecordAutomationRunStarted"
										) {
											stopFirstReport = false
											return Deferred.succeed(interrupted, undefined).pipe(
												Effect.andThen(
													Effect.die(new Error("Stopped after committing the automation session")),
												),
											)
										}
										return store.send(command, meta)
									}),
							})),
						policy: (policy, kit) =>
							Effect.map(host.policy(policy, kit), (store) => {
								if (
									kit.name !== "StartAutomationRun" &&
									kit.name !== "EnsureAutomationRunStarted"
								) {
									return store
								}
								if (kit.name !== activePolicy) {
									return { ...store, receive: () => Effect.void }
								}
								return {
									...store,
									receive: (delivery) => {
										const receive = store.receive(delivery)
										return Deferred.succeed(redelivery, receive).pipe(Effect.andThen(receive))
									},
								}
							}),
					})),
			})),
		).pipe(Layer.provideMerge(runtime.layer))

		return run(
			(apiFetch) =>
				Effect.gen(function* () {
					const { agentId, environmentId } = yield* prerequisites(apiFetch)
					const text = "Write the recovery report."
					const memory = mounted
						? yield* call<{ readonly id: string }>(apiFetch, "POST", "/v1/memory_stores", {
								name: "Recovery notes",
							})
						: undefined
					if (memory !== undefined) {
						expect(memory.status).toBe(201)
					}
					const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
						name: "Recovery report",
						agent: agentId,
						environment_id: environmentId,
						initial_events: message(text),
						schedule: weekdayMornings,
						...(memory === undefined
							? {}
							: {
									resources: [{ type: "memory_store", memory_store_id: memory.body.id }],
								}),
					})
					expect(created.status).toBe(201)
					const id = created.body.id
					const automation = yield* Automation
					const readAutomation = automation.get(AutomationId.make(id))
					const first = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
					const firstSession = `sess_${id}_1`
					expect(first.body).toMatchObject({ status: "queued", session_id: firstSession })
					yield* Deferred.await(interrupted).pipe(Effect.timeout("3 seconds"), Effect.orDie)
					expect(yield* readAutomation).toMatchObject({ runs: 1, reported: 0 })
					expect(
						runtime.control.commits
							.filter((commit) => commit.aggregate === "Session" && commit.id === firstSession)
							.slice(0, 3)
							.map((commit) => commit.index),
					).toEqual([0, 1, 2])
					expect((yield* call(apiFetch, "GET", `/v1/sessions/${firstSession}`)).status).toBe(200)
					if (memory !== undefined) {
						const deleted = yield* call(apiFetch, "DELETE", `/v1/memory_stores/${memory.body.id}`)
						expect(deleted.status).toBe(200)
					}

					yield* Effect.flatten(Deferred.await(redelivery))
					const recovered = yield* settledRuns(apiFetch, id, 1)
					expect(recovered.body.data).toEqual([
						expect.objectContaining({
							run: 1,
							status: "started",
							session_id: firstSession,
							error: null,
						}),
					])
					expect(yield* readAutomation).toMatchObject({ runs: 1, reported: 1 })
					if (memory !== undefined) {
						expect((yield* call(apiFetch, "GET", `/v1/sessions/${firstSession}`)).status).toBe(200)
						return
					}

					const second = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
					const secondSession = `sess_${id}_2`
					expect(second.body).toMatchObject({ status: "queued", session_id: secondSession })
					const settled = yield* settledRuns(apiFetch, id, 2)
					expect(
						settled.body.data.map((entry) => [
							entry.run,
							entry.status,
							entry.session_id,
							entry.error,
						]),
					).toEqual([
						[1, "started", firstSession, null],
						[2, "started", secondSession, null],
					])
					expect(yield* readAutomation).toMatchObject({ runs: 2, reported: 2 })
					expect(
						runtime.control.commits.filter(
							(commit) => commit.aggregate === "Automation" && commit.id === id,
						),
					).toHaveLength(5)
					expect(runtime.control.failures).toHaveLength(1)
					for (const session of [firstSession, secondSession]) {
						yield* waitForSession(
							apiFetch,
							session,
							(state) => state.status === "idle" && state.turn === 1,
						)
						const events = yield* call<{
							data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
						}>(apiFetch, "GET", `/v1/sessions/${session}/events`)
						expect(
							events.body.data
								.filter((event) => event.type === "user.message")
								.map((event) => event.content?.[0]?.text),
						).toEqual([text])
					}
					const discovered = yield* call<{ data: ReadonlyArray<{ id: string }> }>(
						apiFetch,
						"GET",
						`/v1/sessions?automation_id=${id}&statuses=idle&order=asc`,
					)
					expect(discovered.status).toBe(200)
					expect(discovered.body.data.map(({ id }) => id)).toEqual([firstSession, secondSession])
				}),
			{ ...runtime, layer },
		)
	},
)

it("keeps both Automation runs readable when the second opening reports first", () => {
	const runtime = InMemory.make({ now: () => Date.parse(NOW) })
	const firstDelivery = Deferred.makeUnsafe<Effect.Effect<void>>()
	const secondDelivery = Deferred.makeUnsafe<Effect.Effect<void>>()
	let first = true
	const layer = Layer.effect(
		Platform,
		Effect.map(Platform, (platform) => ({
			...platform,
			model: (model) =>
				Effect.map(platform.model(model), (host) => ({
					...host,
					policy: (policy, kit) =>
						Effect.map(host.policy(policy, kit), (store) => {
							if (kit.name === "StartAutomationRun") {
								return { ...store, receive: () => Effect.void }
							}
							if (kit.name !== "EnsureAutomationRunStarted") {
								return store
							}
							return {
								...store,
								receive: (delivery) =>
									Effect.suspend(() => {
										const waiting = first ? firstDelivery : secondDelivery
										first = false
										return Deferred.succeed(waiting, store.receive(delivery)).pipe(Effect.asVoid)
									}),
							}
						}),
				})),
		})),
	).pipe(Layer.provideMerge(runtime.layer))

	return run(
		(apiFetch) =>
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
				const dispatchFirst = yield* Deferred.await(firstDelivery).pipe(
					Effect.timeout("3 seconds"),
					Effect.orDie,
				)
				const updated = yield* call<AutomationBody>(apiFetch, "POST", `/v1/automations/${id}`, {
					revision: created.body.revision,
					initial_events: message("Write the revised report."),
				})
				expect(updated.status).toBe(200)
				const second = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)
				const dispatchSecond = yield* Deferred.await(secondDelivery).pipe(
					Effect.timeout("3 seconds"),
					Effect.orDie,
				)
				expect(first.body).toMatchObject({ run: 1, status: "queued", session_id: `sess_${id}_1` })
				expect(second.body).toMatchObject({ run: 2, status: "queued", session_id: `sess_${id}_2` })

				expect((yield* call(apiFetch, "GET", `/v1/sessions/${first.body.session_id}`)).status).toBe(
					404,
				)
				yield* dispatchSecond
				expect(
					(yield* call(apiFetch, "GET", `/v1/sessions/${second.body.session_id}`)).status,
				).toBe(200)
				yield* dispatchFirst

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
					const events = yield* call<{
						data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
					}>(apiFetch, "GET", `/v1/sessions/${receipt.session_id}/events`)
					expect(events.status).toBe(200)
					expect(events.body.data.filter((event) => event.type === "user.message")).toEqual([
						expect.objectContaining({ content: [{ type: "text", text }] }),
					])
				}
			}),
		{ ...runtime, layer },
	)
})

it("opens a missed firing with the configuration captured when it fired", () => {
	const runtime = InMemory.make({ now: () => Date.parse(NOW) })
	const waiting = Deferred.makeUnsafe<Effect.Effect<void>>()
	const layer = Layer.effect(
		Platform,
		Effect.map(Platform, (platform) => ({
			...platform,
			model: (model) =>
				Effect.map(platform.model(model), (host) => ({
					...host,
					policy: (policy, kit) =>
						Effect.map(host.policy(policy, kit), (store) => {
							if (kit.name === "StartAutomationRun") {
								return { ...store, receive: () => Effect.void }
							}
							if (kit.name !== "EnsureAutomationRunStarted") {
								return store
							}
							return {
								...store,
								receive: (delivery) =>
									Deferred.succeed(waiting, store.receive(delivery)).pipe(Effect.asVoid),
							}
						}),
				})),
		})),
	).pipe(Layer.provideMerge(runtime.layer))

	return run(
		(apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Original report",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Original prompt."),
					schedule: weekdayMornings,
				})
				expect(created.status).toBe(201)
				const path = `/v1/automations/${created.body.id}`
				const queued = yield* call<RunBody>(apiFetch, "POST", `${path}/run`)
				const delivery = yield* Deferred.await(waiting).pipe(
					Effect.timeout("3 seconds"),
					Effect.orDie,
				)
				const edited = yield* call<AutomationBody>(apiFetch, "POST", path, {
					revision: created.body.revision,
					initial_events: message("New prompt."),
				})
				expect(edited.status).toBe(200)
				yield* delivery
				const settled = yield* settledRuns(apiFetch, created.body.id, 1)
				expect(settled.body.data[0]).toMatchObject({ run: 1, status: "started" })
				const history = yield* call<{
					data: ReadonlyArray<{ type: string; content?: ReadonlyArray<{ text: string }> }>
				}>(apiFetch, "GET", `/v1/sessions/${queued.body.session_id}/events`)
				expect(history.body.data.find((event) => event.type === "user.message")?.content).toEqual([
					{ type: "text", text: "Original prompt." },
				])
			}),
		{ ...runtime, layer },
	)
})

describe("Automations API", () => {
	it("guards dependency archives against a missed create or an automation repoint", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const target = yield* prerequisites(apiFetch)
				const other = yield* prerequisites(apiFetch)
				const archiveAgent = yield* ArchiveAgentIfCurrentDecision
				const archiveEnvironment = yield* ArchiveEnvironmentIfCurrentDecision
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
				const omitted = yield* Effect.result(
					archiveAgent.send(
						new ArchiveAgentIfCurrent({
							agent_id: agent,
							expected_version: 1,
							inventory: [],
							capacity_id: AUTOMATION_CAPACITY,
						}),
					),
				)
				expect(omitted).toMatchObject({
					_tag: "Failure",
					failure: { _tag: "AutomationInventoryChanged" },
				})

				const id = AutomationId.make(created.body.id)
				const inventory = [
					{
						id,
						revision: created.body.revision,
						agent_id: AgentId.make(other.agentId),
						environment_id: EnvironmentId.make(other.environmentId),
					},
				]
				const url = `/v1/automations/${id}`
				const repointed = yield* call<AutomationBody>(apiFetch, "POST", url, {
					agent,
					environment_id: environment,
				})
				expect(repointed.status).toBe(200)
				const stale = yield* Effect.result(
					archiveEnvironment.send(
						new ArchiveEnvironmentIfCurrent({
							environment_id: environment,
							expected_version: 1,
							inventory,
							capacity_id: AUTOMATION_CAPACITY,
						}),
					),
				)
				expect(stale).toMatchObject({
					_tag: "Failure",
					failure: { _tag: "AutomationInventoryChanged" },
				})
				const paused = yield* call<AutomationBody>(apiFetch, "POST", `${url}/pause`)
				expect(paused.body.status).toBe("paused")

				for (const path of [`/v1/agents/${agent}`, `/v1/environments/${environment}`]) {
					const staleArchive = yield* call<ErrorBody>(apiFetch, "POST", `${path}/archive?version=2`)
					expect(staleArchive.status).toBe(409)
					expect(staleArchive.body.error).not.toHaveProperty("automation_id")
					const refused = yield* call<ErrorBody>(apiFetch, "POST", `${path}/archive?version=1`)
					expect(refused.status).toBe(409)
					expect(refused.body.error).toEqual({
						type: "conflict_error",
						message: `Automation ${id} still references this resource.`,
						code: "automation_dependency_in_use",
						automation_id: id,
					})
					const live = yield* call<{ archived_at: string | null }>(apiFetch, "GET", path)
					expect(live.body.archived_at).toBeNull()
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
						resources: [memory, repository],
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
						{ resources: [repository], vault_ids: [] },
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
				const opening = yield* OpenAutomationSessionDecision
				const sessionId = SessionId.make(`sess_${id}_1`)
				const duplicate = yield* Effect.result(
					opening.send(
						new OpenAutomationSession({
							session_id: sessionId,
							automation_id: AutomationId.make(id),
							agent_id: BoundedAgentId.make(agentId),
							agent_version: 1,
							environment_id: BoundedEnvironmentId.make(environmentId),
							title: "Morning report",
							text: "Write the morning report.",
						}),
						{ commandId: sessionId },
					),
				)
				expect(duplicate).toMatchObject({
					_tag: "Success",
					success: {
						events: [
							{ _tag: "session.created" },
							{ _tag: "user.message" },
							{ _tag: "session.status_running" },
						],
					},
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

	it("reuses the committed owner when hydrating active workflow runs", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Shared workflow owner",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Review the item."),
					start: "review",
					nodes: {
						review: {
							type: "approve",
							message: "Review",
							then: { approved: "done", declined: null, timed_out: null },
						},
						done: { type: "end" },
					},
				})
				expect(created.status).toBe(201)
				const owner = AutomationId.make(created.body.id)
				const automations = yield* Automation
				const start = () => call<RunBody>(apiFetch, "POST", `/v1/automations/${owner}/run`)
				const first = yield* start()
				const previous = yield* automations.get(owner)
				const second = yield* start()
				const path = `/v1/automation_runs?automation_id=${owner}&status=waiting`
				yield* call<{ data: ReadonlyArray<RunBody> }>(apiFetch, "GET", path).pipe(
					Effect.repeat({
						schedule: Schedule.spaced("5 millis"),
						times: 500,
						until: (page) => page.status === 200 && page.body.data.length === 2,
					}),
				)
				let reads = 0
				let lag = false
				const { fetch: observed } = yield* makeApiHandler.pipe(
					Effect.provideService(Automation, {
						...automations,
						get: (target) => {
							if ((typeof target === "string" ? target : target.id) !== owner) {
								return automations.get(target)
							}
							reads += 1
							if (lag) {
								lag = false
								return Effect.succeed(previous)
							}
							return automations.get(target)
						},
					}),
				)
				for (const stale of [false, true]) {
					lag = stale
					reads = 0
					const page = yield* call<{ data: ReadonlyArray<RunBody> }>(observed, "GET", path)
					expect(page.status).toBe(200)
					expect(page.body.data.map(({ id }) => id).toSorted()).toEqual(
						[first.body.id, second.body.id].toSorted(),
					)
					expect(reads).toBe(stale ? 2 : 1)
				}
			}),
		))

	it("shares an owner read within a global run page and keeps each run lookup bounded", () =>
		run(() =>
			Effect.gen(function* () {
				const automations = yield* Automation
				const runView = yield* AutomationRunView
				const ownerReads: Array<string> = []
				let waits = 0
				let runReads = 0
				const lag = { owner: undefined as string | undefined, run: undefined as number | undefined }
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(Automation, {
						...automations,
						get: (owner) => {
							const id = typeof owner === "string" ? owner : owner.id
							ownerReads.push(id)
							return automations.get(owner).pipe(
								Effect.map((state) => {
									if (lag.owner !== id) {
										return state
									}
									lag.owner = undefined
									return { ...state, runs: 0 }
								}),
							)
						},
					}),
					Effect.provideService(AutomationRunView, {
						...runView,
						waitFor: (...args) => {
							waits += 1
							return runView.waitFor(...args)
						},
						list: (ref, options) => {
							runReads += 1
							const result = runView.list(ref, options)
							return lag.run !== undefined && options?.where?.run === lag.run && options.take === 1
								? result.pipe(Effect.map((page) => ({ ...page, entries: [] })))
								: result
						},
					}),
				)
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
					ownerReads.length = 0
					waits = 0
					runReads = 0
					const page = yield* call<{
						readonly data: ReadonlyArray<RunBody>
						readonly next_page: string | null
					}>(apiFetch, "GET", path)
					expect(page.status).toBe(200)
					return { ...page.body, owners: [...ownerReads], waits, runReads }
				})
				const first = yield* read(`${oneOwner}&limit=1`)
				expect(first.data.map(({ run }) => run)).toEqual([4])
				expect(first.owners).toEqual([owner])
				expect([first.waits, first.runReads]).toEqual([1, 1])
				expect(first.next_page).not.toBeNull()
				const rest = yield* read(`${oneOwner}&limit=4&page=${encodeURIComponent(first.next_page!)}`)
				expect(rest.data.map(({ run }) => run)).toEqual([3, 2, 1])
				expect(rest.owners).toEqual([owner])
				expect([rest.waits, rest.runReads]).toEqual([3, 3])
				expect(rest.next_page).toBeNull()
				const four = yield* read(`${oneOwner}&limit=4`)
				expect(four.data.map(({ run }) => run)).toEqual([4, 3, 2, 1])
				expect(four.owners).toEqual([owner])
				expect([four.waits, four.runReads]).toEqual([4, 4])
				const mixed = yield* read(`${base}&limit=7`)
				expect([...new Set(mixed.data.map(({ automation_id }) => automation_id))].sort()).toEqual(
					[...ids].sort(),
				)
				expect(mixed.owners.sort()).toEqual([...ids].sort())
				expect([mixed.waits, mixed.runReads]).toEqual([7, 7])
				expect(mixed.next_page).toBeNull()

				lag.owner = owner
				const refreshed = yield* read(`${oneOwner}&limit=4`)
				expect(refreshed.data).toEqual(four.data)
				expect(refreshed.owners.length).toBeGreaterThan(1)

				lag.run = 4
				const sparse = yield* read(`${oneOwner}&limit=2`)
				expect(sparse.data.map(({ run }) => run)).toEqual([3])
				expect(sparse.owners).toEqual([owner])
				expect([sparse.waits, sparse.runReads]).toEqual([2, 2])
				expect(sparse.next_page).not.toBeNull()
				const suffix = yield* read(`${oneOwner}&page=${encodeURIComponent(sparse.next_page!)}`)
				expect(suffix.data.map(({ run }) => run)).toEqual([2, 1])
				expect(suffix.next_page).toBeNull()

				const empty = yield* read(
					`/v1/automation_runs?automation_id=${owner}&trigger_type=schedule`,
				)
				expect(empty).toEqual({ data: [], next_page: null, owners: [], waits: 0, runReads: 0 })
			}),
		))

	it(
		"waits for queued runs through either lookup and refuses unissued runs immediately",
		{ timeout: 20_000 },
		() => {
			const entered = Promise.withResolvers<void>()
			const release = Promise.withResolvers<void>()
			return run(
				() =>
					Effect.gen(function* () {
						const view = yield* AutomationRunView
						let lag = true
						let waits = 0
						let reads = 0
						const { fetch: apiFetch } = yield* makeApiHandler.pipe(
							Effect.provideService(AutomationReadWaitTimeout, "50 millis"),
							Effect.provideService(AutomationRunView, {
								...view,
								list: (ref, options) => {
									reads += 1
									return view
										.list(ref, options)
										.pipe(Effect.map((page) => (lag ? { ...page, entries: [] } : page)))
								},
								waitFor: (ref, where, options) => {
									waits += 1
									if (!lag) {
										return view.waitFor(ref, where, options)
									}
									expect(where).toEqual({ recorded: { gte: 1 } })
									expect(options?.timeout).toBe("50 millis")
									return Effect.sleep("50 millis").pipe(
										Effect.andThen(
											Effect.fail(
												new Domain.WaitTimeout({ view: "AutomationRunView", key: ref.id }),
											),
										),
									)
								},
							}),
						)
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
						expect(waits).toBe(0)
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
						for (const path of [numbered(id, queued.body.run), byId(queued.body.id)]) {
							const pending = yield* lookup<ErrorBody>(path)
							expect(pending.status, path).toBe(503)
							expect(pending.body.error.message).toContain("is still starting")
						}
						expect([waits, reads]).toEqual([2, 0])
						lag = false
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
						expect((yield* (yield* Automation).get(AutomationId.make(id))).runs).toBe(1)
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

	it("fences delivery replay that has read the input when deletion commits", () =>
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

				const submitting = yield* Deferred.make<void>()
				const release = yield* Deferred.make<void>()
				const automations = yield* Automation
				const { fetch: delayed } = yield* makeApiHandler.pipe(
					Effect.provideService(Automation, {
						...automations,
						send: (command, options) => {
							const submit = automations.send(command, options)
							return command._tag !== "ReplayAutomationRun"
								? submit
								: Deferred.succeed(submitting, undefined).pipe(
										Effect.andThen(Deferred.await(release)),
										Effect.andThen(submit),
									)
						},
					}),
				)
				const replay = yield* Effect.forkChild(
					call<ErrorBody>(delayed, "POST", `${firstRun}/rerun?start=done`),
				)
				yield* Deferred.await(submitting).pipe(Effect.timeout("5 seconds"), Effect.orDie)
				expect((yield* call(apiFetch, "DELETE", `${firstRun}/delivery`)).status).toBe(200)
				expect((yield* call(apiFetch, "GET", `${firstRun}/delivery`)).status).toBe(404)
				yield* Deferred.succeed(release, undefined)
				const rejected = yield* Fiber.join(replay)
				expect(rejected.status).toBe(409)
				expect((yield* automations.get(id)).runs).toBe(3)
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

	it("acknowledges a repeated delivery deletion through the current view", () =>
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
				const automations = yield* Automation
				const previousRewriteId = `automation-delivery/${accepted.body.run}`
				const previous = yield* automations
					.rewrite(id, new EraseAutomationDelivery({ run: accepted.body.run }), {
						rewriteId: previousRewriteId,
					})
					.pipe(Effect.orDie)
				yield* automations.rewritten(previous).pipe(Effect.orDie)
				const { fetch: rebuiltView } = yield* makeApiHandler.pipe(
					Effect.provideService(Automation, {
						...automations,
						rewritten: (receipt, options) =>
							receipt.rewriteId === previousRewriteId
								? Effect.fail(new Domain.WaitTimeout({ view: AutomationView.viewName, key: id }))
								: automations.rewritten(receipt, options),
					}),
				)
				const delivery = `${runPath}/delivery`
				expect((yield* call(rebuiltView, "GET", delivery)).status).toBe(404)
				expect(yield* call(rebuiltView, "DELETE", delivery)).toEqual({
					status: 200,
					body: { deleted: true },
				})
				expect(yield* call(rebuiltView, "GET", runPath)).toEqual(previousResult)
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

	it("lists while the listing is ahead of an automation's own view: waits for it, answers 503 with no page, or leaves out what the view no longer matches", () =>
		run(() =>
			Effect.gen(function* () {
				const views = yield* AutomationView
				let lag: "off" | "missing" | "timeout" | "archived" | "moved" = "off"
				let waits = 0
				const lagging = {
					...views,
					get: (ref: Parameters<typeof views.get>[0], options?: Parameters<typeof views.get>[1]) =>
						lag === "off"
							? views.get(ref, options)
							: lag === "archived"
								? Effect.map(
										views.get(ref, options),
										Option.map((state) =>
											state === null
												? state
												: { ...state, status: "archived" as const, archived_at: state.updated_at },
										),
									)
								: lag === "moved"
									? Effect.map(
											views.get(ref, options),
											Option.map((state) =>
												state === null ? state : { ...state, agent_id: "agent_elsewhere" },
											),
										)
									: Effect.succeedNone,
					waitFor: (
						ref: Parameters<typeof views.waitFor>[0],
						where: Parameters<typeof views.waitFor>[1],
						options: Parameters<typeof views.waitFor>[2],
					) => {
						waits += 1
						return lag === "timeout"
							? Effect.fail(new Domain.WaitTimeout({ view: "AutomationView", key: ref.id }))
							: views.waitFor(ref, where, options)
					},
				} as unknown as typeof views
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(AutomationView, lagging),
					Effect.provideService(AutomationReadWaitTimeout, "50 millis"),
				)
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "Lagging",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Report."),
					schedule: weekdayMornings,
				})
				yield* listed(apiFetch, "", 1)

				lag = "missing"
				const waited = yield* call<ListBody>(apiFetch, "GET", "/v1/automations?limit=1")
				expect([waited.status, waited.body.data.map((automation) => automation.id), waits]).toEqual(
					[200, [created.body.id], 1],
				)

				lag = "timeout"
				const unavailable = yield* call<ErrorBody & Partial<ListBody>>(
					apiFetch,
					"GET",
					"/v1/automations?limit=1",
				)
				expect([
					unavailable.status,
					unavailable.body.next_page,
					unavailable.body.data,
					waits,
				]).toEqual([503, undefined, undefined, 2])

				lag = "archived"
				const archived = yield* call<ListBody>(apiFetch, "GET", "/v1/automations?limit=1")
				expect([archived.status, archived.body.data, waits]).toEqual([200, [], 2])

				lag = "moved"
				const moved = yield* call<ListBody>(apiFetch, "GET", `/v1/automations?agent_id=${agentId}`)
				expect([moved.status, moved.body.data, waits]).toEqual([200, [], 2])
				const unfiltered = yield* call<ListBody>(apiFetch, "GET", "/v1/automations")
				expect(unfiltered.body.data.map((automation) => automation.agent.id)).toEqual([
					"agent_elsewhere",
				])
			}),
		))

	it("refuses list paging values it cannot use", () =>
		run((apiFetch) =>
			Effect.gen(function* () {
				for (const query of ["limit=0", "limit=101", "page=-1", "order=newest"]) {
					const refused = yield* call<ErrorBody>(apiFetch, "GET", `/v1/automations?${query}`)
					expect([query, refused.status]).toEqual([query, 400])
				}
			}),
		))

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
				const views = yield* AutomationView
				const viewed = views.get(Automation.ref(AutomationId.make(id))).pipe(
					Effect.map((found) => Option.getOrNull(found)),
					Effect.orDie,
				)
				const activationOf = Effect.map(viewed, (found) => found?.activation)
				const revisionOf = Effect.map(viewed, (found) => found?.revision)
				expect(yield* activationOf).toBe(0)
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
				expect(stale.body.error.message).toContain("automation changed")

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
				expect(yield* activationOf).toBe(1)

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

	it("arms only the edited active schedule and commits each guarded edit at most once", () => {
		let now = Date.parse(NOW)
		const platform = InMemory.make({ now: () => now })
		return run(
			(apiFetch) =>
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
					const automations = yield* Automation
					const commitCount = () =>
						platform.control.commits.filter(
							(commit) => commit.aggregate === Automation.aggregateName && commit.id === id,
						).length
					const cases = [
						{ label: "name", body: { name: "Renamed" }, revision: 2, activation: 0 },
						{ label: "description", body: { description: "Daily" }, revision: 3, activation: 0 },
						{
							label: "environment",
							body: { environment_id: second.environmentId },
							revision: 4,
							activation: 0,
						},
						{
							label: "agent",
							body: { agent: second.agentId },
							revision: 5,
							activation: 0,
						},
						{
							label: "agent version",
							body: { agent: { type: "agent", id: second.agentId, version: 2 } },
							revision: 6,
							activation: 0,
						},
						{
							label: "timezone",
							body: { schedule: { timezone: "Europe/Paris" } },
							revision: 7,
							activation: 1,
						},
						{
							label: "expression",
							body: { schedule: { expression: "0 14 * * *" } },
							revision: 8,
							activation: 2,
						},
						{
							label: "unchanged schedule",
							body: { schedule: { expression: "0 14 * * *", timezone: "Europe/Paris" } },
							revision: 8,
							activation: 2,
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
						const before = commitCount()
						const next = yield* call<AutomationBody>(apiFetch, "POST", path, {
							revision,
							...expected.body,
						})
						expect([next.status, next.body.revision], expected.label).toEqual([
							200,
							expected.revision,
						])
						expect(yield* automations.get(id), expected.label).toMatchObject({
							revision: expected.revision,
							activation: expected.activation,
						})
						expect(commitCount() - before, expected.label).toBe(expected.revision - revision)
						revision = expected.revision
					}
					const stale = yield* call(apiFetch, "POST", path, {
						revision: revision - 1,
						schedule: { expression: "0 16 * * *" },
					})
					expect(stale.status).toBe(409)
					expect(commitCount()).toBe(revision)
					yield* platform.control.drain
					now = Date.parse("2026-01-05T13:00:00.000Z")
					yield* platform.control.drain
					const runs = yield* settledRuns(apiFetch, id, 1)
					expect(runs.body.data).toMatchObject([
						{
							trigger: { type: "schedule", scheduled_at: "2026-01-05T13:00:00.000Z" },
							agent: { id: second.agentId, version: 2 },
						},
					])
					now = Date.parse("2026-01-05T15:00:00.000Z")
					yield* platform.control.drain
					expect((yield* automations.get(id)).runs).toBe(1)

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
					now = Date.parse("2026-01-06T13:30:00.000Z")
					yield* platform.control.drain
					expect(yield* automations.get(id)).toMatchObject({
						revision: revision + 1,
						activation: 2,
						runs: 1,
					})
				}),
			platform,
		)
	})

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

	it("applies guarded and unguarded edits through view lag and refuses stale edits", () =>
		run(() =>
			Effect.gen(function* () {
				const views = yield* AutomationView
				let stale: AutomationSnapshot | undefined
				let timedOut = false
				const lagging = {
					...views,
					waitFor: (...args: Parameters<typeof views.waitFor>) =>
						timedOut
							? Effect.fail(new Domain.WaitTimeout({ view: "AutomationView", key: args[0].id }))
							: views.waitFor(...args),
					get: (
						ref: Parameters<typeof views.get>[0],
						options?: Parameters<typeof views.get>[1],
					) => {
						const once = stale
						stale = undefined
						return once === undefined ? views.get(ref, options) : Effect.succeedSome(once)
					},
				} as unknown as typeof views
				const { fetch: apiFetch } = yield* makeApiHandler.pipe(
					Effect.provideService(AutomationView, lagging),
				)
				const { agentId, environmentId } = yield* prerequisites(apiFetch)
				const created = yield* call<AutomationBody>(apiFetch, "POST", "/v1/automations", {
					name: "A",
					agent: agentId,
					environment_id: environmentId,
					initial_events: message("Report."),
					schedule: weekdayMornings,
				})
				const id = created.body.id
				const ref = Automation.ref(AutomationId.make(id))
				const before = Option.getOrNull(yield* Effect.orDie(views.get(ref)))
				yield* call(apiFetch, "POST", `/v1/automations/${id}`, { name: "B" })

				const guarded = { revision: 2, description: "Changed at revision two" }
				stale = before ?? undefined
				timedOut = true
				expect((yield* call(apiFetch, "POST", `/v1/automations/${id}`, guarded)).status).toBe(503)
				timedOut = false
				stale = before ?? undefined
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
				stale = before ?? undefined
				expect(
					(yield* call(apiFetch, "POST", `/v1/automations/${id}`, { ...guarded, revision: 4 }))
						.status,
				).toBe(409)
				expect((yield* call(apiFetch, "POST", `/v1/automations/${id}`, guarded)).status).toBe(409)

				stale = before ?? undefined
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

	it("reports the committed revision for both no-op and advancing edits with delayed projections", () =>
		run(() =>
			Effect.gen(function* () {
				const views = yield* AutomationView
				let delayRead = false
				const lagging = {
					...views,
					get: (...args: Parameters<typeof views.get>) => {
						if (delayRead && args[1]?.atLeast !== undefined) {
							return Effect.succeedNone
						}
						return views.get(...args)
					},
				}
				const { fetch } = yield* makeApiHandler.pipe(Effect.provideService(AutomationView, lagging))
				const { agentId, environmentId } = yield* prerequisites(fetch)
				const graph = {
					start: "done",
					nodes: { done: { type: "end", result: "Review complete." } },
				} as const
				const schedule = { type: "once", at: "2026-01-06T09:00:00.000Z" } as const
				delayRead = true
				const { status: createdStatus, body: created } = yield* call<AutomationBody>(
					fetch,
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
				delayRead = false
				expect(createdStatus).toBe(201)
				expect(created).toMatchObject({ ...graph, schedule, revision: 1 })
				const path = "/v1/automations/" + created.id
				for (const [name, revision] of [
					["Morning report", 1],
					["Afternoon report", 2],
				] as const) {
					delayRead = true
					const result = yield* call(fetch, "POST", path, { name, revision: 1 })
					delayRead = false
					expect(result).toMatchObject({
						status: 200,
						body: { id: created.id, type: "automation", name, revision, ...graph, schedule },
					})
					expect((yield* call(fetch, "GET", path)).body).toMatchObject({ name, revision })
				}
				expect((yield* call(fetch, "POST", path, { revision: 1, name: "Stale edit" })).status).toBe(
					409,
				)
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
				yield* call(apiFetch, "POST", `/v1/agents/${agentId}/archive`)
				const queued = yield* call<RunBody>(apiFetch, "POST", `/v1/automations/${id}/run`)

				const runs = yield* settledRuns(apiFetch, id, 1)
				expect(runs.body.data[0]).toMatchObject({
					run: 1,
					status: "failed",
					agent: { id: agentId, version: 1 },
					session_id: null,
					error: { type: "agent_unavailable" },
				})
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
				yield* call(apiFetch, "POST", `/v1/agents/${agentId}/archive`)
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
				expect(unusableUnderTheSameKey.body.error).toEqual(unusable.body.error)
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
