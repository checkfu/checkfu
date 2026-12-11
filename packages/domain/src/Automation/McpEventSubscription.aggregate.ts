import * as Domain from "@alchemy.run/domain"
import { versionedSnapshot } from "@checkfu/snapshots/VersionedSnapshot"
import * as DateTime from "effect/DateTime"
import * as Schema from "effect/Schema"
import { CredentialId } from "../Vault/Credential.id.ts"
import { VaultId } from "../Vault/Vault.id.ts"
import { WorkspaceId } from "../Workspaces/Workspace.id.ts"
import { AutomationId } from "./Automation.id.ts"
import { NonNegativeInt } from "./AutomationTypes.ts"

const SubscriptionKey = { subscription_id: Schema.String }
export const McpEventSubscriptionConfiguration = Schema.Struct({
	workspace_id: WorkspaceId,
	automation_id: AutomationId,
	vault_id: VaultId,
	credential_id: CredentialId,
	credential_revision: Schema.String,
	address: Schema.String,
	callback_url: Schema.String,
	event: Schema.String,
	arguments_json: Schema.String,
	reconcile_by_subscribe: Schema.Boolean,
})
const Lease = Schema.Struct({ remote_id: Schema.String, refresh_before: NonNegativeInt })
const LeaseAttempt = { attempt: NonNegativeInt }
const RECEIPT_TIMEOUT_MS = 30_000
export const MAX_MCP_EVENT_RECONCILIATIONS = 3

export class McpEventSubscriptionConfigured extends Domain.Event(
	"mcp_event_subscription.configured",
	{
		configuration: McpEventSubscriptionConfiguration,
	},
) {}
export class ConfigureMcpEventSubscription extends Domain.Command("ConfigureMcpEventSubscription", {
	input: { ...SubscriptionKey, configuration: McpEventSubscriptionConfiguration },
	events: [McpEventSubscriptionConfigured],
}) {}

export class McpEventLeaseRequested extends Domain.Event(
	"mcp_event_subscription.lease_requested",
	LeaseAttempt,
) {}
export class RequestMcpEventLease extends Domain.Command("RequestMcpEventLease", {
	input: { ...SubscriptionKey, ...LeaseAttempt },
	events: [McpEventLeaseRequested],
}) {}

export class McpEventLeaseClaimed extends Domain.Event("mcp_event_subscription.lease_claimed", {
	...LeaseAttempt,
	settle_by: NonNegativeInt,
}) {}
export class ClaimMcpEventLease extends Domain.Command("ClaimMcpEventLease", {
	input: { ...SubscriptionKey, expected_attempt: NonNegativeInt },
	events: [McpEventLeaseClaimed],
}) {}

export class McpEventLeaseConfirmed extends Domain.Event("mcp_event_subscription.lease_confirmed", {
	lease: Lease,
}) {}
export class McpEventLeaseUncertain extends Domain.Event(
	"mcp_event_subscription.lease_uncertain",
	LeaseAttempt,
) {}
export class RevokedMcpEventLeaseLocated extends Domain.Event(
	"mcp_event_subscription.revoked_lease_located",
	{ lease: Lease },
) {}
export class RevokedMcpEventLeaseElapsed extends Domain.Event(
	"mcp_event_subscription.revoked_lease_elapsed",
	{},
) {}

export class ExpireMcpEventLease extends Domain.Command("ExpireMcpEventLease", {
	input: { ...SubscriptionKey, ...LeaseAttempt },
	events: [McpEventLeaseUncertain, RevokedMcpEventLeaseElapsed],
}) {}

export class SettleMcpEventLease extends Domain.Command("SettleMcpEventLease", {
	input: { ...SubscriptionKey, ...LeaseAttempt, lease: Schema.NullOr(Lease) },
	events: [McpEventLeaseConfirmed, McpEventLeaseUncertain, RevokedMcpEventLeaseLocated],
}) {}

export class McpEventSubscriptionRevoked extends Domain.Event(
	"mcp_event_subscription.revoked",
	{},
) {}
export class McpEventSubscriptionErased extends Domain.Event("mcp_event_subscription.erased", {}) {}
export class McpEventDeliveryAuthorized extends Domain.Event(
	"mcp_event_subscription.delivery_authorized",
	{
		event_id: Schema.String,
		delivery_digest: Schema.String,
		workspace_id: WorkspaceId,
		automation_id: AutomationId,
	},
) {}

export class RevokeMcpEventSubscription extends Domain.Command("RevokeMcpEventSubscription", {
	input: SubscriptionKey,
	events: [McpEventSubscriptionRevoked],
}) {}

export class EraseMcpEventSubscription extends Domain.Command("EraseMcpEventSubscription", {
	input: SubscriptionKey,
	events: [McpEventSubscriptionErased],
}) {}

export class McpEventCleanupClaimed extends Domain.Event("mcp_event_subscription.cleanup_claimed", {
	remote_id: Schema.String,
	settle_by: NonNegativeInt,
}) {}
export class ClaimMcpEventCleanup extends Domain.Command("ClaimMcpEventCleanup", {
	input: { ...SubscriptionKey, remote_id: Schema.String },
	events: [McpEventCleanupClaimed],
}) {}

export class McpEventCleanupSettled extends Domain.Event("mcp_event_subscription.cleanup_settled", {
	removed: Schema.Boolean,
}) {}
export class ExpireMcpEventCleanup extends Domain.Command("ExpireMcpEventCleanup", {
	input: { ...SubscriptionKey, remote_id: Schema.String },
	events: [McpEventCleanupSettled],
}) {}
export class SettleMcpEventCleanup extends Domain.Command("SettleMcpEventCleanup", {
	input: { ...SubscriptionKey, remote_id: Schema.String, removed: Schema.Boolean },
	events: [McpEventCleanupSettled],
}) {}

const State = Schema.Struct({
	status: Schema.Literals([
		"unconfigured",
		"ready",
		"requesting",
		"active",
		"uncertain",
		"revoked",
		"erased",
	]),
	configuration: Schema.NullOr(McpEventSubscriptionConfiguration),
	attempt: NonNegativeInt,
	settle_by: NonNegativeInt,
	reconciliations: NonNegativeInt,
	cleanup_settle_by: NonNegativeInt,
	lease: Schema.NullOr(Lease),
	cleanup: Schema.Literals(["unclaimed", "claimed", "removed", "uncertain"]),
})
export type McpEventSubscriptionState = typeof State.Type

const mayRequestLease = (state: McpEventSubscriptionState): boolean =>
	state.status === "ready" ||
	state.status === "active" ||
	(state.status === "uncertain" &&
		state.configuration?.reconcile_by_subscribe === true &&
		state.reconciliations < MAX_MCP_EVENT_RECONCILIATIONS)

export class McpEventSubscription extends Domain.Aggregate("McpEventSubscription", {
	id: Schema.String,
	state: versionedSnapshot({ current: 1, schema: State }),
	initial: {
		status: "unconfigured",
		configuration: null,
		attempt: 0,
		settle_by: 0,
		reconciliations: 0,
		cleanup_settle_by: 0,
		lease: null,
		cleanup: "unclaimed",
	},
	commands: [
		ConfigureMcpEventSubscription,
		RequestMcpEventLease,
		ClaimMcpEventLease,
		SettleMcpEventLease,
		ExpireMcpEventLease,
		RevokeMcpEventSubscription,
		EraseMcpEventSubscription,
		ClaimMcpEventCleanup,
		SettleMcpEventCleanup,
		ExpireMcpEventCleanup,
	],
	events: [McpEventDeliveryAuthorized],
	keyOf: (command) => command.subscription_id,
	invariants: {
		AnActiveSubscriptionHasAConfirmedLease: ({ status, lease }) =>
			status !== "active" || lease !== null,
		OnlyARevokedSubscriptionCanHaveCleanup: ({ status, cleanup }) =>
			cleanup === "unclaimed" || status === "revoked",
		AnErasedSubscriptionHoldsNoLease: ({ status, lease }) => status !== "erased" || lease === null,
	},
	transitions: {
		ARevokedSubscriptionStaysRevoked: ({ before, after }) =>
			before.status !== "revoked" || after.status === "revoked" || after.status === "erased",
		AnErasedSubscriptionStaysErased: ({ before, after }) =>
			before.status !== "erased" || after.status === "erased",
		AClaimMatchesTheCurrentUnclaimedAttempt: ({ before, command, events }) =>
			command._tag !== "ClaimMcpEventLease" ||
			events.length === 0 ||
			(command.expected_attempt === before.attempt &&
				(before.status === "ready" ||
					before.status === "active" ||
					(before.status === "uncertain" &&
						before.configuration?.reconcile_by_subscribe === true &&
						before.reconciliations < MAX_MCP_EVENT_RECONCILIATIONS))),
		ClaimedLeaseAttemptsAdvanceOnce: ({ before, after, events }) =>
			events.some((event) => event._tag === "mcp_event_subscription.lease_claimed")
				? after.attempt === before.attempt + 1
				: after.attempt === before.attempt,
		ACleanupClaimRequiresTheRevokedLease: ({ before, command, events }) =>
			command._tag !== "ClaimMcpEventCleanup" ||
			events.length === 0 ||
			(before.status === "revoked" &&
				before.cleanup === "unclaimed" &&
				before.settle_by === 0 &&
				before.lease?.remote_id === command.remote_id),
		ARenewalKeepsItsRemoteIdentity: ({ before, after }) =>
			after.status === "erased" ||
			before.lease === null ||
			after.lease?.remote_id === before.lease.remote_id,
	},
	decide: {
		ConfigureMcpEventSubscription: (state, command) =>
			state.status !== "unconfigured"
				? []
				: [new McpEventSubscriptionConfigured({ configuration: command.configuration })],
		RequestMcpEventLease: (state, command) =>
			state.attempt !== command.attempt || !mayRequestLease(state)
				? []
				: [new McpEventLeaseRequested({ attempt: command.attempt })],
		ClaimMcpEventLease: (state, command, context) =>
			command.expected_attempt !== state.attempt || !mayRequestLease(state)
				? []
				: [
						new McpEventLeaseClaimed({
							attempt: state.attempt + 1,
							settle_by: DateTime.toEpochMillis(context.now) + RECEIPT_TIMEOUT_MS,
						}),
					],
		SettleMcpEventLease: (state, command, context) => {
			if (command.attempt !== state.attempt || state.attempt === 0) {
				return []
			}
			const { lease } = command
			if (state.status === "revoked") {
				return state.cleanup === "unclaimed" &&
					lease !== null &&
					(state.lease === null ||
						(state.settle_by !== 0 && state.lease.remote_id === lease.remote_id))
					? [new RevokedMcpEventLeaseLocated({ lease })]
					: []
			}
			if (state.status !== "requesting" && state.status !== "uncertain") {
				return []
			}
			if (
				lease === null ||
				lease.refresh_before <= DateTime.toEpochMillis(context.now) ||
				(state.lease !== null &&
					(lease.remote_id !== state.lease.remote_id ||
						lease.refresh_before <= state.lease.refresh_before))
			) {
				return [new McpEventLeaseUncertain({ attempt: command.attempt })]
			}
			return [new McpEventLeaseConfirmed({ lease })]
		},
		ExpireMcpEventLease: (state, command, context) => {
			if (
				state.attempt !== command.attempt ||
				state.settle_by === 0 ||
				state.settle_by > DateTime.toEpochMillis(context.now)
			) {
				return []
			}
			if (state.status === "revoked") {
				return [new RevokedMcpEventLeaseElapsed({})]
			}
			return state.status === "requesting"
				? [new McpEventLeaseUncertain({ attempt: command.attempt })]
				: []
		},
		RevokeMcpEventSubscription: (state) =>
			state.status === "revoked" || state.status === "erased"
				? []
				: [new McpEventSubscriptionRevoked({})],
		EraseMcpEventSubscription: (state) =>
			state.status === "erased" ? [] : [new McpEventSubscriptionErased({})],
		ClaimMcpEventCleanup: (state, command, context) =>
			state.status !== "revoked" ||
			state.cleanup !== "unclaimed" ||
			state.settle_by !== 0 ||
			state.lease?.remote_id !== command.remote_id
				? []
				: [
						new McpEventCleanupClaimed({
							remote_id: command.remote_id,
							settle_by: DateTime.toEpochMillis(context.now) + RECEIPT_TIMEOUT_MS,
						}),
					],
		SettleMcpEventCleanup: (state, command) =>
			state.status === "erased" ||
			(state.cleanup !== "claimed" && !(state.cleanup === "uncertain" && command.removed)) ||
			state.lease?.remote_id !== command.remote_id
				? []
				: [new McpEventCleanupSettled({ removed: command.removed })],
		ExpireMcpEventCleanup: (state, command, context) =>
			state.status === "erased" ||
			state.cleanup !== "claimed" ||
			state.lease?.remote_id !== command.remote_id ||
			state.cleanup_settle_by > DateTime.toEpochMillis(context.now)
				? []
				: [new McpEventCleanupSettled({ removed: false })],
	},
	evolve: {
		"mcp_event_subscription.configured": (state, { configuration }) => ({
			...state,
			configuration,
			status: "ready" as const,
		}),
		"mcp_event_subscription.lease_requested": (state) => state,
		"mcp_event_subscription.lease_claimed": (state, { attempt, settle_by }) => ({
			...state,
			attempt,
			settle_by,
			reconciliations: state.reconciliations + (state.status === "uncertain" ? 1 : 0),
			status: "requesting" as const,
		}),
		"mcp_event_subscription.lease_confirmed": (state, { lease }) => ({
			...state,
			lease,
			settle_by: 0,
			status: "active" as const,
			reconciliations: 0,
		}),
		"mcp_event_subscription.lease_uncertain": (state) => ({
			...state,
			settle_by: 0,
			status: "uncertain" as const,
		}),
		"mcp_event_subscription.revoked_lease_located": (state, { lease }) => ({
			...state,
			lease,
			settle_by: 0,
		}),
		"mcp_event_subscription.revoked_lease_elapsed": (state) => ({ ...state, settle_by: 0 }),
		"mcp_event_subscription.delivery_authorized": (state) => state,
		"mcp_event_subscription.revoked": (state) => ({ ...state, status: "revoked" as const }),
		"mcp_event_subscription.erased": (state) => ({
			status: "erased" as const,
			configuration: null,
			attempt: state.attempt,
			settle_by: 0,
			reconciliations: 0,
			cleanup_settle_by: 0,
			lease: null,
			cleanup: "unclaimed" as const,
		}),
		"mcp_event_subscription.cleanup_claimed": (state, { settle_by }) => ({
			...state,
			cleanup: "claimed" as const,
			cleanup_settle_by: settle_by,
		}),
		"mcp_event_subscription.cleanup_settled": (state, { removed }) => ({
			...state,
			cleanup_settle_by: 0,
			cleanup: removed ? ("removed" as const) : ("uncertain" as const),
		}),
	},
}) {}
