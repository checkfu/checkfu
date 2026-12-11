import * as Domain from "@alchemy.run/domain"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { expect, it } from "@effect/vitest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { Automation } from "../src/Automation/Automation.aggregate.ts"
import { AutomationId } from "../src/Automation/Automation.id.ts"
import {
	AuthorizeMcpEventDelivery,
	AuthorizeMcpEventDeliveryDecision,
} from "../src/Automation/AuthorizeMcpEventDelivery.decision.ts"
import { CreateAutomation } from "../src/Automation/CreateAutomation.command.ts"
import {
	DeliverMcpEvent,
	DeliverMcpEventDecision,
} from "../src/Automation/DeliverMcpEvent.decision.ts"
import {
	ClaimMcpEventCleanup,
	ClaimMcpEventLease,
	ExpireMcpEventLease,
	ConfigureMcpEventSubscription,
	McpEventSubscription,
	RevokeMcpEventSubscription,
	SettleMcpEventCleanup,
	SettleMcpEventLease,
} from "../src/Automation/McpEventSubscription.aggregate.ts"
import { ArchiveCredential } from "../src/Vault/ArchiveCredential.command.ts"
import { ArchiveCredentialDecision } from "../src/Vault/ArchiveCredential.decision.ts"
import { ConfirmCredentialStored } from "../src/Vault/ConfirmCredentialStored.command.ts"
import { ConfirmCredentialStoredDecision } from "../src/Vault/ConfirmCredentialStored.decision.ts"
import { CreateCredential } from "../src/Vault/CreateCredential.command.ts"
import { CreateCredentialDecision } from "../src/Vault/CreateCredential.decision.ts"
import { CreateVault } from "../src/Vault/CreateVault.command.ts"
import { Credential } from "../src/Vault/Credential.aggregate.ts"
import { CredentialId } from "../src/Vault/Credential.id.ts"
import { CredentialUrlClaim } from "../src/Vault/CredentialUrlClaim.aggregate.ts"
import { Vault } from "../src/Vault/Vault.aggregate.ts"
import { VaultId } from "../src/Vault/Vault.id.ts"
import { encodeCredentialAuth } from "../src/Vault/VaultTypes.ts"
import { WorkspaceId } from "../src/Workspaces/Workspace.id.ts"
import { urlClaimOf } from "./UrlClaim.ts"

class McpEventSubscriptions extends Domain.Model("McpEventSubscriptions", {
	aggregates: [Automation, McpEventSubscription, Vault, Credential, CredentialUrlClaim],
	decisions: [DeliverMcpEventDecision, CreateCredentialDecision, ConfirmCredentialStoredDecision],
}) {}

class McpEventVaultAuthority extends Domain.Model("McpEventVaultAuthority", {
	aggregates: [McpEventSubscription, Vault, Credential, CredentialUrlClaim],
	decisions: [
		AuthorizeMcpEventDeliveryDecision,
		CreateCredentialDecision,
		ConfirmCredentialStoredDecision,
		ArchiveCredentialDecision,
	],
}) {}

const storage = InMemory.make({ manual: true, now: () => 1 })
const layer = McpEventSubscriptions.layer(Layer.empty).pipe(Layer.provide(storage.layer))

const workspace_id = WorkspaceId.make("workspace_mcp_events")
const automation_id = AutomationId.make("auto_mcp_callback")
const vault_id = VaultId.make("vlt_mcp_events")
const credential_id = CredentialId.make("vcrd_mcp_events")
const subscription_id = "inb_mcp_events"
const address = "https://mcp.example.com/events"
const event = "record.changed"
const configuration = {
	workspace_id,
	automation_id,
	vault_id,
	credential_id,
	credential_revision: "original-authorization",
	address,
	callback_url: "https://hooks.example.com/mcp",
	event,
	arguments_json: "{}",
	reconcile_by_subscribe: true,
}
const lease = { remote_id: "sub_example", refresh_before: 1000 }

it.effect(
	"seals the callback identity and destination while its Vault credential remains held",
	() => {
		const authority = McpEventVaultAuthority.layer(Layer.empty).pipe(
			Layer.provide(InMemory.make({ manual: true, now: () => 1 }).layer),
		)
		return Effect.gen(function* () {
			const subscriptions = yield* McpEventSubscription
			const vaults = yield* Vault
			const create = yield* CreateCredentialDecision
			const stored = yield* ConfirmCredentialStoredDecision
			const archive = yield* ArchiveCredentialDecision
			const authorize = yield* AuthorizeMcpEventDeliveryDecision
			const url_claim = urlClaimOf(vault_id, address)
			yield* vaults.send(new CreateVault({ vault_id, workspace_id, display_name: "MCP account" }))
			yield* create.send(
				new CreateCredential({
					vault_id,
					credential_id,
					display_name: null,
					url_claim,
					auth: encodeCredentialAuth({
						type: "static_secret",
						scope: { match: "exact", targets: [address] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					}),
				}),
			)
			yield* subscriptions.send(
				new ConfigureMcpEventSubscription({ subscription_id, configuration }),
			)
			yield* subscriptions.send(new ClaimMcpEventLease({ subscription_id, expected_attempt: 0 }))
			yield* subscriptions.send(new SettleMcpEventLease({ subscription_id, attempt: 1, lease }))
			const input = {
				subscription_id,
				vault_id,
				credential_id,
				credential_revision: configuration.credential_revision,
				event,
				remote_id: lease.remote_id,
				event_id: "event-1",
				delivery_digest: "verified-delivery-digest",
			}
			const callback = new AuthorizeMcpEventDelivery(input)
			expect((yield* authorize.send(callback, { commandId: "secret-storing" })).events).toEqual([])
			yield* stored.send(new ConfirmCredentialStored({ vault_id, credential_id }))
			for (const mismatch of [
				{ credential_revision: "different-revision" },
				{ remote_id: "different-lease" },
				{ event: "different.event" },
				{ vault_id: VaultId.make("vlt_foreign") },
			]) {
				expect(
					(yield* authorize.send(new AuthorizeMcpEventDelivery({ ...input, ...mismatch }))).events,
				).toEqual([])
			}
			const commandId = "bound-subscription:event-1"
			const receipt = yield* authorize.send(callback, { commandId })
			expect(receipt.events).toMatchObject([
				{
					_tag: "mcp_event_subscription.delivery_authorized",
					event_id: input.event_id,
					delivery_digest: input.delivery_digest,
					workspace_id,
					automation_id,
				},
			])
			expect((yield* authorize.send(callback, { commandId })).events).toEqual(receipt.events)
			yield* archive.send(new ArchiveCredential({ vault_id, credential_id, url_claim }))
			expect(
				(yield* authorize.send(new AuthorizeMcpEventDelivery({ ...input, event_id: "event-2" })))
					.events,
			).toEqual([])
		}).pipe(Effect.provide(authority))
	},
)

it.effect("fires once for a replayed verified MCP event and closes delivery before cleanup", () =>
	Effect.gen(function* () {
		const automations = yield* Automation
		const subscriptions = yield* McpEventSubscription
		const vaults = yield* Vault
		const credentials = yield* CreateCredentialDecision
		const stored = yield* ConfirmCredentialStoredDecision
		const deliver = yield* DeliverMcpEventDecision

		yield* automations.send(
			new CreateAutomation({
				automation_id,
				workspace_id,
				name: "Observe record changes",
				description: null,
				agent_id: "agent_example",
				agent_version: 1,
				environment_id: "env_example",
				text: "Record the change.",
				schedule: null,
				graph: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
			}),
		)
		yield* vaults.send(new CreateVault({ vault_id, workspace_id, display_name: "MCP account" }))
		yield* credentials.send(
			new CreateCredential({
				vault_id,
				credential_id,
				display_name: null,
				url_claim: urlClaimOf(vault_id, address),
				auth: encodeCredentialAuth({
					type: "static_secret",
					scope: { match: "exact", targets: [address] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				}),
			}),
		)
		yield* stored.send(new ConfirmCredentialStored({ vault_id, credential_id }))

		const deliveryInput = {
			subscription_id,
			workspace_id,
			automation_id,
			vault_id,
			credential_id,
			credential_revision: configuration.credential_revision,
			remote_id: lease.remote_id,
			delivery: { source: "mcp", event, body: '{"change":"first"}' },
		}
		const delivery = new DeliverMcpEvent(deliveryInput)
		yield* subscriptions.send(new ConfigureMcpEventSubscription({ subscription_id, configuration }))
		expect((yield* deliver.send(delivery, { commandId: "before-confirm" })).events).toEqual([])
		yield* subscriptions.send(new ClaimMcpEventLease({ subscription_id, expected_attempt: 0 }))
		yield* subscriptions.send(new SettleMcpEventLease({ subscription_id, attempt: 1, lease }))

		const commandId = "mcp:bound-subscription:verified-event-1"
		expect((yield* deliver.send(delivery, { commandId })).events).toMatchObject([
			{ _tag: "automation.fired", run: 1 },
		])
		expect((yield* deliver.send(delivery, { commandId })).events).toMatchObject([
			{ _tag: "automation.fired", run: 1 },
		])
		expect(
			(yield* deliver.send(
				new DeliverMcpEvent({
					...deliveryInput,
					workspace_id: WorkspaceId.make("workspace_foreign"),
				}),
				{ commandId: "foreign" },
			)).events,
		).toEqual([])
		yield* subscriptions.send(new RevokeMcpEventSubscription({ subscription_id }))
		expect((yield* deliver.send(delivery, { commandId: "after-revoke" })).events).toEqual([])
		expect((yield* automations.get(automation_id)).runs).toBe(1)

		expect(
			(yield* subscriptions.send(new ClaimMcpEventCleanup({ subscription_id, remote_id: "other" })))
				.events,
		).toEqual([])
		expect(
			(yield* subscriptions.send(
				new ClaimMcpEventCleanup({ subscription_id, remote_id: lease.remote_id }),
			)).events,
		).toHaveLength(1)
		expect(
			(yield* subscriptions.send(
				new ClaimMcpEventCleanup({ subscription_id, remote_id: lease.remote_id }),
			)).events,
		).toEqual([])
		yield* subscriptions.send(
			new SettleMcpEventCleanup({ subscription_id, remote_id: lease.remote_id, removed: true }),
		)
		expect(yield* subscriptions.get(subscription_id)).toMatchObject({
			status: "revoked",
			cleanup: "removed",
		})
	}).pipe(Effect.scoped, Effect.provide(layer)),
)

it.effect("keeps a late lease receipt available for cleanup without reactivating delivery", () =>
	Effect.gen(function* () {
		const subscriptions = yield* McpEventSubscription
		const subscription_id = "inb_late_lease"
		yield* subscriptions.send(new ConfigureMcpEventSubscription({ subscription_id, configuration }))
		const claim = new ClaimMcpEventLease({ subscription_id, expected_attempt: 0 })
		expect((yield* subscriptions.send(claim)).events).toHaveLength(1)
		expect((yield* subscriptions.send(claim)).events).toEqual([])
		yield* subscriptions.send(new RevokeMcpEventSubscription({ subscription_id }))
		expect(
			(yield* subscriptions.send(
				new SettleMcpEventLease({
					subscription_id,
					attempt: 2,
					lease: { ...lease, remote_id: "stale" },
				}),
			)).events,
		).toEqual([])
		yield* subscriptions.send(new SettleMcpEventLease({ subscription_id, attempt: 1, lease }))
		expect(yield* subscriptions.get(subscription_id)).toMatchObject({ status: "revoked", lease })
		expect(
			(yield* subscriptions.send(new ClaimMcpEventLease({ subscription_id, expected_attempt: 1 })))
				.events,
		).toEqual([])
	}).pipe(Effect.scoped, Effect.provide(layer)),
)

it.effect(
	"blocks cleanup until a revoked in-flight renewal settles or reaches its durable deadline",
	() => {
		let now = 1
		const platform = InMemory.make({ manual: true, now: () => now })
		return Effect.gen(function* () {
			const subscriptions = yield* McpEventSubscription
			const subscription_id = "inb_timed_out_renewal"
			yield* subscriptions.send(
				new ConfigureMcpEventSubscription({ subscription_id, configuration }),
			)
			yield* subscriptions.send(new ClaimMcpEventLease({ subscription_id, expected_attempt: 0 }))
			yield* subscriptions.send(new SettleMcpEventLease({ subscription_id, attempt: 1, lease }))
			yield* subscriptions.send(new ClaimMcpEventLease({ subscription_id, expected_attempt: 1 }))
			yield* subscriptions.send(new RevokeMcpEventSubscription({ subscription_id }))
			const cleanup = new ClaimMcpEventCleanup({ subscription_id, remote_id: lease.remote_id })
			const expire = new ExpireMcpEventLease({ subscription_id, attempt: 2 })
			expect((yield* subscriptions.send(cleanup)).events).toEqual([])
			expect((yield* subscriptions.send(expire)).events).toEqual([])
			now = 30_001
			expect((yield* subscriptions.send(expire)).events).toMatchObject([
				{ _tag: "mcp_event_subscription.revoked_lease_elapsed" },
			])
			expect((yield* subscriptions.send(cleanup)).events).toHaveLength(1)
			expect((yield* subscriptions.send(cleanup)).events).toEqual([])
		}).pipe(
			Effect.scoped,
			Effect.provide(McpEventSubscriptions.layer(Layer.empty).pipe(Layer.provide(platform.layer))),
		)
	},
)
