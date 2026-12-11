import * as Domain from "@alchemy.run/domain"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import { Credential } from "../Vault/Credential.aggregate.ts"
import { CredentialId } from "../Vault/Credential.id.ts"
import { Vault } from "../Vault/Vault.aggregate.ts"
import { VaultId } from "../Vault/Vault.id.ts"
import {
	McpEventDeliveryAuthorized,
	McpEventSubscription,
} from "./McpEventSubscription.aggregate.ts"

export class AuthorizeMcpEventDelivery extends Domain.Command("AuthorizeMcpEventDelivery", {
	input: {
		subscription_id: Schema.String,
		vault_id: VaultId,
		credential_id: CredentialId,
		credential_revision: Schema.String,
		remote_id: Schema.String,
		event: Schema.String,
		event_id: Schema.String,
		delivery_digest: Schema.String,
	},
	events: [McpEventDeliveryAuthorized],
}) {}

export class AuthorizeMcpEventDeliveryDecision extends Domain.Decision(AuthorizeMcpEventDelivery, {
	reads: { subscription: McpEventSubscription, vault: Vault, credential: Credential },
	keyOf: (command) => ({
		subscription: command.subscription_id,
		vault: command.vault_id,
		credential: command.credential_id,
	}),
	decide: ({ subscription, vault, credential }, command, context) => {
		const { configuration, lease, status } = subscription.state
		if (
			configuration === null ||
			lease === null ||
			status === "revoked" ||
			status === "erased" ||
			lease.refresh_before <= DateTime.toEpochMillis(context.now) ||
			lease.remote_id !== command.remote_id ||
			configuration.event !== command.event ||
			configuration.vault_id !== command.vault_id ||
			configuration.credential_id !== command.credential_id ||
			configuration.credential_revision !== command.credential_revision ||
			vault.state.status !== "active" ||
			vault.state.workspace_id !== configuration.workspace_id ||
			credential.state.status !== "active" ||
			credential.state.custody !== "held" ||
			credential.state.workspace_id !== configuration.workspace_id ||
			credential.state.vault_id !== command.vault_id
		) {
			return []
		}
		return [
			subscription.record(
				new McpEventDeliveryAuthorized({
					event_id: command.event_id,
					delivery_digest: command.delivery_digest,
					workspace_id: configuration.workspace_id,
					automation_id: configuration.automation_id,
				}),
			),
		]
	},
	transitions: {
		OnlyAnUnrevokedSubscriptionWithABoundLeaseAuthorizesDelivery: ({ before, command, events }) =>
			events.length === 0 ||
			(before.subscription.status !== "revoked" &&
				before.subscription.status !== "erased" &&
				before.subscription.lease?.remote_id === command.remote_id &&
				before.subscription.configuration?.event === command.event),
		OnlyTheHeldCredentialOfTheConfiguredWorkspaceAuthorizesDelivery: ({
			before,
			command,
			events,
		}) =>
			events.length === 0 ||
			(before.credential.status === "active" &&
				before.credential.custody === "held" &&
				before.credential.vault_id === command.vault_id &&
				before.subscription.configuration?.vault_id === command.vault_id &&
				before.subscription.configuration?.credential_id === command.credential_id &&
				before.subscription.configuration?.credential_revision === command.credential_revision &&
				before.vault.status === "active" &&
				before.credential.workspace_id === before.subscription.configuration?.workspace_id &&
				before.vault.workspace_id === before.subscription.configuration?.workspace_id),
		TheReceiptKeepsTheVerifiedIdentityAndConfiguredDestination: ({ before, command, events }) =>
			events.every(
				(event) =>
					event.event_id === command.event_id &&
					event.delivery_digest === command.delivery_digest &&
					event.workspace_id === before.subscription.configuration?.workspace_id &&
					event.automation_id === before.subscription.configuration?.automation_id,
			),
	},
}) {}
