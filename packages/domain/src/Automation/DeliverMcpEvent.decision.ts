import * as Domain from "@alchemy.run/domain"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import { Credential } from "../Vault/Credential.aggregate.ts"
import { CredentialId } from "../Vault/Credential.id.ts"
import { Vault } from "../Vault/Vault.aggregate.ts"
import { VaultId } from "../Vault/Vault.id.ts"
import { WorkspaceId } from "../Workspaces/Workspace.id.ts"
import { Automation, firingLimitReached, manualAutomationFired } from "./Automation.aggregate.ts"
import { AutomationId } from "./Automation.id.ts"
import { automationFiringLimit } from "./AutomationFiringLimits.ts"
import { AutomationDelivery } from "./Graph.ts"
import { McpEventSubscription } from "./McpEventSubscription.aggregate.ts"
import { AutomationFired, AutomationFiringLimitReached } from "./RunAutomation.command.ts"

export class DeliverMcpEvent extends Domain.Command("DeliverMcpEvent", {
	input: {
		subscription_id: Schema.String,
		remote_id: Schema.String,
		workspace_id: WorkspaceId,
		automation_id: AutomationId,
		vault_id: VaultId,
		credential_id: CredentialId,
		credential_revision: Schema.String,
		delivery: AutomationDelivery,
	},
	events: [AutomationFired],
	rejects: [AutomationFiringLimitReached],
}) {}

export class DeliverMcpEventDecision extends Domain.Decision(DeliverMcpEvent, {
	reads: {
		subscription: McpEventSubscription,
		automation: Automation,
		vault: Vault,
		credential: Credential,
	},
	keyOf: (command) => ({
		subscription: command.subscription_id,
		automation: command.automation_id,
		vault: command.vault_id,
		credential: command.credential_id,
	}),
	decide: ({ subscription, automation, vault, credential }, command, context) => {
		const now = DateTime.toEpochMillis(context.now)
		const { configuration, lease, status } = subscription.state
		if (configuration === null || lease === null) {
			return []
		}
		if (
			status === "revoked" ||
			lease.refresh_before <= now ||
			lease.remote_id !== command.remote_id ||
			command.delivery.source !== "mcp" ||
			command.delivery.event !== configuration.event ||
			command.workspace_id !== configuration.workspace_id ||
			command.automation_id !== configuration.automation_id ||
			command.credential_id !== configuration.credential_id ||
			command.vault_id !== configuration.vault_id ||
			command.credential_revision !== configuration.credential_revision ||
			automation.state.workspace_id !== configuration.workspace_id ||
			automation.state.status === "" ||
			automation.state.status === "archived" ||
			automation.state.awaiting_session_receipt === true ||
			vault.state.workspace_id !== configuration.workspace_id ||
			vault.state.status !== "active" ||
			credential.state.vault_id !== configuration.vault_id ||
			credential.state.workspace_id !== configuration.workspace_id ||
			credential.state.status !== "active" ||
			credential.state.custody !== "held"
		) {
			return []
		}
		const limit = automationFiringLimit(automation.state, now)
		return limit === null
			? [
					automation.record(
						manualAutomationFired(automation.state, command.automation_id, {
							delivery: command.delivery,
						}),
					),
				]
			: firingLimitReached(automation.state, command.automation_id, limit)
	},
	transitions: {
		ARevokedSubscriptionCannotFireAnAutomation: ({ before, events }) =>
			events.length === 0 || before.subscription.status !== "revoked",
		ADeliveryFiresOnlyItsConfiguredAutomationAndWorkspace: ({ before, command, events }) =>
			events.length === 0 ||
			(before.subscription.configuration?.automation_id === command.automation_id &&
				before.subscription.configuration?.workspace_id === before.automation.workspace_id),
		ADeliveryFiresOnlyItsConfirmedRemoteSubscription: ({ before, command, events }) =>
			events.length === 0 ||
			(before.subscription.lease?.remote_id === command.remote_id &&
				before.subscription.configuration?.event === command.delivery.event),
		ADeliveryRequiresAnActiveCredentialInItsVault: ({ before, events }) =>
			events.length === 0 ||
			(before.credential.status === "active" &&
				before.credential.custody === "held" &&
				before.vault.status === "active" &&
				before.credential.vault_id === before.subscription.configuration?.vault_id),
	},
}) {}
