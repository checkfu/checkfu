import type { WebhookEvents, WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import { appendWorkspaceAudit } from "../Audit/AuditStore.ts"
import { announceSaved } from "../ResourceEvents.ts"

interface VaultEventServices {
	readonly webhookEvents: WebhookEvents["Service"] | undefined
	readonly random: SecureRandom.SecureRandom["Service"]
}

export const publishVaultEvent = (
	{ webhookEvents, random }: VaultEventServices,
	input: {
		readonly event_type: WebhookPublicationEventType
		readonly resource_type: "vault" | "vault_credential"
		readonly resource_id: string
		readonly workspace_id: WorkspaceId
		readonly vault_id?: string
	},
) =>
	Effect.gen(function* () {
		yield* appendWorkspaceAudit({
			workspace_id: input.workspace_id,
			action: input.event_type,
			resource_id: input.resource_id,
			...(input.vault_id === undefined ? {} : { detail: { vault_id: input.vault_id } }),
		})
		if (webhookEvents === undefined) {
			return
		}
		const now = yield* Clock.currentTimeMillis
		const suffix = yield* random.uuidV4()
		yield* announceSaved(webhookEvents.publish)({
			event_id: `evt_${input.resource_type}_${input.resource_id}_${suffix.slice(0, 8)}`,
			event_type: input.event_type,
			resource_type: input.resource_type,
			resource_id: input.resource_id,
			workspace_id: input.workspace_id,
			occurred_at: now,
			...(input.vault_id === undefined ? {} : { vault_id: input.vault_id }),
		})
	})
