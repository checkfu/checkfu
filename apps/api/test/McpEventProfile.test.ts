import { RuntimeContext } from "alchemy/RuntimeContext"
import {
	AutomationId,
	McpEventRegistration,
	SessionInputsUnresolved,
} from "@checkfu/domain/Automation"
import { OutputsUnsaved } from "@checkfu/domain/Session"
import { CredentialId, VaultId } from "@checkfu/domain/Vault"
import { WebhookEventsNoop } from "@checkfu/domain/Webhook"
import { defineService } from "@checkfu/integrations/validate"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as TestClock from "effect/testing/TestClock"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "../src/Incoming/Inbound.ts"
import { McpEventDiscovery } from "../src/Incoming/McpEventDiscovery.ts"
import { makeMcpEventIngress, McpEventIngress } from "../src/Incoming/McpEventIngress.ts"
import {
	compileMcpEventProfile,
	defaultMcpEventProfileLookup,
	makeMcpEventProfileLookup,
	McpEventProfiles,
	validateMcpEventSubscriptionArgs,
} from "../src/Incoming/McpEventProfile.ts"
import { compileMcpEventProfileYaml } from "./helpers/McpEventProfileYaml.ts"
import { McpEventRunner, McpEventRunnerLive } from "../src/Incoming/McpEventRunner.ts"
import { McpEventSigning } from "../src/Incoming/McpEventSigning.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { SessionEventBusRemoteLive } from "../src/Session/SessionEventBus.ts"
import { SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { makeUsageStoreMemory } from "../src/Usage/UsageStore.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import { makeAutomationClientMemory } from "../src/Workflow/AutomationClientMemory.ts"
import { AutomationRunExecutorLive } from "../src/Workflow/AutomationRunExecutor.ts"

const reconcilableYaml = `
format: 1
id: curated-mail
name: Curated Mail MCP
reference:
  domain: mail.example.com
  categories:
    - email
  sources:
    mcp:
      read: "2026-12-11"
      from:
        - https://docs.mail.example.com/mcp-events
  credentials:
    token:
      type: secret
      label: Token
      fields:
        - id: token
          label: Token
          secret: true
  surfaces:
    mcp:
      url: https://mail.example.com/mcp
      accepts:
        - credential: token
          send:
            header: Authorization
            value: "Bearer {token}"
      events:
        delivery: webhook
        capability_advertisement: true
        signing: standard_webhooks
        challenge: signed_body
        subscription_header: x-mcp-subscription-id
        replay: unsupported
        lease:
          renewable: true
          default_ttl_seconds: 3600
          max_ttl_seconds: 86400
        reconciliation:
          matching_tuple_resubscribe: true
          source: https://docs.mail.example.com/mcp-events#idempotency
        arguments:
          max_bytes: 4096
          max_depth: 4
          max_nodes: 64
          editor_hints:
            - name: message.received
              summary: Fires when a message arrives.
              arguments:
                inbox_id:
                  type: string
                  required: true
                priority:
                  type: string
                  enum:
                    - high
                    - normal
            - name: thread.closed
`

const customUncertainYaml = `
format: 1
id: custom-events
name: Custom Events MCP
reference:
  domain: custom.example.com
  categories:
    - email
  sources:
    mcp:
      read: "2026-12-11"
      from:
        - https://docs.custom.example.com/mcp-events
  credentials:
    token:
      type: secret
      label: Token
      fields:
        - id: token
          label: Token
          secret: true
  surfaces:
    mcp:
      url: https://custom.example.com/mcp
      accepts:
        - credential: token
          send:
            header: Authorization
            value: "Bearer {token}"
      events:
        delivery: webhook
        capability_advertisement: true
        signing: standard_webhooks
        challenge: signed_body
        subscription_header: x-mcp-subscription-id
        replay: unsupported
        lease:
          renewable: true
        reconciliation:
          matching_tuple_resubscribe: false
        arguments:
          editor_hints:
            - name: record.changed
              arguments:
                table:
                  type: string
                  required: true
`

it("compiles validated YAML and ServiceDefinition objects through @checkfu/integrations/mcp-events", () => {
	const compiledYaml = compileMcpEventProfileYaml(reconcilableYaml)
	const compiledCustom = compileMcpEventProfileYaml(customUncertainYaml)
	const directService = defineService({
		format: 1,
		id: "curated-mail",
		name: "Curated Mail MCP",
		reference: {
			domain: "mail.example.com",
			categories: ["email"],
			sources: {
				mcp: { read: "2026-12-11", from: ["https://docs.mail.example.com/mcp-events"] },
			},
			credentials: {
				token: {
					type: "secret",
					label: "Token",
					fields: [{ id: "token", label: "Token", secret: true }],
				},
			},
			surfaces: {
				mcp: {
					url: "https://mail.example.com/mcp",
					accepts: [
						{ credential: "token", send: { header: "Authorization", value: "Bearer {token}" } },
					],
					events: {
						delivery: "webhook",
						capability_advertisement: true,
						signing: "standard_webhooks",
						challenge: "signed_body",
						subscription_header: "x-mcp-subscription-id",
						replay: "unsupported",
						lease: { renewable: true, default_ttl_seconds: 3600, max_ttl_seconds: 86_400 },
						reconciliation: {
							matching_tuple_resubscribe: true,
							source: "https://docs.mail.example.com/mcp-events#idempotency",
						},
						arguments: {
							max_bytes: 4096,
							max_depth: 4,
							max_nodes: 64,
							editor_hints: [
								{
									name: "message.received",
									summary: "Fires when a message arrives.",
									arguments: {
										inbox_id: { type: "string", required: true },
										priority: { type: "string", enum: ["high", "normal"] },
									},
								},
								{ name: "thread.closed" },
							],
						},
					},
				},
			},
		},
	})
	expect(compileMcpEventProfile(directService)).toEqual(compiledYaml)

	expect(compiledYaml.address).toBe("https://mail.example.com/mcp")
	expect(compiledYaml.reconcileBySubscribe).toBe(true)
	expect(compiledYaml.defaultTtlMs).toBe(3_600_000)

	expect(compiledCustom.address).toBe("https://custom.example.com/mcp")
	expect(compiledCustom.reconcileBySubscribe).toBe(false)

	// Default catalog lookup denies unapproved addresses by default
	expect(defaultMcpEventProfileLookup.byAddress("https://mail.example.com/mcp")).toBeNull()
	expect(() => compileMcpEventProfile("agentmail")).toThrow(/MCP Events profile/u)

	// Exact address binding only
	const lookup = makeMcpEventProfileLookup([compiledYaml, compiledCustom])
	expect(lookup.byAddress("https://mail.example.com/mcp")?.id).toBe("curated-mail")
	expect(lookup.byAddress("https://mail.example.com/mcp/extra")).toBeNull()
	expect(lookup.byAddress("https://unknown.example.com/mcp")).toBeNull()

	// Argument constraints validated through @checkfu/integrations/mcp-events
	expect(
		validateMcpEventSubscriptionArgs(compiledYaml, "message.received", {
			inbox_id: "inbox_123",
			priority: "high",
		}),
	).toBe(true)
	expect(validateMcpEventSubscriptionArgs(compiledYaml, "message.received", {})).toBe(false)
	expect(
		validateMcpEventSubscriptionArgs(compiledYaml, "message.received", {
			inbox_id: 123,
		}),
	).toBe(false)
	expect(
		validateMcpEventSubscriptionArgs(compiledYaml, "message.received", {
			inbox_id: "inbox_123",
			priority: "urgent",
		}),
	).toBe(false)
	expect(validateMcpEventSubscriptionArgs(compiledYaml, "thread.closed", {})).toBe(true)
})

it("rejects unsafe reconciliation declarations without a documented source, or invalid YAML", () => {
	expect(() =>
		compileMcpEventProfileYaml(`
format: 1
id: bad-reconcile
name: Bad Reconcile
reference:
  domain: mail.example.com
  categories:
    - email
  credentials:
    token:
      type: secret
      label: Token
      fields:
        - id: token
          label: Token
          secret: true
  surfaces:
    mcp:
      url: https://mail.example.com/mcp
      accepts:
        - credential: token
          send:
            header: Authorization
            value: "Bearer {token}"
      events:
        delivery: webhook
        capability_advertisement: true
        signing: standard_webhooks
        challenge: signed_body
        replay: unsupported
        lease:
          renewable: true
        reconciliation:
          matching_tuple_resubscribe: true
`),
	).toThrow()

	expect(() =>
		compileMcpEventProfileYaml(`
format: 1
id: templated-mcp
name: Templated MCP
reference:
  domain: example.com
  categories:
    - email
  sources:
    mcp:
      read: "2026-12-11"
      from:
        - https://docs.example.com/mcp-events
  settings:
    - id: tenant
      label: Tenant
      pattern: "^[a-z0-9-]+$"
  credentials:
    token:
      type: secret
      label: Token
      fields:
        - id: token
          label: Token
          secret: true
  surfaces:
    mcp:
      url: "https://{tenant}.example.com/mcp"
      accepts:
        - credential: token
          send:
            header: Authorization
            value: "Bearer {token}"
      events:
        delivery: webhook
        capability_advertisement: true
        signing: standard_webhooks
        challenge: signed_body
        replay: unsupported
        lease:
          renewable: true
        reconciliation:
          matching_tuple_resubscribe: false
`),
	).toThrow(/concrete/u)
})

it.effect(
	"denies unknown profiles before upstream subscribe, enforces argument constraints, and honors uncertain_only reconciliation",
	() => {
		let now = 1000
		const discoverCalls: Array<string> = []
		const subscribeCalls: Array<{ readonly subscription_id: string; readonly attempt: number }> = []
		const removeCalls: Array<string> = []
		let directoryDown = false
		let startLost = false
		let cleanupLost = false
		const profiles = makeMcpEventProfileLookup([
			compileMcpEventProfileYaml(reconcilableYaml),
			compileMcpEventProfileYaml(customUncertainYaml),
		])
		const registration = McpEventRegistration.toLayer(
			Effect.succeed(
				McpEventRegistration.of({
					lease: ({ subscription_id, attempt }) =>
						Effect.sync(() => {
							subscribeCalls.push({ subscription_id, attempt })
							return {
								lease:
									subscription_id === "inb_leased"
										? { remote_id: "remote_leased", refresh_before: now + 86_400_000 }
										: null,
							}
						}),
					remove: ({ remote_id }) =>
						Effect.sync(() => {
							removeCalls.push(remote_id)
							return { removed: true }
						}),
				}),
			),
		)
		const tenantClient = makeTenantClientMemory(() => now)
		// The directory is another object than the workspace's, and the runner starts work after both.
		const tenantLayer = Layer.succeed(TenantClient, {
			...tenantClient.service,
			directory: {
				...tenantClient.service.directory,
				registerMcpEventSubscriptionDirectory: (id, workspaceId) =>
					directoryDown
						? Effect.die(new Error("The directory object was reset."))
						: tenantClient.service.directory.registerMcpEventSubscriptionDirectory(id, workspaceId),
			},
		})
		const automationClient = makeAutomationClientMemory(() => now)
		const sessionClient = makeSessionClientMemory(() => now)
		const repoClient = makeRepoClientMemory()
		const usageStore = makeUsageStoreMemory()
		const sessionRunnerLayer = SessionRunnerLive.pipe(
			Layer.provide([
				sessionClient.layer,
				tenantClient.layer,
				repoClient.layer,
				SessionEventBusRemoteLive.pipe(Layer.provide(sessionClient.layer)),
				usageStore.layer,
				WebhookEventsNoop,
				OutputsUnsaved,
			]),
		)
		const executorLayer = AutomationRunExecutorLive.pipe(
			Layer.provide([
				automationClient.layer,
				tenantClient.layer,
				repoClient.layer,
				sessionClient.layer,
				sessionRunnerLayer,
				SessionInputsUnresolved,
				SecureRandom.layerWebCrypto,
			]),
		)
		const runnerLayer = Layer.effect(
			McpEventRunner,
			Effect.gen(function* () {
				const runner = yield* McpEventRunner
				return {
					...runner,
					onConfigured: (...target: Parameters<typeof runner.onConfigured>) =>
						startLost
							? Effect.die(new Error("The Worker stopped before the lease started."))
							: runner.onConfigured(...target),
					onRevoked: (...target: Parameters<typeof runner.onRevoked>) =>
						cleanupLost
							? Effect.die(new Error("The Worker stopped before the cleanup started."))
							: runner.onRevoked(...target),
				}
			}),
		).pipe(
			Layer.provide(
				McpEventRunnerLive.pipe(
					Layer.provide([tenantClient.layer, automationClient.layer, registration]),
				),
			),
		)
		const baseLayer = Layer.mergeAll(
			tenantLayer,
			automationClient.layer,
			executorLayer,
			runnerLayer,
		)

		const ingressLayer = Layer.effect(
			McpEventIngress,
			makeMcpEventIngress(() => Effect.succeed("rev-1")),
		).pipe(
			Layer.provide(baseLayer),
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
			const automations = yield* AutomationClient
			const tenants = yield* TenantClient
			const ingress = yield* McpEventIngress
			if (ingress === null) {
				throw new Error("Missing McpEventIngress")
			}
			const workspace = WorkspaceId.make("ws_profile")
			const tenant = tenants.forTenant(workspace)
			const automationId = AutomationId.make("auto_profile")
			const credential = {
				vault_id: VaultId.make("vlt_profile"),
				credential_id: CredentialId.make("vcrd_profile"),
			}
			const autoStub = automations.forAutomation(automationId)
			yield* autoStub.upsertConfig({
				automationId,
				tenantId: workspace,
				name: "Profile check",
				status: "active",
				graphJson: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
				maxConcurrency: 10,
				reuseKey: null,
				scheduleCron: null,
			})
			yield* autoStub.patchDetails({
				agent_id: "agent_profile",
				agent_version: 1,
				environment_id: "env_profile",
				text: "Handle MCP event.",
			})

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

			// 2. Approved profile rejects invalid arguments before upstream discovery
			expect(
				yield* ingress.create(workspace, "inb_bad_args", {
					automation_id: automationId,
					mcp_server_url: "https://mail.example.com/mcp",
					credential,
					event: "message.received",
					arguments: {},
				}),
			).toBe("unsupported")
			expect(discoverCalls).toEqual([])

			// 3. Approved profile with matching_tuple_resubscribe persists reconcile_by_subscribe: true
			const reconcilable = yield* ingress.create(workspace, "inb_reconcilable", {
				automation_id: automationId,
				mcp_server_url: "https://mail.example.com/mcp",
				credential,
				event: "message.received",
				arguments: { inbox_id: "inbox_01", priority: "high" },
			})
			expect(reconcilable).toMatchObject({ id: "inb_reconcilable", event: "message.received" })
			expect(
				(yield* tenant.getMcpEventSubscription("inb_reconcilable"))?.configuration
					?.reconcile_by_subscribe,
			).toBe(true)

			// 4. Approved uncertain-only profile persists reconcile_by_subscribe: false
			const uncertainOnly = yield* ingress.create(workspace, "inb_uncertain_only", {
				automation_id: automationId,
				mcp_server_url: "https://custom.example.com/mcp",
				credential,
				event: "record.changed",
				arguments: { table: "orders" },
			})
			expect(uncertainOnly).toMatchObject({ id: "inb_uncertain_only", event: "record.changed" })
			expect(
				(yield* tenant.getMcpEventSubscription("inb_uncertain_only"))?.configuration
					?.reconcile_by_subscribe,
			).toBe(false)

			// Run pending work & advance clock past reconciliation delay
			yield* TestClock.adjust("1 millis")
			yield* Effect.yieldNow
			expect((yield* tenant.getMcpEventSubscription("inb_uncertain_only"))?.status).toBe(
				"uncertain",
			)
			expect((yield* tenant.getMcpEventSubscription("inb_reconcilable"))?.status).toBe("uncertain")

			now += 60_000
			yield* TestClock.adjust("60 seconds")
			yield* Effect.yieldNow

			// uncertain_only had 1 subscribe attempt and ZERO replay; reconcilable replayed
			expect(
				subscribeCalls.filter((call) => call.subscription_id === "inb_uncertain_only"),
			).toHaveLength(1)
			expect(
				subscribeCalls.filter((call) => call.subscription_id === "inb_reconcilable").length,
			).toBeGreaterThan(1)
			expect((yield* tenant.getMcpEventSubscription("inb_uncertain_only"))?.status).toBe(
				"uncertain",
			)

			// 5. A create that stored its row and then failed is finished by the same call repeated
			const retried = {
				automation_id: automationId,
				mcp_server_url: "https://custom.example.com/mcp",
				credential,
				event: "record.changed",
				arguments: { table: "returns" },
			}
			directoryDown = true
			const noDirectory = yield* Effect.exit(
				ingress.create(workspace, "inb_first_try", retried, "retried-create"),
			)
			expect(noDirectory._tag).toBe("Failure")
			directoryDown = false
			startLost = true
			const noLease = yield* Effect.exit(
				ingress.create(workspace, "inb_second_try", retried, "retried-create"),
			)
			expect(noLease._tag).toBe("Failure")
			startLost = false
			const finished = yield* ingress.create(workspace, "inb_third_try", retried, "retried-create")
			if (finished === null || typeof finished === "string") {
				throw new Error(`The repeated create answered ${String(finished)}`)
			}
			expect(yield* tenants.getMcpEventSubscriptionById(finished.id)).toMatchObject({
				id: finished.id,
			})
			yield* TestClock.adjust("1 millis")
			yield* Effect.yieldNow
			expect(subscribeCalls.filter((call) => call.subscription_id === finished.id)).toHaveLength(1)

			// 6. A revoke that stored its row and then failed has its lease removed by the same call repeated
			yield* ingress.create(workspace, "inb_leased", {
				...retried,
				arguments: { table: "leased" },
			})
			yield* TestClock.adjust("1 millis")
			yield* Effect.yieldNow
			expect((yield* tenant.getMcpEventSubscription("inb_leased"))?.status).toBe("active")
			cleanupLost = true
			expect((yield* Effect.exit(ingress.revoke(workspace, "inb_leased")))._tag).toBe("Failure")
			cleanupLost = false
			expect(yield* ingress.revoke(workspace, "inb_leased")).toMatchObject({ status: "revoked" })
			yield* TestClock.adjust("1 millis")
			yield* Effect.yieldNow
			expect(removeCalls).toEqual(["remote_leased"])
			expect((yield* tenant.getMcpEventSubscription("inb_leased"))?.cleanup).toBe("removed")
		}).pipe(
			Effect.ensuring(
				Effect.sync(() => {
					tenantClient.close()
					automationClient.close()
					sessionClient.close()
					repoClient.close()
				}),
			),
			Effect.provide([baseLayer, ingressLayer, RuntimeContext.phantom]),
		)
	},
)
