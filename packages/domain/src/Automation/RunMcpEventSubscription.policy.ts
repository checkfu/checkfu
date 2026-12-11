import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { McpEventRegistration } from "./McpEventRegistration.external.ts"
import {
	ClaimMcpEventCleanup,
	ClaimMcpEventLease,
	McpEventLeaseRequested,
	McpEventSubscription,
	McpEventSubscriptionConfigured,
	McpEventSubscriptionRevoked,
	RevokedMcpEventLeaseElapsed,
	RevokedMcpEventLeaseLocated,
	SettleMcpEventCleanup,
	SettleMcpEventLease,
} from "./McpEventSubscription.aggregate.ts"

export class RunMcpEventSubscription extends Domain.Policy("RunMcpEventSubscription", {
	from: McpEventSubscription,
	on: [
		McpEventSubscriptionConfigured,
		McpEventLeaseRequested,
		McpEventSubscriptionRevoked,
		RevokedMcpEventLeaseElapsed,
		RevokedMcpEventLeaseLocated,
	],
}) {}

export const RunMcpEventSubscriptionLive = RunMcpEventSubscription.toLayer(
	Effect.gen(function* () {
		const subscriptions = yield* McpEventSubscription
		const remote = yield* Effect.serviceOption(McpEventRegistration)
		return Effect.fn(function* ({ source, event }) {
			const subscription_id = source.id
			const binding = yield* subscriptions.get(subscription_id)
			const { configuration } = binding
			if (configuration === null) {
				return
			}
			if (
				event._tag === "mcp_event_subscription.configured" ||
				event._tag === "mcp_event_subscription.lease_requested"
			) {
				const expected_attempt =
					event._tag === "mcp_event_subscription.configured" ? 0 : event.attempt
				// A fresh command ID makes a redelivered policy contend on the durable claim.
				const receipt = yield* subscriptions.send(
					new ClaimMcpEventLease({ subscription_id, expected_attempt }),
				)
				const claimed = receipt.events.find(
					(item) => item._tag === "mcp_event_subscription.lease_claimed",
				)
				if (claimed === undefined) {
					return
				}
				const current = yield* subscriptions.get(subscription_id)
				if (current.status !== "requesting" || current.attempt !== claimed.attempt) {
					return
				}
				const { lease } = yield* Option.match(remote, {
					onNone: () => Effect.succeed({ lease: null }),
					onSome: (registration) =>
						registration.lease({
							subscription_id,
							configuration,
							attempt: claimed.attempt,
							expected_remote_id: current.lease?.remote_id ?? null,
						}),
				})
				yield* subscriptions.send(
					new SettleMcpEventLease({
						subscription_id,
						attempt: claimed.attempt,
						lease,
					}),
				)
				return
			}

			const remote_id = binding.lease?.remote_id
			if (remote_id === undefined) {
				return
			}
			const receipt = yield* subscriptions.send(
				new ClaimMcpEventCleanup({ subscription_id, remote_id }),
			)
			if (receipt.events.length === 0) {
				return
			}
			const { removed } = yield* Option.match(remote, {
				onNone: () => Effect.succeed({ removed: false }),
				onSome: (registration) =>
					registration.remove({ subscription_id, configuration, remote_id }),
			})
			yield* subscriptions.send(new SettleMcpEventCleanup({ subscription_id, remote_id, removed }))
		})
	}),
)
