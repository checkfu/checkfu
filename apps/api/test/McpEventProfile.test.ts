import * as Domain from "@alchemy.run/domain"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import { AutomationId } from "@checkfu/domain/Automation/Automation.id"
import { CreateAutomation } from "@checkfu/domain/Automation/CreateAutomation.command"
import { AuthorizeMcpEventDeliveryDecision } from "@checkfu/domain/Automation/AuthorizeMcpEventDelivery.decision"
import { FireAuthorizedMcpEventDecision } from "@checkfu/domain/Automation/FireAuthorizedMcpEvent.decision"
import { McpEventFiring } from "@checkfu/domain/Automation/McpEventFiring.aggregate"
import {
	ArmMcpEventSubscription,
	ArmMcpEventSubscriptionLive,
} from "@checkfu/domain/Automation/ArmMcpEventSubscription.policy"
import { McpEventRegistration } from "@checkfu/domain/Automation/McpEventRegistration.external"
import { McpEventSubscription } from "@checkfu/domain/Automation/McpEventSubscription.aggregate"
import {
	RunMcpEventSubscription,
	RunMcpEventSubscriptionLive,
} from "@checkfu/domain/Automation/RunMcpEventSubscription.policy"
import { Credential, CredentialId, CredentialUrlClaim, Vault, VaultId } from "@checkfu/domain/Vault"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "../src/Incoming/Inbound.ts"
import { McpEventDiscovery } from "../src/Incoming/McpEventDiscovery.ts"
import { makeMcpEventIngress, McpEventIngress } from "../src/Incoming/McpEventIngress.ts"
import {
	compileMcpEventProfile,
	compileMcpEventProfileYaml,
	emptyMcpEventProfileLookup,
	makeMcpEventProfileLookup,
	McpEventProfiles,
	validateMcpEventSubscriptionArgs,
} from "../src/Incoming/McpEventProfile.ts"
import { McpEventSigning } from "../src/Incoming/McpEventSigning.ts"

const catalogYaml = `
format: 1
id: curated-mail
name: Curated Mail MCP
reference:
  domain: mail.example.com
  surfaces:
    mcp:
      url: https://mail.example.com/mcp
      events:
        discovery:
          capability: events
          delivery_mode: webhook
        events:
          - name: message.received
            arguments:
              inbox_id:
                type: string
                required: true
                min_length: 3
                max_length: 64
              priority:
                type: string
                enum:
                  - high
                  - normal
          - name: thread.closed
        callback:
          signature: standard_webhooks
          challenge: verification
          replay: unsupported
          subscription_header: x-mcp-subscription-id
        renewal:
          stable_remote_id: true
          min_ttl_ms: 60000
          ttl_ms: 3600000
          max_ttl_ms: 86400000
        reconciliation:
          mode: resubscribe_same_tuple
          evidence: Provider documentation guarantees stable lease ID for matching authorized tuple.
          same_tuple_fields:
            - authorized_identity
            - callback_url
            - event
            - canonical_arguments
`

const customUncertainYaml = `
format: 1
id: custom-events
name: Custom Events MCP
address: https://custom.example.com/mcp
mcp_events:
  discovery:
    capability: events
    delivery_mode: webhook
  events:
    - name: record.changed
      arguments:
        table:
          type: string
          required: true
          min_length: 1
          max_length: 32
  callback:
    signature: standard_webhooks
    challenge: verification
    replay: unsupported
    subscription_header: x-mcp-subscription-id
  renewal:
    stable_remote_id: true
  reconciliation:
    mode: uncertain_only
`

it("compiles catalog and custom YAML definitions through one validator and checks argument constraints", () => {
	const catalog = compileMcpEventProfileYaml(catalogYaml)
	const custom = compileMcpEventProfileYaml(customUncertainYaml)

	expect(catalog.address).toBe("https://mail.example.com/mcp")
	expect(catalog.reconciliation).toEqual({
		mode: "resubscribe_same_tuple",
		reconcile_by_subscribe: true,
	})
	expect(catalog.renewal.ttl_ms).toBe(3_600_000)

	expect(custom.address).toBe("https://custom.example.com/mcp")
	expect(custom.reconciliation).toEqual({
		mode: "uncertain_only",
		reconcile_by_subscribe: false,
	})

	// Exact address binding only
	const lookup = makeMcpEventProfileLookup([catalog, custom])
	expect(lookup.byAddress("https://mail.example.com/mcp")?.id).toBe("curated-mail")
	expect(lookup.byAddress("https://mail.example.com/mcp/extra")).toBeNull()
	expect(lookup.byAddress("https://unknown.example.com/mcp")).toBeNull()
	expect(emptyMcpEventProfileLookup.byAddress("https://mail.example.com/mcp")).toBeNull()

	// Argument constraints
	expect(
		validateMcpEventSubscriptionArgs(catalog, "message.received", {
			inbox_id: "inbox_123",
			priority: "high",
		}),
	).toBe(true)
	expect(validateMcpEventSubscriptionArgs(catalog, "message.received", {})).toBe(false)
	expect(validateMcpEventSubscriptionArgs(catalog, "message.received", { inbox_id: "ab" })).toBe(
		false,
	)
	expect(
		validateMcpEventSubscriptionArgs(catalog, "message.received", {
			inbox_id: "inbox_123",
			priority: "urgent",
		}),
	).toBe(false)
	expect(
		validateMcpEventSubscriptionArgs(catalog, "message.received", {
			inbox_id: "inbox_123",
			undeclared: "nope",
		}),
	).toBe(false)
	expect(validateMcpEventSubscriptionArgs(catalog, "unknown.event", {})).toBe(false)
	expect(validateMcpEventSubscriptionArgs(catalog, "thread.closed", {})).toBe(true)
})

it("rejects profiles missing safe reconciliation evidence, invalid addresses, or unsupported callbacks", () => {
	expect(() =>
		compileMcpEventProfile({
			format: 1,
			id: "bad-reconcile",
			name: "Bad Reconcile",
			address: "https://mail.example.com/mcp",
			mcp_events: {
				discovery: { capability: "events", delivery_mode: "webhook" },
				events: [{ name: "record.changed" }],
				callback: {
					signature: "standard_webhooks",
					challenge: "verification",
					replay: "unsupported",
					subscription_header: "x-mcp-subscription-id",
				},
				renewal: { stable_remote_id: true },
				reconciliation: {
					mode: "resubscribe_same_tuple",
					same_tuple_fields: ["authorized_identity", "callback_url", "event"],
				},
			},
		}),
	).toThrow()

	expect(() =>
		compileMcpEventProfile({
			format: 1,
			id: "bad-url",
			name: "Templated URL",
			address: "https://{tenant}.example.com/mcp",
			mcp_events: {
				discovery: { capability: "events", delivery_mode: "webhook" },
				events: [{ name: "record.changed" }],
				callback: {
					signature: "standard_webhooks",
					challenge: "verification",
					replay: "unsupported",
					subscription_header: "x-mcp-subscription-id",
				},
				renewal: { stable_remote_id: true },
				reconciliation: { mode: "uncertain_only" },
			},
		}),
	).toThrow(/address/u)

	expect(() =>
		compileMcpEventProfile({
			format: 1,
			id: "bad-callback",
			name: "Unsigned Callback",
			address: "https://mail.example.com/mcp",
			mcp_events: {
				discovery: { capability: "events", delivery_mode: "webhook" },
				events: [{ name: "record.changed" }],
				callback: {
					signature: "none",
					challenge: "verification",
					replay: "unsupported",
					subscription_header: "x-mcp-subscription-id",
				},
				renewal: { stable_remote_id: true },
				reconciliation: { mode: "uncertain_only" },
			},
		}),
	).toThrow()
})

class ProfileVaultModel extends Domain.Model("McpProfileVault", {
	aggregates: [McpEventSubscription, Vault, Credential, CredentialUrlClaim],
	decisions: [AuthorizeMcpEventDeliveryDecision],
	policies: [ArmMcpEventSubscription, RunMcpEventSubscription],
}) {}

class ProfileAutomationModel extends Domain.Model("McpProfileAutomation", {
	aggregates: [Automation, McpEventFiring],
	decisions: [FireAuthorizedMcpEventDecision],
}) {}

it.effect(
	"denies unknown profiles before upstream subscribe, enforces argument constraints, and honors uncertain_only reconciliation",
	() => {
		let now = 1000
		const storage = InMemory.make({ manual: true, now: () => now })
		const discoverCalls: Array<string> = []
		const subscribeCalls: Array<{ readonly subscription_id: string; readonly attempt: number }> = []
		const profiles = makeMcpEventProfileLookup([
			compileMcpEventProfileYaml(catalogYaml),
			compileMcpEventProfileYaml(customUncertainYaml),
		])
		const registration = McpEventRegistration.toLayer(
			Effect.succeed(
				McpEventRegistration.of({
					lease: ({ subscription_id, attempt }) =>
						Effect.sync(() => {
							subscribeCalls.push({ subscription_id, attempt })
							return { lease: null }
						}),
					remove: () => Effect.succeed({ removed: true }),
				}),
			),
		)
		const vaultHandlers = Layer.mergeAll(
			ArmMcpEventSubscriptionLive,
			RunMcpEventSubscriptionLive.pipe(Layer.provide(registration)),
		)
		const models = Layer.mergeAll(
			ProfileVaultModel.layer(vaultHandlers),
			ProfileAutomationModel.layer(Layer.empty),
		).pipe(Layer.provide(storage.layer))

		const ingressLayer = Layer.effect(
			McpEventIngress,
			makeMcpEventIngress(() => Effect.succeed("rev-1")),
		).pipe(
			Layer.provide(models),
			Layer.provide(
				Layer.succeed(McpEventDiscovery, (_ws, _cred, address) =>
					Effect.sync(() => {
						discoverCalls.push(address)
						return {
							status: "listed" as const,
							events: ["message.received", "record.changed", "thread.closed"],
						}
					}),
				),
			),
			Layer.provide(
				Layer.succeed(McpEventSigning, () =>
					Effect.succeed(
						Redacted.make(
							"whsec_" + Buffer.from("0123456789abcdef0123456789abcdef").toString("base64"),
						),
					),
				),
			),
			Layer.provide(Layer.succeed(McpEventProfiles, profiles)),
			Layer.provide(Digest.layerWebCrypto),
			Layer.provide(
				ConfigProvider.layer(
					ConfigProvider.fromEnv({
						env: { [INBOUND_REGISTRATION_ORIGIN_ENV]: "https://hooks.example.com" },
					}),
				),
			),
		)

		return Effect.gen(function* () {
			const automations = yield* Automation
			const subscriptions = yield* McpEventSubscription
			const ingress = yield* McpEventIngress
			if (ingress === null) {
				throw new Error("Missing McpEventIngress")
			}
			const workspace = WorkspaceId.make("ws_profile")
			const automationId = AutomationId.make("auto_profile")
			const credential = {
				vault_id: VaultId.make("vlt_profile"),
				credential_id: CredentialId.make("vcrd_profile"),
			}
			yield* automations.send(
				new CreateAutomation({
					automation_id: automationId,
					workspace_id: workspace,
					name: "Profile check",
					description: null,
					agent_id: "agent_profile",
					agent_version: 1,
					environment_id: "env_profile",
					text: "Handle MCP event.",
					schedule: null,
					graph: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
				}),
			)

			// 1. Unknown profile address is denied before discovery or subscribe
			expect(
				yield* ingress.create(workspace, "inb_unknown", {
					automation_id: automationId,
					mcp_server_url: "https://unknown.example.com/mcp",
					credential,
					event: "record.changed",
				}),
			).toBe("unsupported")
			expect(discoverCalls).toEqual([])

			// 2. Approved catalog profile rejects invalid arguments before upstream discovery
			expect(
				yield* ingress.create(workspace, "inb_bad_args", {
					automation_id: automationId,
					mcp_server_url: "https://mail.example.com/mcp",
					credential,
					event: "message.received",
					arguments: { inbox_id: "x" },
				}),
			).toBe("unsupported")
			expect(discoverCalls).toEqual([])

			// 3. Approved catalog profile with resubscribe_same_tuple persists reconcile_by_subscribe: true
			const reconcilable = yield* ingress.create(workspace, "inb_reconcilable", {
				automation_id: automationId,
				mcp_server_url: "https://mail.example.com/mcp",
				credential,
				event: "message.received",
				arguments: { inbox_id: "inbox_01", priority: "high" },
			})
			expect(reconcilable).toMatchObject({ id: "inb_reconcilable", event: "message.received" })
			expect(
				(yield* subscriptions.get("inb_reconcilable")).configuration?.reconcile_by_subscribe,
			).toBe(true)

			// 4. Approved custom uncertain_only profile persists reconcile_by_subscribe: false
			const uncertainOnly = yield* ingress.create(workspace, "inb_uncertain_only", {
				automation_id: automationId,
				mcp_server_url: "https://custom.example.com/mcp",
				credential,
				event: "record.changed",
				arguments: { table: "orders" },
			})
			expect(uncertainOnly).toMatchObject({ id: "inb_uncertain_only", event: "record.changed" })
			expect(
				(yield* subscriptions.get("inb_uncertain_only")).configuration?.reconcile_by_subscribe,
			).toBe(false)

			// Run pending work & advance clock past reconciliation delay
			yield* storage.control.drain
			expect((yield* subscriptions.get("inb_uncertain_only")).status).toBe("uncertain")
			expect((yield* subscriptions.get("inb_reconcilable")).status).toBe("uncertain")

			now += 60_000
			yield* storage.control.drain

			// uncertain_only had 1 subscribe attempt and ZERO replay; reconcilable replayed!
			expect(
				subscribeCalls.filter((call) => call.subscription_id === "inb_uncertain_only"),
			).toHaveLength(1)
			expect(
				subscribeCalls.filter((call) => call.subscription_id === "inb_reconcilable").length,
			).toBeGreaterThan(1)
			expect((yield* subscriptions.get("inb_uncertain_only")).status).toBe("uncertain")
		}).pipe(Effect.provide([models, ingressLayer]))
	},
)
