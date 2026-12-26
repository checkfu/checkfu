import { WebhookEvents } from "@checkfu/domain/Webhook"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import type { WebhookId } from "@checkfu/sdk/Schemas"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import type * as Digest from "effect/crypto/Digest"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import type { AuditStore } from "../Audit/AuditStore.ts"
import { TenantClient } from "../Tenant/TenantClient.ts"
import type { TenantWebhookEndpointRecord } from "../Tenant/TenantStore.ts"
import type { RecordWebhookHealthOutcomeInput } from "./WebhookDeliveryEngine.ts"
import { WebhookDeliveryStore } from "./WebhookDeliveryStore.ts"
import type { WebhookDeliveryStoreService } from "./WebhookDeliveryStore.ts"
import { InlineWebhookFanoutContinuationLive, WebhookEventsLive } from "./WebhookEventsLive.ts"

const ANNOUNCE_MS = 24 * 60 * 60 * 1000

const EventsLive = WebhookEventsLive.pipe(Layer.provide(InlineWebhookFanoutContinuationLive))

const disabledReason = ({ status }: TenantWebhookEndpointRecord) =>
	status === "disabled_redirect"
		? "redirect"
		: status === "disabled_sustained_failure"
			? "sustained_failure"
			: undefined

/** Both writes are named by the failure that turned the webhook off, so a repeat adds nothing. */
const announceDisabled = Effect.fnUntraced(function* (
	webhook: TenantWebhookEndpointRecord,
	reason: string,
	deliveries: WebhookDeliveryStoreService,
) {
	const workspace_id = WorkspaceId.make(webhook.workspace_id)
	yield* appendWorkspaceAudit({
		workspace_id,
		action: "webhook.disabled",
		resource_id: webhook.id,
		change: String(webhook.last_failure_at),
		detail: { reason },
	})
	yield* Effect.flatMap(WebhookEvents, (events) =>
		events.publish({
			event_id: `evt_webhook_disabled_${webhook.id}_${webhook.last_failure_at}`,
			event_type: "webhook.disabled",
			resource_type: "webhook",
			resource_id: webhook.id,
			workspace_id,
			occurred_at: webhook.last_failure_at,
			data: { reason },
		}),
	).pipe(Effect.provide(EventsLive), Effect.provideService(WebhookDeliveryStore, deliveries))
})

/**
 * Records what a delivery says about its webhook. When that turns the webhook off, the audit log and the
 * workspace's other webhooks hear of it. The caller keeps the outcome until this succeeds, so a failure is
 * repeated; after a day it is given up.
 */
export const makeWebhookOutcomes = Effect.gen(function* () {
	const context = yield* Effect.context<
		TenantClient | AuditStore | Digest.Digest | SecureRandom.SecureRandom
	>()
	const tenants = yield* TenantClient
	return Effect.fnUntraced(function* (
		id: WebhookId,
		input: RecordWebhookHealthOutcomeInput,
		deliveries: WebhookDeliveryStoreService,
	) {
		const webhook = yield* tenants.recordWebhookOutcomeById({ id, ...input })
		const reason = webhook === null ? undefined : disabledReason(webhook)
		if (webhook !== null && reason !== undefined) {
			const late = (yield* Clock.currentTimeMillis) - webhook.last_failure_at >= ANNOUNCE_MS
			yield* announceDisabled(webhook, reason, deliveries).pipe(
				Effect.catchCauseIf(
					(cause) => late && !Cause.hasInterrupts(cause),
					(cause) => Effect.logWarning("Webhook turned off without notice", id, cause),
				),
			)
		}
		return webhook
	}, Effect.provideContext(context))
})
