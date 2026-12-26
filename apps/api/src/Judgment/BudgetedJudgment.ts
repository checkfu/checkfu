import { JudgmentRefused } from "@checkfu/domain/Automation"
import type { Judgment } from "@checkfu/domain/Automation"
import type { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import { randomId } from "../ResourceIds.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import { publishBudgetAlerts } from "../Webhooks/BudgetAlerts.ts"

type AskJudgment = Pick<Judgment["Service"], "ask">

const BUDGET_REACHED = "budget_reached"
const BUDGET_UNAVAILABLE = "budget_unavailable"

const refuse = (error_type: string, message: string) =>
	Effect.fail(JudgmentRefused.make({ error_type, message, unrecoverable: false }))

/** The HTTP status of a question a budget refused, or undefined when no budget refused it. */
export const budgetRefusalStatus = (refused: JudgmentRefused): 429 | 503 | undefined =>
	refused.error_type === BUDGET_REACHED
		? 429
		: refused.error_type === BUDGET_UNAVAILABLE
			? 503
			: undefined

/**
 * The decision model for a question asked outside a workflow run. Each question is held to the
 * workspace's budgets and recorded as one model request by the tokens it read, as a decide node's is.
 */
export const makeBudgetedJudgment =
	(services: {
		readonly tenants: TenantClientService
		readonly random: SecureRandom.SecureRandom["Service"]
		readonly webhookEvents: WebhookEvents["Service"] | undefined
	}) =>
	(judgment: AskJudgment, workspaceId: WorkspaceId): AskJudgment => {
		const tenant = services.tenants.forTenant(workspaceId)
		const admit = Effect.gen(function* () {
			const admission = yield* tenant
				.workspaceBudgetAdmission({
					workspace_id: workspaceId,
					agent_id: "",
					session_id: "",
					now_ms: yield* Clock.currentTimeMillis,
				})
				.pipe(Effect.catchDefect(() => Effect.succeed("unavailable" as const)))
			switch (admission) {
				case "blocked":
					return yield* refuse(
						BUDGET_REACHED,
						"A budget that applies to the workspace is spent, so the decision model was not asked.",
					)
				case "unavailable":
					return yield* refuse(
						BUDGET_UNAVAILABLE,
						"The workspace's budgets could not be read, so the decision model was not asked.",
					)
				case "unpriced":
					return yield* refuse(
						BUDGET_UNAVAILABLE,
						"A model request of unknown price is held against a budget this period, so the decision model was not asked.",
					)
				case "open":
				case "guarded":
					return
			}
		})
		const record = (model: string, inputTokens: number) =>
			Effect.gen(function* () {
				const alerts = yield* tenant.recordUsageSettlement({
					id: yield* randomId(services.random, "dec"),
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
				// The question is paid and counted. Failing here would have it asked and counted again.
				yield* publishBudgetAlerts(services.webhookEvents, workspaceId, alerts).pipe(
					Effect.catchDefect((defect) => Effect.logWarning("Budget alert not published", defect)),
				)
			})
		return {
			ask: (args) =>
				Effect.gen(function* () {
					yield* admit
					const answer = yield* judgment
						.ask(args)
						.pipe(
							Effect.tapError(({ usage }) =>
								usage === undefined ? Effect.void : record(args.model, usage.input_tokens ?? 0),
							),
						)
					yield* record(args.model, answer.input_tokens ?? 0)
					return answer
				}),
		}
	}

export type BudgetedJudgment = ReturnType<typeof makeBudgetedJudgment>
