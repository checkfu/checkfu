import { RuntimeContext } from "alchemy/RuntimeContext"
import {
	AutomationId,
	McpEventRegistration,
	SessionInputsUnresolved,
	automationRunId,
} from "@checkfu/domain/Automation"
import { LISTED, ListingStore } from "@checkfu/domain/Listing"
import { EMPTY_RESOURCE_METADATA } from "@checkfu/domain/ResourceMetadata"
import { Harness, OutputsUnsaved } from "@checkfu/domain/Session"
import {
	CredentialId,
	MAX_VAULT_CREDENTIALS,
	VaultId,
	encodeCredentialAuth,
} from "@checkfu/domain/Vault"
import { WebhookEventsNoop } from "@checkfu/domain/Webhook"
import { ErasureJobId, WorkspaceId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as DateTime from "effect/DateTime"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Base64 from "effect/encoding/Base64"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { makeArtifactStoreMemory } from "../src/Artifacts/ArtifactStoreMemory.ts"
import {
	CredentialSecretsLive,
	makeConnectionExecutorLayer,
} from "../src/Connection/CredentialCustody.ts"
import { makeErasureExecutor } from "../src/Erasure/ErasureExecutor.ts"
import { makeFileStoreMemory } from "../src/Files/FileStoreMemory.ts"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "../src/Incoming/Inbound.ts"
import { McpEventDiscovery } from "../src/Incoming/McpEventDiscovery.ts"
import { makeMcpEventIngress, McpEventIngress } from "../src/Incoming/McpEventIngress.ts"
import {
	compileMcpEventProfileYaml,
	makeMcpEventProfileLookup,
	McpEventProfiles,
} from "../src/Incoming/McpEventProfile.ts"
import { McpEventRunnerLive } from "../src/Incoming/McpEventRunner.ts"
import { McpEventSigning } from "../src/Incoming/McpEventSigning.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { SessionEventBusLive } from "../src/Session/SessionEventBus.ts"
import { SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { TenantListingStore } from "../src/Tenant/TenantDataStores.ts"
import { makeUsageStoreMemory } from "../src/Usage/UsageStore.ts"
import { signStandardWebhook } from "../src/Webhooks/WebhookSigning.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import { makeAutomationClientMemory } from "../src/Workflow/AutomationClientMemory.ts"
import { AutomationRunExecutorLive } from "../src/Workflow/AutomationRunExecutor.ts"

const profileYaml = `
format: 1
id: erasure-fixture
name: Erasure Fixture MCP
reference:
  domain: mcp.example.com
  categories:
    - email
  sources:
    mcp:
      read: "2026-12-11"
      from:
        - https://docs.mcp.example.com/events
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
      url: https://mcp.example.com/mcp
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
          matching_tuple_resubscribe: true
          source: https://docs.mcp.example.com/events#idempotency
        arguments:
          editor_hints:
            - name: record.changed
              arguments:
                tenant:
                  type: string
                  required: true
`

const signingSecretFor = (subscriptionId: string) =>
	Redacted.make(
		"whsec_" + Base64.encode(new TextEncoder().encode(subscriptionId.padEnd(32, "0").slice(0, 32))),
	)

const signedCallback = (
	secret: Redacted.Redacted<string>,
	subscriptionId: string,
	eventId: string,
	payload: unknown,
	nowMs: number,
) =>
	Effect.gen(function* () {
		const body = JSON.stringify(payload)
		const timestamp = Math.floor(nowMs / 1000)
		const signature = yield* signStandardWebhook({
			secrets: [Redacted.value(secret)],
			webhookId: eventId,
			timestampSeconds: timestamp,
			payload: body,
		})
		return {
			bytes: new TextEncoder().encode(body),
			headers: new Headers({
				"content-type": "application/json",
				"webhook-id": eventId,
				"webhook-timestamp": String(timestamp),
				"webhook-signature": signature,
				"x-mcp-subscription-id": `remote-${subscriptionId}`,
			}),
		}
	})

it.live(
	"erases MCP subscriptions, authorization receipts, firing receipts, and payloads for one workspace without egress or cross-workspace impact",
	() => {
		let now = Date.now()
		const providerCalls: Array<{
			readonly op: "lease" | "remove"
			readonly subscriptionId: string
		}> = []
		const profiles = makeMcpEventProfileLookup([compileMcpEventProfileYaml(profileYaml)])

		const registration = McpEventRegistration.toLayer(
			Effect.succeed(
				McpEventRegistration.of({
					lease: ({ subscription_id }) =>
						Effect.sync(() => {
							providerCalls.push({ op: "lease", subscriptionId: subscription_id })
							return {
								lease: {
									remote_id: `remote-${subscription_id}`,
									refresh_before: now + 60_000,
								},
							}
						}),
					remove: ({ subscription_id }) =>
						Effect.sync(() => {
							providerCalls.push({ op: "remove", subscriptionId: subscription_id })
							return { removed: true }
						}),
				}),
			),
		)

		const connectionStub = makeConnectionExecutorLayer({
			put: () => Effect.succeed({ refused: null }),
			putOAuth: () => Effect.succeed({ refused: null }),
			oauthSummary: () => Effect.succeed(null),
			erase: () => Effect.void,
			seal: () => Effect.void,
		})

		const harnessStub = Harness.toLayer(
			Effect.succeed(
				Harness.of({
					runTurn: () => Effect.fail({ _tag: "HarnessUnavailable" }),
					interrupt: () => Effect.void,
					storeRepositoryToken: () => Effect.void,
					discardWorkspace: () => Effect.void,
					eraseSession: () => Effect.void,
				}),
			),
		)

		const tenantClient = makeTenantClientMemory(() => now)
		const automationClient = makeAutomationClientMemory(() => now)
		const sessionClient = makeSessionClientMemory(() => now)
		const repoClient = makeRepoClientMemory()
		const usageStore = makeUsageStoreMemory()
		const listingStore = TenantListingStore.pipe(Layer.provide(tenantClient.layer))

		const sessionRunnerLayer = SessionRunnerLive.pipe(
			Layer.provide([
				sessionClient.layer,
				tenantClient.layer,
				repoClient.layer,
				SessionEventBusLive,
				usageStore.layer,
				WebhookEventsNoop,
				OutputsUnsaved,
				harnessStub,
			]),
		)
		const executorLayer = AutomationRunExecutorLive.pipe(
			Layer.provide([
				automationClient.layer,
				tenantClient.layer,
				sessionClient.layer,
				sessionRunnerLayer,
				SessionInputsUnresolved,
				SecureRandom.layerWebCrypto,
			]),
		)
		const runnerLayer = McpEventRunnerLive.pipe(Layer.provide([tenantClient.layer, registration]))

		const stores = Layer.mergeAll(
			listingStore,
			makeArtifactStoreMemory().layer,
			makeFileStoreMemory().layer,
			usageStore.layer,
			repoClient.layer,
			sessionClient.layer,
			sessionRunnerLayer,
			automationClient.layer,
			executorLayer,
		)

		const ingressLayer = Layer.effect(
			McpEventIngress,
			makeMcpEventIngress((vaultId, credentialId) =>
				Effect.succeed(`rev-${vaultId}-${credentialId}`),
			),
		).pipe(
			Layer.provide([tenantClient.layer, runnerLayer, stores]),
			Layer.provide(
				Layer.succeed(McpEventDiscovery, () =>
					Effect.succeed({ status: "listed" as const, events: ["record.changed"] }),
				),
			),
			Layer.provide(Layer.succeed(McpEventSigning, (id) => Effect.succeed(signingSecretFor(id)))),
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
			const tenants = yield* TenantClient
			const automations = yield* AutomationClient
			const listing = yield* ListingStore
			const ingress = yield* McpEventIngress
			const runErasure = yield* makeErasureExecutor
			if (ingress === null) {
				throw new Error("Missing McpEventIngress")
			}

			const wsA = WorkspaceId.make("ws_00000000000000000000000a")
			const wsB = WorkspaceId.make("ws_00000000000000000000000b")
			const setupWorkspace = (
				workspaceId: WorkspaceId,
				suffix: "a" | "b",
				tenant: string,
				secretText: string,
			) =>
				Effect.gen(function* () {
					const vaultId = VaultId.make(`vlt_00000000000000000000000${suffix}`)
					const credentialId = CredentialId.make(`vcrd_00000000000000000000000${suffix}`)
					const automationId = AutomationId.make(`auto_00000000000000000000000${suffix}`)
					const subscriptionId = `inb_mcp_erasure_${suffix}`
					const tenantStub = tenants.forTenant(workspaceId)
					yield* tenants.directory.createWorkspace({
						id: workspaceId,
						name: `Workspace ${suffix}`,
						description: "",
						metadata_json: "{}",
					})
					yield* tenantStub.createVault({
						id: vaultId,
						workspace_id: workspaceId,
						display_name: `Vault ${suffix}`,
						metadata_json: EMPTY_RESOURCE_METADATA,
					})
					yield* tenants.directory.registerVaultDirectory(vaultId, workspaceId)
					yield* tenantStub.createCredential({
						id: credentialId,
						workspace_id: workspaceId,
						vault_id: vaultId,
						display_name: `Credential ${suffix}`,
						metadata_json: EMPTY_RESOURCE_METADATA,
						max_credentials: MAX_VAULT_CREDENTIALS,
						auth_json: encodeCredentialAuth({
							type: "static_secret",
							scope: { match: "exact", targets: ["https://mcp.example.com/mcp"] },
							send: { type: "header", name: "Authorization", value: "Bearer {token}" },
						}),
						url_claim: `claim-${suffix}`,
					})
					yield* tenantStub.confirmCredentialStored({
						vault_id: vaultId,
						credential_id: credentialId,
					})
					const autoStub = automations.forAutomation(automationId)
					yield* autoStub.upsertConfig({
						automationId,
						tenantId: workspaceId,
						name: `Automation ${suffix}`,
						status: "active",
						graphJson: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
						maxConcurrency: 10,
						reuseKey: null,
						scheduleCron: null,
					})
					yield* autoStub.patchDetails({
						agent_id: "agent_erasure",
						agent_version: 1,
						environment_id: "env_erasure",
						text: "Record delivery",
					})
					yield* listing.record([
						{
							kind: "automation",
							id: automationId,
							workspace_id: workspaceId,
							created_at: now,
							agent_id: "agent_erasure",
							status: LISTED,
						},
					])
					const created = yield* ingress.create(workspaceId, subscriptionId, {
						automation_id: automationId,
						mcp_server_url: "https://mcp.example.com/mcp",
						credential: { vault_id: vaultId, credential_id: credentialId },
						event: "record.changed",
						arguments: { tenant },
					})
					expect(created).toMatchObject({ id: subscriptionId })
					for (let attempt = 0; attempt < 50; attempt += 1) {
						if ((yield* tenantStub.getMcpEventSubscription(subscriptionId))?.status === "active") {
							break
						}
						yield* Effect.sleep("10 millis")
					}
					expect((yield* tenantStub.getMcpEventSubscription(subscriptionId))?.status).toBe("active")

					const eventId = `evt-${suffix}-1`
					const callback = yield* signedCallback(
						signingSecretFor(subscriptionId),
						subscriptionId,
						eventId,
						{
							eventId,
							name: "record.changed",
							timestamp: DateTime.formatIso(DateTime.makeUnsafe(now)),
							data: { secret: secretText },
							cursor: null,
						},
						now,
					)
					const delivered = yield* ingress.receive(subscriptionId, callback.headers, callback.bytes)
					expect(delivered).toMatchObject({ status: 200 })
					return { vaultId, credentialId, automationId, subscriptionId, eventId }
				})

			const a = yield* setupWorkspace(wsA, "a", "tenant-alpha", "secret-customer-payload-wsA")
			const b = yield* setupWorkspace(wsB, "b", "tenant-beta", "secret-customer-payload-wsB")

			expect(providerCalls).toEqual([
				{ op: "lease", subscriptionId: a.subscriptionId },
				{ op: "lease", subscriptionId: b.subscriptionId },
			])

			const firingIdsA = yield* listing.page(
				{
					kind: "mcp_event_firing",
					workspace_id: wsA,
					include_archived: true,
					agent_id: null,
					order: "asc",
				},
				{ after: undefined, take: 10 },
			)
			expect(firingIdsA.entries).toHaveLength(1)
			const firingIdA = firingIdsA.entries[0]?.id ?? ""

			// Trigger full workspace erasure for wsA
			const jobId = ErasureJobId.make("era_00000000000000000000000a")
			yield* tenants.forTenant(wsA).openErasureJob({
				id: jobId,
				workspace_id: wsA,
				scope_kind: "workspace",
				target_session_id: "",
			})
			const completed = yield* runErasure(wsA, jobId)
			expect(completed?.status).toBe("completed")

			// 1. State is erased in both TenantDO and AutomationDO / AutomationRunDO
			const erasedSubA = yield* tenants.forTenant(wsA).getMcpEventSubscription(a.subscriptionId)
			expect(erasedSubA).toMatchObject({
				status: "erased",
				configuration: null,
				lease: null,
			})
			expect(yield* automations.forAutomation(a.automationId).getConfig()).toBeNull()
			expect(
				yield* automations.forAutomation(a.automationId).listMcpEventFirings(undefined, 500),
			).toEqual([])
			expect(yield* automations.forRun(automationRunId(a.automationId, 1)).getRun()).toBeNull()
			expect(yield* ingress.retrieve(wsA, a.subscriptionId)).toBeNull()
			expect(yield* ingress.revoke(wsA, a.subscriptionId)).toBeNull()

			// 2. Stored subscription and run records are physically scrubbed
			const subJsonA = JSON.stringify(erasedSubA)
			for (const forbidden of [
				"https://mcp.example.com/mcp",
				"https://hooks.example.com",
				"tenant-alpha",
				`remote-${a.subscriptionId}`,
				a.vaultId,
				a.credentialId,
				a.automationId,
				wsA,
				firingIdA,
			]) {
				expect(subJsonA).not.toContain(forbidden)
			}
			const erasedRunDetailsA = yield* automations
				.forRun(automationRunId(a.automationId, 1))
				.getDetails()
			expect(JSON.stringify(erasedRunDetailsA)).not.toContain("secret-customer-payload-wsA")

			// 3. Pending renewal/expiry timers produce ZERO provider egress for wsA
			now += 120_000
			yield* Effect.sleep("50 millis")
			expect(providerCalls.filter((call) => call.subscriptionId === a.subscriptionId)).toEqual([
				{ op: "lease", subscriptionId: a.subscriptionId },
			])

			// 4. Subsequent signed callbacks for wsA are refused (null / 404)
			const postEraseCallback = yield* signedCallback(
				signingSecretFor(a.subscriptionId),
				a.subscriptionId,
				"evt-a-after-erase",
				{
					eventId: "evt-a-after-erase",
					name: "record.changed",
					timestamp: DateTime.formatIso(DateTime.makeUnsafe(now)),
					data: { secret: "should-never-fire" },
					cursor: null,
				},
				now,
			)
			expect(
				yield* ingress.receive(
					a.subscriptionId,
					postEraseCallback.headers,
					postEraseCallback.bytes,
				),
			).toBeNull()
			expect((yield* automations.forAutomation(a.automationId).getDetails()).runs_count).toBe(0)

			// 5. Sibling workspace wsB is completely isolated and continues delivering
			expect(yield* tenants.forTenant(wsB).getMcpEventSubscription(b.subscriptionId)).toMatchObject(
				{
					status: "active",
					configuration: { workspace_id: wsB, automation_id: b.automationId },
				},
			)
			const firingsB = yield* automations
				.forAutomation(b.automationId)
				.listMcpEventFirings(undefined, 500)
			expect(JSON.stringify(firingsB)).toContain("secret-customer-payload-wsB")

			const wsBSecond = yield* signedCallback(
				signingSecretFor(b.subscriptionId),
				b.subscriptionId,
				"evt-b-2",
				{
					eventId: "evt-b-2",
					name: "record.changed",
					timestamp: DateTime.formatIso(DateTime.makeUnsafe(now)),
					data: { secret: "still-working-wsB" },
					cursor: null,
				},
				now,
			)
			expect(
				yield* ingress.receive(b.subscriptionId, wsBSecond.headers, wsBSecond.bytes),
			).toMatchObject({ status: 200 })
			expect((yield* automations.forAutomation(b.automationId).getDetails()).runs_count).toBe(2)
		}).pipe(
			Effect.scoped,
			Effect.ensuring(
				Effect.sync(() => {
					tenantClient.close()
					automationClient.close()
					sessionClient.close()
					repoClient.close()
				}),
			),
			Effect.provide([
				CredentialSecretsLive.pipe(Layer.provideMerge(connectionStub)),
				tenantClient.layer,
				runnerLayer,
				stores,
				harnessStub,
				ingressLayer,
				Digest.layerWebCrypto,
				RuntimeContext.phantom,
			]),
		)
	},
	30_000,
)
