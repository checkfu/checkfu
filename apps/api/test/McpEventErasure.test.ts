import * as InMemory from "@alchemy.run/domain/InMemory"
import * as Model from "@alchemy.run/domain/Model"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { ApiKeys, ApiKeysHandlersLive } from "@checkfu/domain/ApiKeys.model"
import { ArtifactBytesKept } from "@checkfu/domain/Artifact"
import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import { AutomationId } from "@checkfu/domain/Automation/Automation.id"
import { CreateAutomation } from "@checkfu/domain/Automation/CreateAutomation.command"
import { McpEventFiring } from "@checkfu/domain/Automation/McpEventFiring.aggregate"
import { McpEventRegistration } from "@checkfu/domain/Automation/McpEventRegistration.external"
import { McpEventSubscription } from "@checkfu/domain/Automation/McpEventSubscription.aggregate"
import { SessionInputsUnresolved } from "@checkfu/domain/Automation/SessionInputs.external"
import { Budgets, BudgetsHandlersLive } from "@checkfu/domain/Budgets.model"
import { Checkfu, CheckfuHandlersLive } from "@checkfu/domain/Checkfu.model"
import { ErasureJob, ErasureJobId, OpenErasureJob } from "@checkfu/domain/Erasure"
import { Erasure, ErasureHandlersLive } from "@checkfu/domain/Erasure.model"
import { FileBytesKept } from "@checkfu/domain/File"
import { makeListingStoreMemory } from "@checkfu/domain/Listing"
import { Harness } from "@checkfu/domain/Session/Harness.external"
import { OutputsUnsaved } from "@checkfu/domain/Session/OutputsSaver.external"
import {
	ConfirmCredentialStored,
	ConfirmCredentialStoredDecision,
	CreateCredential,
	CreateCredentialDecision,
	CreateVault,
	CredentialId,
	CredentialUrlClaimId,
	Vault,
	VaultId,
	encodeCredentialAuth,
} from "@checkfu/domain/Vault"
import { Vaults, VaultsHandlersLive } from "@checkfu/domain/Vaults.model"
import { WebhookEventsNoop } from "@checkfu/domain/Webhook"
import { Webhooks, WebhooksHandlersLive } from "@checkfu/domain/Webhooks.model"
import { CreateWorkspace, Workspace } from "@checkfu/domain/Workspaces"
import { Workspaces, WorkspacesHandlersLive } from "@checkfu/domain/Workspaces.model"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as ConfigProvider from "effect/ConfigProvider"
import * as DateTime from "effect/DateTime"
import * as Digest from "effect/crypto/Digest"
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
import { McpEventSigning } from "../src/Incoming/McpEventSigning.ts"
import { makeUsageStoreMemory } from "../src/Usage/UsageStore.ts"
import { signStandardWebhook } from "../src/Webhooks/WebhookSigning.ts"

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
		const storage = InMemory.make({ now: () => now })
		const listing = makeListingStoreMemory()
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

		let vaultInternals: Model.Internals["Service"] | undefined
		let checkfuInternals: Model.Internals["Service"] | undefined

		const vaultsModel = Vaults.layer(
			VaultsHandlersLive.pipe(Layer.provide([listing.layer, WebhookEventsNoop, registration])),
		).pipe(
			Layer.provideMerge(CredentialSecretsLive),
			Layer.provideMerge(connectionStub),
			Layer.provide(storage.layer),
		)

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

		const checkfuModel = Checkfu.layer(
			CheckfuHandlersLive.pipe(
				Layer.provide([
					listing.layer,
					ArtifactBytesKept,
					FileBytesKept,
					OutputsUnsaved,
					WebhookEventsNoop,
					harnessStub,
					SessionInputsUnresolved,
				]),
			),
		).pipe(Layer.provide(storage.layer))

		const otherModels = Layer.mergeAll(
			Workspaces.layer(WorkspacesHandlersLive.pipe(Layer.provide(listing.layer))),
			Erasure.layer(ErasureHandlersLive.pipe(Layer.provide(listing.layer))),
			Webhooks.layer(WebhooksHandlersLive.pipe(Layer.provide(listing.layer))),
			Budgets.layer(BudgetsHandlersLive.pipe(Layer.provide(listing.layer))),
			ApiKeys.layer(ApiKeysHandlersLive.pipe(Layer.provide(listing.layer))),
		).pipe(Layer.provide(storage.layer))

		const captureInternals = Layer.mergeAll(
			Layer.effectDiscard(
				Effect.map(Model.Internals, (found) => {
					vaultInternals = found
				}),
			).pipe(Layer.provide(vaultsModel)),
			Layer.effectDiscard(
				Effect.map(Model.Internals, (found) => {
					checkfuInternals = found
				}),
			).pipe(Layer.provide(checkfuModel)),
		)

		const stores = Layer.mergeAll(
			listing.layer,
			makeArtifactStoreMemory().layer,
			makeFileStoreMemory().layer,
			makeUsageStoreMemory().layer,
		)

		const ingressLayer = Layer.effect(
			McpEventIngress,
			makeMcpEventIngress((vaultId, credentialId) =>
				Effect.succeed(`rev-${vaultId}-${credentialId}`),
			),
		).pipe(
			Layer.provide([vaultsModel, checkfuModel, listing.layer]),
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
			const workspaces = yield* Workspace
			const erasureJobs = yield* ErasureJob
			const vaults = yield* Vault
			const createCredential = yield* CreateCredentialDecision
			const confirmStored = yield* ConfirmCredentialStoredDecision
			const automations = yield* Automation
			const subscriptions = yield* McpEventSubscription
			const firings = yield* McpEventFiring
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
					yield* workspaces.send(
						new CreateWorkspace({
							workspace_id: workspaceId,
							name: `Workspace ${suffix}`,
							description: "",
						}),
					)
					yield* vaults.send(
						new CreateVault({
							vault_id: vaultId,
							workspace_id: workspaceId,
							display_name: `Vault ${suffix}`,
						}),
					)
					yield* createCredential.send(
						new CreateCredential({
							vault_id: vaultId,
							credential_id: credentialId,
							display_name: `Credential ${suffix}`,
							auth: encodeCredentialAuth({
								type: "static_secret",
								scope: { match: "exact", targets: ["https://mcp.example.com/mcp"] },
								send: { type: "header", name: "Authorization", value: "Bearer {token}" },
							}),
							url_claim: CredentialUrlClaimId.make(`claim-${suffix}`),
						}),
					)
					yield* confirmStored.send(
						new ConfirmCredentialStored({ vault_id: vaultId, credential_id: credentialId }),
					)
					yield* automations.send(
						new CreateAutomation({
							automation_id: automationId,
							workspace_id: workspaceId,
							name: `Automation ${suffix}`,
							description: null,
							agent_id: "agent_erasure",
							agent_version: 1,
							environment_id: "env_erasure",
							text: "Record delivery",
							schedule: null,
							graph: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
						}),
					)
					const created = yield* ingress.create(workspaceId, subscriptionId, {
						automation_id: automationId,
						mcp_server_url: "https://mcp.example.com/mcp",
						credential: { vault_id: vaultId, credential_id: credentialId },
						event: "record.changed",
						arguments: { tenant },
					})
					expect(created).toMatchObject({ id: subscriptionId })
					for (let attempt = 0; attempt < 50; attempt += 1) {
						yield* storage.control.drain
						if ((yield* subscriptions.get(subscriptionId)).status === "active") {
							break
						}
						yield* Effect.sleep("10 millis")
					}
					expect((yield* subscriptions.get(subscriptionId)).status).toBe("active")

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
					yield* storage.control.drain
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
			yield* erasureJobs.send(
				new OpenErasureJob({
					erasure_job_id: jobId,
					workspace_id: wsA,
					scope_kind: "workspace",
					target_session_id: "",
				}),
			)
			const completed = yield* runErasure(jobId)
			expect(completed.status).toBe("completed")
			yield* storage.control.drain

			// 1. State is erased in both Vaults and Checkfu
			expect(yield* subscriptions.get(a.subscriptionId)).toMatchObject({
				status: "erased",
				configuration: null,
				lease: null,
			})
			expect(yield* firings.get(firingIdA)).toEqual({ erased: true, receipt: null })
			expect(yield* ingress.retrieve(wsA, a.subscriptionId)).toBeNull()
			expect(yield* ingress.revoke(wsA, a.subscriptionId)).toBeNull()

			const readEvents = (
				internals: Model.Internals["Service"] | undefined,
				aggregate: string,
				id: string,
			) => {
				const reader = internals?.aggregates.get(aggregate)?.events
				if (reader === undefined) {
					return Effect.die(new Error(`Missing aggregate internals for ${aggregate}`))
				}
				return reader(id)
			}

			// 2. Stored event journals are physically redacted
			const subEventsA = yield* readEvents(vaultInternals, "McpEventSubscription", a.subscriptionId)
			const subJsonA = JSON.stringify(subEventsA)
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

			const firingEventsA = yield* readEvents(checkfuInternals, "McpEventFiring", firingIdA)
			const firingJsonA = JSON.stringify(firingEventsA)
			expect(firingJsonA).not.toContain(a.automationId)
			expect(firingJsonA).not.toContain(wsA)

			const autoEventsA = yield* readEvents(checkfuInternals, "Automation", a.automationId)
			expect(JSON.stringify(autoEventsA)).not.toContain("secret-customer-payload-wsA")

			// 3. Pending renewal/expiry timers produce ZERO provider egress for wsA
			now += 120_000
			yield* storage.control.drain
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
			expect((yield* automations.get(a.automationId)).runs).toBe(1)

			// 5. Sibling workspace wsB is completely isolated and continues delivering
			expect(yield* subscriptions.get(b.subscriptionId)).toMatchObject({
				status: "active",
				configuration: { workspace_id: wsB, automation_id: b.automationId },
			})
			const autoEventsB = yield* readEvents(checkfuInternals, "Automation", b.automationId)
			expect(JSON.stringify(autoEventsB)).toContain("secret-customer-payload-wsB")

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
			expect((yield* automations.get(b.automationId)).runs).toBe(2)
		}).pipe(
			Effect.provide([
				vaultsModel,
				checkfuModel,
				otherModels,
				captureInternals,
				stores,
				ingressLayer,
				Digest.layerWebCrypto,
				RuntimeContext.phantom,
			]),
		)
	},
	30_000,
)
