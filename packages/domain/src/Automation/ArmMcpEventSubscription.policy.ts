import * as Domain from "@alchemy.run/domain"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import {
	ExpireMcpEventCleanup,
	ExpireMcpEventLease,
	MAX_MCP_EVENT_RECONCILIATIONS,
	McpEventCleanupClaimed,
	McpEventLeaseClaimed,
	McpEventLeaseConfirmed,
	McpEventLeaseUncertain,
	McpEventSubscription,
	RequestMcpEventLease,
} from "./McpEventSubscription.aggregate.ts"

const RECONCILIATION_DELAY_MS = 30_000
const MAX_RENEWAL_LEAD_MS = 60 * 60 * 1000

export class ArmMcpEventSubscription extends Domain.Policy("ArmMcpEventSubscription", {
	from: McpEventSubscription,
	on: [
		McpEventLeaseClaimed,
		McpEventLeaseConfirmed,
		McpEventLeaseUncertain,
		McpEventCleanupClaimed,
	],
}) {}

export const ArmMcpEventSubscriptionLive = ArmMcpEventSubscription.toLayer(
	Effect.gen(function* () {
		const subscriptions = yield* McpEventSubscription
		return Effect.fn(function* ({ source, event, envelope }) {
			const subscription_id = source.id
			if (event._tag === "mcp_event_subscription.lease_claimed") {
				yield* subscriptions.schedule(
					new ExpireMcpEventLease({
						subscription_id,
						attempt: event.attempt,
					}),
					{
						at: DateTime.makeUnsafe(event.settle_by),
						commandId: `mcp-lease-expiry:${event.attempt}`,
					},
				)
				return
			}
			if (event._tag === "mcp_event_subscription.cleanup_claimed") {
				yield* subscriptions.schedule(
					new ExpireMcpEventCleanup({
						subscription_id,
						remote_id: event.remote_id,
					}),
					{
						at: DateTime.makeUnsafe(event.settle_by),
						commandId: "mcp-cleanup-expiry",
					},
				)
				return
			}

			const binding = yield* subscriptions.get(subscription_id)
			const recordedAt = DateTime.toEpochMillis(envelope.at)
			let due: number
			if (event._tag === "mcp_event_subscription.lease_confirmed") {
				const expires = event.lease.refresh_before
				if (binding.status !== "active" || binding.lease?.refresh_before !== expires) {
					return
				}
				const lead = Math.max(
					1,
					Math.min(MAX_RENEWAL_LEAD_MS, Math.floor((expires - recordedAt) / 4)),
				)
				due = Math.max(recordedAt, expires - lead)
			} else {
				if (
					binding.status !== "uncertain" ||
					binding.attempt !== event.attempt ||
					binding.configuration?.reconcile_by_subscribe !== true ||
					binding.reconciliations >= MAX_MCP_EVENT_RECONCILIATIONS
				) {
					return
				}
				due = recordedAt + RECONCILIATION_DELAY_MS
			}
			yield* subscriptions.schedule(
				new RequestMcpEventLease({
					subscription_id,
					attempt: binding.attempt,
				}),
				{
					at: DateTime.makeUnsafe(due),
					commandId: `mcp-lease-request:${binding.attempt}`,
				},
			)
		})
	}),
)
