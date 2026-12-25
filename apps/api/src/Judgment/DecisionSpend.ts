import type { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import { randomId } from "../ResourceIds.ts"
import type { TenantClientService } from "../Tenant/TenantClient.ts"
import { publishBudgetAlerts } from "../Webhooks/BudgetAlerts.ts"

/**
 * Holds a question asked outside a workflow run to the workspace's budgets, and records it as a model
 * request by the tokens the decision model read, as a decide node's call is.
 */
export const makeDecisionSpend =
	(services: {
		readonly tenants: TenantClientService
		readonly random: SecureRandom.SecureRandom["Service"]
		readonly webhookEvents: WebhookEvents["Service"] | undefined
	}) =>
	(workspaceId: WorkspaceId) => {
		const tenant = services.tenants.forTenant(workspaceId)
		return {
			admission: Effect.gen(function* () {
				return yield* tenant.workspaceBudgetAdmission({
					workspace_id: workspaceId,
					agent_id: "",
					session_id: "",
					now_ms: yield* Clock.currentTimeMillis,
				})
			}).pipe(Effect.catchDefect(() => Effect.succeed("unavailable" as const))),
			record: (model: string, inputTokens: number) =>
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
					yield* publishBudgetAlerts(services.webhookEvents, workspaceId, alerts)
				}),
		}
	}

export type DecisionSpend = ReturnType<ReturnType<typeof makeDecisionSpend>>
