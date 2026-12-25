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
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder"
import * as Option from "effect/Option"
import { budgetRefusalStatus, makeBudgetedJudgment } from "../Judgment/BudgetedJudgment.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import { CheckfuApi } from "./Api.ts"
import { requireDecisionModels } from "./AutomationGraphValidation.ts"
import { handled, reject, rejectWorkspacePaused } from "./HttpHelpers.ts"
import { CurrentWorkspace } from "./WorkspaceContext.ts"

const DECISION_NODE = AutomationNodeId.make("decision")
const utf8 = new TextEncoder()

const refusal = (index: number, refused: JudgmentRefused) =>
	Effect.gen(function* () {
		const budgetStatus = budgetRefusalStatus(refused)
		if (budgetStatus !== undefined) {
			return yield* reject(budgetStatus, refused.message)
		}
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
		const budgeted = makeBudgetedJudgment({
			tenants,
			random: yield* SecureRandom.SecureRandom,
			webhookEvents: Option.getOrUndefined(yield* Effect.serviceOption(WebhookEvents)),
		})

		return handlers.handle("create", ({ payload }) =>
			Effect.gen(function* () {
				const workspaceId = yield* CurrentWorkspace
				if (yield* tenants.workspacePaused(workspaceId)) {
					return yield* rejectWorkspacePaused(workspaceId)
				}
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
							const asked = yield* budgeted(judgment, workspaceId)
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
