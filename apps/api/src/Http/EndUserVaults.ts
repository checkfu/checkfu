import { EMPTY_RESOURCE_METADATA } from "@checkfu/domain/ResourceMetadata"
import { VaultId } from "@checkfu/domain/Vault"
import type { WebhookEvents, WebhookPublicationEventType } from "@checkfu/domain/Webhook"
import type { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Clock from "effect/Clock"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import type { TenantClient } from "../Tenant/TenantClient.ts"
import { randomCreationId } from "./ResourceCreation.ts"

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
		if (webhookEvents === undefined) {
			return
		}
		const now = yield* Clock.currentTimeMillis
		const suffix = yield* random.uuidV4()
		yield* webhookEvents
			.publish({
				event_id: `evt_${input.resource_type}_${input.resource_id}_${suffix.slice(0, 8)}`,
				event_type: input.event_type,
				resource_type: input.resource_type,
				resource_id: input.resource_id,
				workspace_id: input.workspace_id,
				occurred_at: now,
				...(input.vault_id === undefined ? {} : { vault_id: input.vault_id }),
			})
			.pipe(Effect.ignore)
	})

export const upsertEndUserVault = (
	services: VaultEventServices & { readonly tenants: TenantClient["Service"] },
	input: {
		readonly workspace_id: WorkspaceId
		readonly end_user: string
		readonly display_name?: string
		readonly metadata_json?: string
	},
) =>
	Effect.gen(function* () {
		const id = VaultId.make(yield* randomCreationId(services.random, "vault"))
		const result = yield* services.tenants.forTenant(input.workspace_id).upsertVaultByEndUser({
			id,
			workspace_id: input.workspace_id,
			end_user: input.end_user,
			display_name: input.display_name ?? input.end_user,
			metadata_json: input.metadata_json ?? EMPTY_RESOURCE_METADATA,
		})
		if (result.created) {
			yield* services.tenants.directory.registerVaultDirectory(result.vault.id, input.workspace_id)
			yield* publishVaultEvent(services, {
				event_type: "vault.created",
				resource_type: "vault",
				resource_id: result.vault.id,
				workspace_id: input.workspace_id,
			})
		}
		return result
	})
