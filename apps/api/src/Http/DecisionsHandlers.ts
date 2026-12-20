import {
	answerCount,
	answerDecision,
	DEFAULT_DECIDE_MODEL,
	Judgment,
	JudgmentUnresolved,
} from "@checkfu/domain/Automation"
import type { JudgmentRefused } from "@checkfu/domain/Automation"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import { ERROR_CODES } from "@checkfu/sdk/ErrorCodes"
import {
	AutomationNodeId,
	cloudflareDecisionModel,
	MAX_AUTOMATION_DECISION_INPUT_BYTES,
} from "@checkfu/sdk/Schemas"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { publishBudgetAlerts } from "../Webhooks/BudgetAlerts.ts"
import { CheckfuApi } from "./Api.ts"
import { requireDecisionModels } from "./AutomationGraphValidation.ts"
import { handled, randomId, reject } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const DECISION_NODE = AutomationNodeId.make("decision")
const utf8 = new TextEncoder()

const refusal = (index: number, refused: JudgmentRefused) =>
	Effect.gen(function* () {
		if (refused.unrecoverable) {
			return yield* reject(400, `decisions[${index}]: ${refused.message}`, {
				code: ERROR_CODES.decisionModelUnavailable,
			})
		}
		return yield* reject(503, `decisions[${index}]: ${refused.message} Try again.`)
	})

export const DecisionsLive = HttpApiBuilder.group(CheckfuApi, "decisions", (handlers) =>
	Effect.gen(function* () {
		const judgment = Option.getOrElse(
			yield* Effect.serviceOption(Judgment),
			() => JudgmentUnresolved,
		)
		const tenants = yield* TenantClient
		const random = yield* SecureRandom.SecureRandom
		const webhookEvents = Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents))

		// Each question is admitted against the workspace's budgets and recorded as a model request
		// with the tokens the decision model read, as a decide node's call is.
		const admitted = (workspaceId: WorkspaceId) =>
			Effect.gen(function* () {
				const admission = yield* tenants
					.forTenant(workspaceId)
					.workspaceBudgetAdmission({
						workspace_id: workspaceId,
						agent_id: "",
						session_id: "",
						now_ms: yield* Clock.currentTimeMillis,
					})
					.pipe(Effect.catchDefect(() => Effect.succeed("unavailable" as const)))
				switch (admission) {
					case "blocked":
						return yield* reject(
							429,
							"A budget that applies to the workspace is spent, so the decision model was not asked.",
						)
					case "unavailable":
						return yield* reject(
							503,
							"The workspace's budgets could not be read, so the decision model was not asked.",
						)
					case "unpriced":
						return yield* reject(
							503,
							"A model request of unknown price is held against a budget this period, so the decision model was not asked.",
						)
					case "open":
					case "guarded":
						return admission
				}
			})

		return handlers.handle("create", ({ payload }) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				const model = payload.model ?? DEFAULT_DECIDE_MODEL
				for (const [index, { input }] of payload.decisions.entries()) {
					if (utf8.encode(input).byteLength > MAX_AUTOMATION_DECISION_INPUT_BYTES) {
						return yield* reject(
							400,
							`decisions[${index}].input is over ${MAX_AUTOMATION_DECISION_INPUT_BYTES} bytes.`,
						)
					}
				}
				yield* requireDecisionModels(
					[
						{
							id: "decisions",
							credential: payload.provider_credential_id,
							gatewayModel: cloudflareDecisionModel(model),
						},
					],
					workspaceId,
				)
				const decisions = yield* Effect.forEach(
					payload.decisions,
					({ input, question }, index) =>
						Effect.gen(function* () {
							yield* admitted(workspaceId)
							const asked = yield* judgment
								.ask({
									node: DECISION_NODE,
									model,
									state: input,
									question,
									...(payload.provider_credential_id === undefined
										? {}
										: { provider_credential_id: payload.provider_credential_id }),
								})
								.pipe(Effect.catch((error) => refusal(index, error)))
							const inputTokens = asked.input_tokens ?? 0
							const alerts = yield* tenants.forTenant(workspaceId).recordUsageSettlement({
								id: yield* randomId(random, "dec"),
								workspace_id: workspaceId,
								session_id: "",
								agent_id: "",
								model,
								input_tokens: inputTokens,
								output_tokens: 0,
								total_tokens: inputTokens,
								cost_micro_usd: 0,
								occurred_at_ms: yield* Clock.currentTimeMillis,
							})
							yield* publishBudgetAlerts(webhookEvents, workspaceId, alerts)
							if (asked.probabilities.length !== answerCount(question)) {
								return yield* reject(
									503,
									`decisions[${index}]: the decision model returned an answer that does not fit the question. Try again.`,
								)
							}
							return {
								...answerDecision(question, asked.probabilities),
								input_tokens: asked.input_tokens ?? null,
							}
						}),
					{ concurrency: 4 },
				)
				return { type: "decision_list" as const, model, decisions }
			}).pipe(handled),
		)
	}),
)
