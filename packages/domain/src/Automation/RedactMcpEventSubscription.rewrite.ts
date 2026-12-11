import * as Domain from "@alchemy.run/domain"
import { CredentialId } from "../Vault/Credential.id.ts"
import { VaultId } from "../Vault/Vault.id.ts"
import { WorkspaceId } from "../Workspaces/Workspace.id.ts"
import { AutomationId } from "./Automation.id.ts"
import {
	McpEventCleanupClaimed,
	McpEventDeliveryAuthorized,
	McpEventLeaseConfirmed,
	McpEventSubscription,
	McpEventSubscriptionConfigured,
	RevokedMcpEventLeaseLocated,
} from "./McpEventSubscription.aggregate.ts"
import type { McpEventSubscriptionConfiguration } from "./McpEventSubscription.aggregate.ts"

const REDACTED_WORKSPACE_ID = WorkspaceId.make("ws_000000000000000000000000")
const REDACTED_AUTOMATION_ID = AutomationId.make("auto_000000000000000000000000")
const REDACTED_VAULT_ID = VaultId.make("vlt_000000000000000000000000")
const REDACTED_CREDENTIAL_ID = CredentialId.make("vcrd_000000000000000000000000")

const REDACTED_CONFIGURATION: typeof McpEventSubscriptionConfiguration.Type = {
	workspace_id: REDACTED_WORKSPACE_ID,
	automation_id: REDACTED_AUTOMATION_ID,
	vault_id: REDACTED_VAULT_ID,
	credential_id: REDACTED_CREDENTIAL_ID,
	credential_revision: "",
	address: "",
	callback_url: "",
	event: "",
	arguments_json: "{}",
	reconcile_by_subscribe: false,
}

export class RedactMcpEventSubscription extends Domain.Rewrite("RedactMcpEventSubscription", {
	of: McpEventSubscription,
	events: {
		"mcp_event_subscription.configured": () =>
			new McpEventSubscriptionConfigured({ configuration: REDACTED_CONFIGURATION }),
		"mcp_event_subscription.lease_confirmed": () =>
			new McpEventLeaseConfirmed({ lease: { remote_id: "", refresh_before: 0 } }),
		"mcp_event_subscription.revoked_lease_located": () =>
			new RevokedMcpEventLeaseLocated({ lease: { remote_id: "", refresh_before: 0 } }),
		"mcp_event_subscription.cleanup_claimed": () =>
			new McpEventCleanupClaimed({ remote_id: "", settle_by: 0 }),
		"mcp_event_subscription.delivery_authorized": () =>
			new McpEventDeliveryAuthorized({
				event_id: "",
				delivery_digest: "",
				workspace_id: REDACTED_WORKSPACE_ID,
				automation_id: REDACTED_AUTOMATION_ID,
			}),
	},
}) {}
