import type { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import type { TenantBudgetAlert } from "../Tenant/TenantControlPlaneStore.ts"

// The event ID names the window and limit, so an alert published again is delivered once. A failed
// publication fails the caller, so an outbox that delivers the settlement publishes it again.
export const publishBudgetAlerts = (
	webhookEvents: WebhookEvents["Service"] | undefined,
	workspaceId: WorkspaceId,
	alerts: ReadonlyArray<TenantBudgetAlert>,
): Effect.Effect<void> =>
	webhookEvents === undefined || alerts.length === 0
		? Effect.void
		: Effect.forEach(
				alerts,
				(alert) =>
					webhookEvents.publish({
						event_id: `evt_${alert.budget_id}_${alert.event_type === "budget.exceeded" ? "exceeded" : "threshold_reached"}_${alert.period_key}_${alert.limit_units}`,
						event_type: alert.event_type,
						resource_type: "budget",
						resource_id: alert.budget_id,
						workspace_id: workspaceId,
						occurred_at: alert.occurred_at,
					}),
				{ discard: true },
			)
