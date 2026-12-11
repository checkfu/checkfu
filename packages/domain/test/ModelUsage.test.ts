import * as Domain from "@alchemy.run/domain"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { Agent } from "../src/Agent/Agent.aggregate.ts"
import { AgentId } from "../src/Agent/Agent.id.ts"
import { AgentVersionId } from "../src/Agent/AgentVersion.id.ts"
import { CreateAgent } from "../src/Agent/CreateAgent.command.ts"
import { CreateAgentDecision } from "../src/Agent/CreateAgent.decision.ts"
import { BudgetId } from "../src/Budgets/Budget.id.ts"
import { Environment } from "../src/Environment/Environment.aggregate.ts"
import { EnvironmentId } from "../src/Environment/Environment.id.ts"
import { CreateEnvironment } from "../src/Environment/CreateEnvironment.command.ts"
import { NO_AGENT_TOOLS, NO_MCP_SERVERS, NO_MCP_SERVER_CREDENTIALS } from "../src/Mcp/McpServers.ts"
import {
	AdmitSession,
	BoundedAgentId,
	BoundedEnvironmentId,
} from "../src/Session/AdmitSession.command.ts"
import { AdmitSessionDecision } from "../src/Session/AdmitSession.decision.ts"
import { ArchiveSession } from "../src/Session/ArchiveSession.command.ts"
import { CommitModelReply } from "../src/Session/CommitModelReply.command.ts"
import { CreateSession } from "../src/Session/CreateSession.command.ts"
import { FailModelRequest } from "../src/Session/FailModelRequest.command.ts"
import { RecordModelRequestStart } from "../src/Session/RecordModelRequestStart.command.ts"
import { Session } from "../src/Session/Session.aggregate.ts"
import { SessionId } from "../src/Session/Session.id.ts"
import { messageContent, SendUserMessage } from "../src/Session/SendUserMessage.command.ts"
import { SendUserInterrupt } from "../src/Session/SendUserInterrupt.command.ts"
import { MarkSessionModelSpendBlocked } from "../src/Session/MarkSessionModelSpendBlocked.command.ts"
import { UpdateSession } from "../src/Session/UpdateSession.command.ts"
import {
	ModelRequest,
	ModelRequestSettled,
	ModelRequestState,
} from "../src/Usage/ModelRequest.aggregate.ts"
import { BeginModelUsage, SettleModelUsage } from "../src/Usage/RecordModelUsage.command.ts"
import {
	BeginModelUsageDecision,
	SettleModelUsageDecision,
} from "../src/Usage/RecordModelUsage.decision.ts"
import { SessionUsage } from "../src/Usage/SessionUsage.aggregate.ts"
import { emptyTokenCounts } from "../src/Usage/UsageTypes.ts"

it("leaves the budget protocol absent on retained v0.0.3 events and snapshots", () => {
	const usage = {
		usage_known: true,
		...emptyTokenCounts,
		cost_micro_usd: 42,
		cost_source: "provider_reported",
	}
	const event = Schema.decodeUnknownSync(ModelRequestSettled)({
		_tag: "model_request.settled",
		...usage,
	})
	expect(event.budget_targets).toBeUndefined()
	const snapshot = Schema.decodeUnknownSync(ModelRequestState)({
		...usage,
		status: "settled",
		session_id: "sess_usage_owner",
		sequence: 1,
		turn: 1,
		started_at: 1000,
		settled_at: 2000,
		provider: "test",
		model: "model",
		pricing_json: "{}",
	})
	expect(snapshot.budget_targets).toBeUndefined()
})

// Use the production admissions and accounting writers. The turn harness is
// outside this check, so its policies do not consume the running turn.
class AccountingModel extends Domain.Model("AccountingModel", {
	aggregates: [Agent, Environment, Session, ModelRequest, SessionUsage],
	decisions: [
		CreateAgentDecision,
		AdmitSessionDecision,
		BeginModelUsageDecision,
		SettleModelUsageDecision,
	],
}) {}

it.effect(
	"counts concurrent requests once, keeps their prices and refuses another session's receipts",
	() =>
		Effect.gen(function* () {
			const agents = yield* CreateAgentDecision
			const environments = yield* Environment
			const admissions = yield* AdmitSessionDecision
			const sessions = yield* Session
			const begin = yield* BeginModelUsageDecision
			const settle = yield* SettleModelUsageDecision
			const usage = yield* SessionUsage
			const requests = yield* ModelRequest
			const agentId = AgentId.make("agent_usage")
			const environmentId = EnvironmentId.make("env_usage")
			const owner = SessionId.make("sess_usage_owner")
			const foreign = SessionId.make("sess_usage_foreign")
			yield* agents.send(
				new CreateAgent({
					agent_id: agentId,
					version_id: AgentVersionId.make("aver_usage"),
					name: "Source reviewer",
					harness: "pi",
					model: { id: "test-model" },
					system: null,
					description: null,
					mcp_servers: NO_MCP_SERVERS,
					tools: NO_AGENT_TOOLS,
				}),
			)
			yield* environments.send(
				new CreateEnvironment({
					environment_id: environmentId,
					name: "Workspace",
					description: null,
					config: { type: "cloud", networking: { type: "unrestricted" } },
				}),
			)
			for (const session_id of [owner, foreign]) {
				yield* admissions.send(
					new AdmitSession({
						session_id,
						agent_id: BoundedAgentId.make(agentId),
						agent_version: null,
						environment_id: BoundedEnvironmentId.make(environmentId),
						title: null,
						mcp_server_credentials: NO_MCP_SERVER_CREDENTIALS,
						resources: [],
					}),
				)
				yield* sessions.send(
					new SendUserMessage({ session_id, content: messageContent("Review the source.") }),
				)
			}
			const initial = {
				session_id: owner,
				turn: 1,
				provider: "fixture",
				model: "test-model",
				pricing_json: '{"type":"unknown","reason":"unlisted_model"}',
			}
			const lostAdmission = {
				session_id: owner,
				request_id: "request_closed_before_admission",
				usage_known: true,
				close_unadmitted: true as const,
				cost: { type: "cancelled_before_dispatch", micro_usd: 0 } as const,
				...emptyTokenCounts,
			}
			yield* settle.send(new SettleModelUsage(lostAdmission))
			yield* settle.send(new SettleModelUsage(lostAdmission))
			expect(yield* requests.get(lostAdmission.request_id)).toMatchObject({
				status: "closed",
				session_id: owner,
				sequence: 0,
			})
			expect(
				yield* Effect.result(
					begin.send(new BeginModelUsage({ ...initial, request_id: lostAdmission.request_id })),
				),
			).toMatchObject({ _tag: "Failure", failure: { _tag: "ModelUsageConflict" } })
			expect(yield* usage.get(owner)).toMatchObject({ requests_started: 0, requests_settled: 0 })
			const firstInput = { ...initial, request_id: "request_first" }
			const first = new BeginModelUsage(firstInput)
			const second = new BeginModelUsage({ ...initial, request_id: "request_second" })
			yield* Effect.all([begin.send(first), begin.send(second)], { concurrency: "unbounded" })
			yield* begin.send(first)
			expect((yield* usage.get(owner)).requests_started).toBe(2)
			expect(
				[
					(yield* requests.get(first.request_id)).sequence,
					(yield* requests.get(second.request_id)).sequence,
				].toSorted((a, b) => a - b),
			).toEqual([1, 2])
			expect(
				yield* Effect.result(
					begin.send(new BeginModelUsage({ ...firstInput, session_id: foreign })),
				),
			).toMatchObject({
				_tag: "Failure",
				failure: { _tag: "ModelUsageConflict" },
			})
			expect(
				yield* Effect.result(
					begin.send(new BeginModelUsage({ ...firstInput, pricing_json: '{"changed":true}' })),
				),
			).toMatchObject({
				_tag: "Failure",
				failure: { _tag: "ModelUsageConflict" },
			})
			expect((yield* requests.get(first.request_id)).pricing_json).toBe(initial.pricing_json)
			expect((yield* usage.get(foreign)).requests_started).toBe(0)
			const recordedInput: ConstructorParameters<typeof SettleModelUsage>[0] = {
				session_id: owner,
				request_id: first.request_id,
				usage_known: true,
				budget_targets: [BudgetId.make("budget_at_settlement")],
				cost: { type: "provider_reported", micro_usd: 42 },
				...emptyTokenCounts,
				input_tokens: 100,
				output_tokens: 20,
				cache_read_input_tokens: 7,
				cache_creation_input_tokens: 11,
				cache_creation_5m_input_tokens: 6,
				cache_creation_1h_input_tokens: 5,
			}
			const recorded = new SettleModelUsage(recordedInput)
			expect(
				yield* Effect.result(
					settle.send(new SettleModelUsage({ ...recordedInput, session_id: foreign })),
				),
			).toMatchObject({
				_tag: "Failure",
				failure: { _tag: "ModelUsageConflict" },
			})
			yield* Effect.all([settle.send(recorded), settle.send(recorded)], {
				concurrency: "unbounded",
			})
			expect(yield* usage.get(owner)).toMatchObject({
				requests_settled: 1,
				known_cost_micro_usd: 42,
				input_tokens: 100,
				output_tokens: 20,
			})
			yield* settle.send(
				new SettleModelUsage({
					...recordedInput,
					budget_targets: [BudgetId.make("budget_created_later")],
					cost: { type: "provider_reported", micro_usd: 999 },
				}),
			)
			expect(yield* requests.get(first.request_id)).toMatchObject({
				cost_micro_usd: 42,
				budget_targets: ["budget_at_settlement"],
			})
			expect(yield* usage.get(owner)).toMatchObject({
				requests_started: 2,
				requests_settled: 1,
				known_cost_micro_usd: 42,
				input_tokens: 100,
				output_tokens: 20,
				unpriced_requests: 0,
			})
			for (const request_id of ["request_exact_first", "request_exact_second"]) {
				yield* begin.send(new BeginModelUsage({ ...initial, request_id }))
				const exact = new SettleModelUsage({
					session_id: owner,
					request_id,
					usage_known: true,
					...emptyTokenCounts,
					cost: { type: "provider_reported", micro_usd: 123 },
				})
				yield* settle.send(exact)
				yield* settle.send(exact)
				expect((yield* requests.get(request_id)).cost_micro_usd).toBe(123)
			}
			expect(yield* requests.get(first.request_id)).toMatchObject({
				cost_micro_usd: 42,
				budget_targets: ["budget_at_settlement"],
			})
			expect((yield* usage.get(owner)).known_cost_micro_usd).toBe(42 + 246)
			const unreported = new BeginModelUsage({ ...initial, request_id: "request_unreported" })
			yield* begin.send(unreported)
			const cancelled = new BeginModelUsage({ ...initial, request_id: "request_cancelled" })
			yield* begin.send(cancelled)
			yield* sessions.send(new SendUserInterrupt({ session_id: owner }))
			expect(
				yield* Effect.result(
					begin.send(new BeginModelUsage({ ...initial, request_id: "request_stopped" })),
				),
			).toMatchObject({
				_tag: "Failure",
				failure: { _tag: "ModelUsageStopped" },
			})
			yield* sessions.send(new ArchiveSession({ session_id: owner }))
			expect(
				yield* Effect.result(
					begin.send(new BeginModelUsage({ ...initial, request_id: "request_archived" })),
				),
			).toMatchObject({
				_tag: "Failure",
				failure: { _tag: "SessionNotRunning" },
			})
			yield* settle.send(
				new SettleModelUsage({
					...recordedInput,
					request_id: second.request_id,
					cost: { type: "unknown", micro_usd: null },
				}),
			)
			yield* settle.send(
				new SettleModelUsage({
					session_id: owner,
					request_id: unreported.request_id,
					usage_known: false,
					cost: { type: "unknown", micro_usd: null },
					...emptyTokenCounts,
				}),
			)
			expect(yield* requests.get(unreported.request_id)).toMatchObject({
				status: "settled",
				usage_known: false,
				cost_micro_usd: null,
			})
			expect(yield* requests.get(second.request_id)).toMatchObject({
				status: "settled",
				cost_source: "unknown",
				cost_micro_usd: null,
			})
			const cancellation = {
				session_id: owner,
				request_id: cancelled.request_id,
				usage_known: true,
				close_unadmitted: true as const,
				...emptyTokenCounts,
				cost: { type: "cancelled_before_dispatch", micro_usd: 0 } as const,
			}
			expect(
				yield* Effect.result(
					settle.send(new SettleModelUsage({ ...cancellation, input_tokens: 1 })),
				),
			).toMatchObject({
				_tag: "Failure",
				failure: { _tag: "ModelUsageConflict" },
			})
			yield* settle.send(new SettleModelUsage(cancellation))
			expect(yield* requests.get(cancelled.request_id)).toMatchObject({
				status: "settled",
				usage_known: true,
				cost_source: "cancelled_before_dispatch",
				cost_micro_usd: 0,
			})
			expect(yield* usage.get(owner)).toMatchObject({
				requests_started: 6,
				requests_settled: 6,
				known_cost_micro_usd: 288,
				input_tokens: 200,
				output_tokens: 40,
				cache_read_input_tokens: 14,
				cache_creation_input_tokens: 22,
				cache_creation_5m_input_tokens: 12,
				cache_creation_1h_input_tokens: 10,
				unpriced_requests: 2,
				unreported_usage_requests: 1,
			})
			expect(yield* usage.get(foreign)).toMatchObject({
				requests_started: 0,
				requests_settled: 0,
				known_cost_micro_usd: 0,
			})
		}).pipe(
			Effect.provide(AccountingModel.layer(Layer.empty).pipe(Layer.provide(Domain.InMemory))),
			Effect.scoped,
		),
)

it.effect.each(["failure", "late reply"] as const)(
	"refuses new model requests and honors the session spend stop after a %s",
	(terminal) =>
		Effect.gen(function* () {
			const sessions = yield* Session
			const begin = yield* BeginModelUsageDecision
			const settle = yield* SettleModelUsageDecision
			const usage = yield* SessionUsage
			const requests = yield* ModelRequest
			const session_id = SessionId.make("sess_spending")
			yield* sessions.send(
				new CreateSession({
					session_id,
					agent_id: "agent_spending",
					agent_version: 1,
					environment_id: "env_spending",
					title: null,
					model_spend_limit_micro_usd: 42,
				}),
			)
			yield* sessions.send(
				new SendUserMessage({
					session_id,
					content: messageContent("Review the reading list."),
				}),
			)
			const modelRequest = {
				session_id,
				turn: 1,
				request_seq: 1,
				model_request_start_id: "reading-list-first-span",
			}
			yield* sessions.send(new RecordModelRequestStart(modelRequest))
			const request = (request_id: string, turn = 1) =>
				new BeginModelUsage({
					session_id,
					request_id,
					turn,
					provider: "fixture",
					model: "test-model",
					pricing_json: '{"type":"unknown","reason":"unlisted_model"}',
				})
			const first = request("limited_first")
			const parallel = request("limited_parallel")
			const blocked = request("limited_blocked")
			const second = request("limited_second", 2)
			const third = request("limited_third", 2)
			const clearOrChangeLimit = (limit_micro_usd: number | null) =>
				sessions.send(
					new UpdateSession({
						session_id,
						changes: { model_spend_limit_micro_usd: limit_micro_usd },
					}),
				)
			yield* begin.send(first)
			yield* begin.send(first)
			// Parallel calls start while earlier calls are unsettled and settled spend < limit.
			yield* begin.send(parallel)
			expect(yield* requests.get(parallel.request_id)).toMatchObject({
				status: "pending",
				sequence: 2,
			})
			expect(yield* usage.get(session_id)).toMatchObject({
				requests_started: 2,
				requests_settled: 0,
			})

			yield* settle.send(
				new SettleModelUsage({
					session_id,
					request_id: first.request_id,
					usage_known: true,
					cost: { type: "provider_reported", micro_usd: 42 },
					...emptyTokenCounts,
				}),
			)
			expect(yield* Effect.result(begin.send(blocked))).toMatchObject({
				_tag: "Failure",
				failure: { _tag: "ModelSpendLimitReached" },
			})
			expect(yield* requests.get(blocked.request_id)).toMatchObject({ status: "", sequence: 0 })
			expect(yield* usage.get(session_id)).toMatchObject({
				requests_started: 2,
				requests_settled: 1,
				known_cost_micro_usd: 42,
			})

			yield* sessions.send(
				new MarkSessionModelSpendBlocked({
					session_id,
					turn: 1,
					reason: "budget_reached",
				}),
			)
			yield* clearOrChangeLimit(43)
			expect(yield* Effect.result(begin.send(blocked))).toMatchObject({
				_tag: "Failure",
				failure: { _tag: "ModelSpendLimitReached" },
			})
			const closing = { ...modelRequest, model_usage: { input_tokens: 4, output_tokens: 2 } }
			const stopped = yield* sessions.send(
				terminal === "failure"
					? new FailModelRequest({
							...closing,
							error_type: "fixture_model_refused",
							message: "The model request was refused.",
							disposition: "terminal",
						})
					: new CommitModelReply({
							...closing,
							thinking: "A draft from the late reply.",
							content: [{ type: "text", text: "I finished the report." }],
							truncated: true,
							stop_reason: { type: "end_turn" },
						}),
			)
			expect(stopped.events).toEqual([
				expect.objectContaining({
					_tag: "span.model_request_end",
					is_error: true,
					model_usage: closing.model_usage,
				}),
				expect.objectContaining({
					_tag: "session.status_idle",
					stop_reason: { type: "budget_reached" },
				}),
			])
			expect(yield* sessions.get(session_id)).toMatchObject({
				_tag: "Idle",
				turn: 1,
				model_spend_limit_micro_usd: 43,
			})
			yield* sessions.send(
				new SendUserMessage({ session_id, content: messageContent("Continue the review.") }),
			)
			yield* sessions.send(
				new MarkSessionModelSpendBlocked({
					session_id,
					turn: 1,
					reason: "budget_unavailable",
				}),
			)
			yield* begin.send(second)
			yield* settle.send(
				new SettleModelUsage({
					session_id,
					request_id: second.request_id,
					usage_known: false,
					cost: { type: "unknown", micro_usd: null },
					...emptyTokenCounts,
				}),
			)
			expect(yield* Effect.result(begin.send(third))).toMatchObject({
				_tag: "Failure",
				failure: { _tag: "ModelSpendUnconfirmed", reason: "unknown" },
			})
			expect(yield* requests.get(third.request_id)).toMatchObject({ status: "", sequence: 0 })
			expect(yield* usage.get(session_id)).toMatchObject({
				requests_started: 3,
				requests_settled: 2,
				known_cost_micro_usd: 42,
				unpriced_requests: 1,
			})

			yield* clearOrChangeLimit(null)
			yield* begin.send(third)
			expect(yield* requests.get(third.request_id)).toMatchObject({
				status: "pending",
				sequence: 4,
			})
		}).pipe(
			Effect.provide(AccountingModel.layer(Layer.empty).pipe(Layer.provide(Domain.InMemory))),
			Effect.scoped,
		),
)
