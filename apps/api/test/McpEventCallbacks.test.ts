import * as Domain from "@alchemy.run/domain"
import * as InMemory from "@alchemy.run/domain/InMemory"
import { RuntimeContext } from "alchemy/RuntimeContext"
import { AutomationId } from "@checkfu/domain/Automation/Automation.id"
import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import { CreateAutomation } from "@checkfu/domain/Automation/CreateAutomation.command"
import {
	AuthorizeMcpEventDelivery,
	AuthorizeMcpEventDeliveryDecision,
} from "@checkfu/domain/Automation/AuthorizeMcpEventDelivery.decision"
import { FireAuthorizedMcpEventDecision } from "@checkfu/domain/Automation/FireAuthorizedMcpEvent.decision"
import { McpEventFiring } from "@checkfu/domain/Automation/McpEventFiring.aggregate"
import {
	ClaimMcpEventLease,
	ConfigureMcpEventSubscription,
	McpEventSubscription,
	RevokeMcpEventSubscription,
	SettleMcpEventLease,
} from "@checkfu/domain/Automation/McpEventSubscription.aggregate"
import {
	ConfirmCredentialStored,
	ConfirmCredentialStoredDecision,
	CreateCredential,
	CreateCredentialDecision,
	CreateVault,
	Credential,
	CredentialId,
	CredentialUrlClaim,
	CredentialUrlClaimId,
	Vault,
	VaultId,
	encodeCredentialAuth,
} from "@checkfu/domain/Vault"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Base64 from "effect/encoding/Base64"
import * as Digest from "effect/crypto/Digest"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { makeMcpEventCallbacks } from "../src/Incoming/McpEventCallbacks.ts"
import { verifyBoundMcpEventCallback } from "../src/Incoming/VerifyMcpEventCallback.ts"
import { signStandardWebhook } from "../src/Webhooks/WebhookSigning.ts"

class CallbackVaultModel extends Domain.Model("McpCallbackVault", {
	aggregates: [McpEventSubscription, Vault, Credential, CredentialUrlClaim],
	decisions: [
		AuthorizeMcpEventDeliveryDecision,
		CreateCredentialDecision,
		ConfirmCredentialStoredDecision,
	],
}) {}

class CallbackAutomationModel extends Domain.Model("McpCallbackAutomation", {
	aggregates: [Automation, McpEventFiring],
	decisions: [FireAuthorizedMcpEventDecision],
}) {}

it.effect(
	"acknowledges a verified challenge before activation and fires once for the bound event",
	() => {
		const storage = InMemory.make({ manual: true, now: () => 1 })
		return Effect.gen(function* () {
			const automation = yield* Automation
			const subscriptions = yield* McpEventSubscription
			const vaults = yield* Vault
			const credentials = yield* CreateCredentialDecision
			const confirmStorage = yield* ConfirmCredentialStoredDecision
			const subscription_id = "inb_mcp_callback"
			const automation_id = AutomationId.make("auto_mcp_callback")
			const configuration = {
				automation_id,
				workspace_id: WorkspaceId.make("workspace_callbacks"),
				vault_id: VaultId.make("vlt_callbacks"),
				credential_id: CredentialId.make("vcrd_callbacks"),
				event: "record.updated",
				address: "https://tools.example.com/mcp",
				callback_url: "https://hooks.example.com/mcp",
				arguments_json: "{}",
				credential_revision: "revision-one",
				reconcile_by_subscribe: false,
			}
			yield* automation.send(
				new CreateAutomation({
					automation_id,
					workspace_id: configuration.workspace_id,
					name: "Record callbacks",
					description: null,
					agent_id: "agent_callbacks",
					agent_version: 1,
					environment_id: "env_callbacks",
					text: "Record the updated entry.",
					schedule: null,
					graph: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
				}),
			)
			yield* vaults.send(
				new CreateVault({
					vault_id: configuration.vault_id,
					workspace_id: configuration.workspace_id,
					display_name: "Callback account",
				}),
			)
			yield* credentials.send(
				new CreateCredential({
					vault_id: configuration.vault_id,
					credential_id: configuration.credential_id,
					display_name: null,
					url_claim: CredentialUrlClaimId.make("claim-callback"),
					auth: encodeCredentialAuth({
						type: "static_secret",
						scope: { match: "exact", targets: [configuration.address] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					}),
				}),
			)
			yield* confirmStorage.send(
				new ConfirmCredentialStored({
					vault_id: configuration.vault_id,
					credential_id: configuration.credential_id,
				}),
			)
			yield* subscriptions.send(
				new ConfigureMcpEventSubscription({ subscription_id, configuration }),
			)
			yield* subscriptions.send(new ClaimMcpEventLease({ subscription_id, expected_attempt: 0 }))

			const encoder = new TextEncoder()
			const secret = Redacted.make(
				"whsec_" + Base64.encode(encoder.encode("mcp-callback-test-signing-secret-data")),
			)
			let authorization: string | null = configuration.credential_revision
			const verifiedRemoteIds: Array<string | null> = []
			const verificationStarted = yield* Deferred.make<void>()
			const finishVerification = yield* Deferred.make<void>()
			const receive = yield* makeMcpEventCallbacks({
				secrets: (id) => Effect.succeed(id === subscription_id ? [secret] : []),
				authorization: (vaultId, credentialId) =>
					Effect.sync(() => {
						expect([vaultId, credentialId]).toEqual([
							configuration.vault_id,
							configuration.credential_id,
						])
						return authorization
					}),
				verify: (input) => {
					expect(input.expectedEvent).toBe(configuration.event)
					verifiedRemoteIds.push(input.expectedRemoteId)
					const verification = verifyBoundMcpEventCallback(input)
					return input.headers.get("webhook-id") === "delivery-two"
						? Deferred.succeed(verificationStarted, undefined).pipe(
								Effect.andThen(Deferred.await(finishVerification)),
								Effect.andThen(verification),
							)
						: verification
				},
			})
			const event = {
				eventId: "delivery-one",
				name: configuration.event,
				timestamp: "2026-12-11T00:00:00Z",
				data: { record: "updated" },
				cursor: null,
			}
			const callback = Effect.fnUntraced(function* (
				payload: unknown = event,
				webhookId = "delivery-one",
				remoteId = "vendor-subscription",
				valid = true,
			) {
				const body = JSON.stringify(payload)
				const timestampSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000)
				const signature = yield* signStandardWebhook({
					secrets: [Redacted.value(secret)],
					webhookId,
					timestampSeconds,
					payload: body,
				})
				return yield* receive(
					subscription_id,
					new Headers({
						"webhook-id": webhookId,
						"webhook-timestamp": String(timestampSeconds),
						"webhook-signature": valid ? signature : "v1,invalid",
						"x-mcp-subscription-id": remoteId,
					}),
					encoder.encode(body),
				)
			})
			expect(
				yield* callback({ type: "verification", challenge: "remote-challenge" }, "challenge-one"),
			).toEqual({
				status: 200,
				body: { challenge: "remote-challenge" },
			})
			expect(yield* callback()).toMatchObject({ status: 503 })
			expect(yield* callback(event, "delivery-one", "vendor-subscription", false)).toMatchObject({
				status: 401,
			})
			expect(yield* receive(subscription_id, new Headers(), new Uint8Array(65_537))).toMatchObject({
				status: 413,
			})
			expect(verifiedRemoteIds).toEqual([null, null, null])
			expect((yield* automation.get(automation_id)).runs).toBe(0)
			yield* subscriptions.send(
				new SettleMcpEventLease({
					subscription_id,
					attempt: 1,
					lease: { remote_id: "vendor-subscription", refresh_before: 1000 },
				}),
			)
			expect(yield* callback(event, "delivery-one", "foreign-subscription")).toMatchObject({
				status: 401,
			})
			expect(yield* callback(event, "different-signed-id")).toMatchObject({ status: 401 })
			authorization = null
			expect(yield* callback()).toMatchObject({ status: 401 })
			expect((yield* automation.get(automation_id)).runs).toBe(0)
			authorization = configuration.credential_revision
			const first = yield* callback()
			expect(first).toMatchObject({ status: 200, body: { run_id: "arun_auto_mcp_callback_1" } })
			expect(yield* callback()).toEqual(first)
			expect(yield* callback({ ...event, data: { record: "changed" } })).toMatchObject({
				status: 409,
			})
			yield* subscriptions.send(new ClaimMcpEventLease({ subscription_id, expected_attempt: 1 }))
			yield* subscriptions.send(
				new SettleMcpEventLease({
					subscription_id,
					attempt: 2,
					lease: { remote_id: "vendor-subscription", refresh_before: 2000 },
				}),
			)
			expect(yield* callback({ ...event, data: { record: "changed again" } })).toMatchObject({
				status: 409,
			})
			expect(yield* callback()).toEqual(first)
			expect((yield* automation.get(automation_id)).runs).toBe(1)
			authorization = "replaced-credential-revision"
			expect(
				yield* callback({ ...event, eventId: "delivery-replaced" }, "delivery-replaced"),
			).toMatchObject({
				status: 401,
			})
			expect((yield* automation.get(automation_id)).runs).toBe(1)
			authorization = configuration.credential_revision

			const inFlight = yield* Effect.forkScoped(
				callback({ ...event, eventId: "delivery-two" }, "delivery-two"),
			)
			yield* Deferred.await(verificationStarted)
			yield* subscriptions.send(new RevokeMcpEventSubscription({ subscription_id }))
			yield* Deferred.succeed(finishVerification, undefined)
			expect(yield* Fiber.join(inFlight)).toMatchObject({ status: 404 })
			expect(yield* callback()).toMatchObject({ status: 404 })
			expect(verifiedRemoteIds).toEqual([
				null,
				null,
				null,
				...Array.from({ length: 10 }, () => "vendor-subscription"),
			])
			expect((yield* automation.get(automation_id)).runs).toBe(1)
		}).pipe(
			Effect.scoped,
			Effect.provide([
				Layer.mergeAll(
					CallbackVaultModel.layer(Layer.empty),
					CallbackAutomationModel.layer(Layer.empty),
				).pipe(Layer.provide(storage.layer)),
				Digest.layerWebCrypto,
				RuntimeContext.phantom,
			]),
		)
	},
)

it.effect(
	"does not fire when an authorization receipt committed just before revocation is retried after interruption",
	() => {
		const storage = InMemory.make({ manual: true, now: () => 1 })
		return Effect.gen(function* () {
			const automation = yield* Automation
			const subscriptions = yield* McpEventSubscription
			const authorize = yield* AuthorizeMcpEventDeliveryDecision
			const vaults = yield* Vault
			const credentials = yield* CreateCredentialDecision
			const confirmStorage = yield* ConfirmCredentialStoredDecision
			const subscription_id = "inb_mcp_interrupted_auth"
			const automation_id = AutomationId.make("auto_mcp_interrupted")
			const configuration = {
				automation_id,
				workspace_id: WorkspaceId.make("workspace_interrupted"),
				vault_id: VaultId.make("vlt_interrupted"),
				credential_id: CredentialId.make("vcrd_interrupted"),
				event: "record.updated",
				address: "https://tools.example.com/mcp",
				callback_url: "https://hooks.example.com/mcp",
				arguments_json: "{}",
				credential_revision: "revision-one",
				reconcile_by_subscribe: false,
			}
			yield* automation.send(
				new CreateAutomation({
					automation_id,
					workspace_id: configuration.workspace_id,
					name: "Interrupted authorization",
					description: null,
					agent_id: "agent_interrupted",
					agent_version: 1,
					environment_id: "env_interrupted",
					text: "Should not run after revocation.",
					schedule: null,
					graph: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
				}),
			)
			yield* vaults.send(
				new CreateVault({
					vault_id: configuration.vault_id,
					workspace_id: configuration.workspace_id,
					display_name: "Interrupted vault",
				}),
			)
			yield* credentials.send(
				new CreateCredential({
					vault_id: configuration.vault_id,
					credential_id: configuration.credential_id,
					display_name: null,
					url_claim: CredentialUrlClaimId.make("claim-interrupted"),
					auth: encodeCredentialAuth({
						type: "static_secret",
						scope: { match: "exact", targets: [configuration.address] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					}),
				}),
			)
			yield* confirmStorage.send(
				new ConfirmCredentialStored({
					vault_id: configuration.vault_id,
					credential_id: configuration.credential_id,
				}),
			)
			yield* subscriptions.send(
				new ConfigureMcpEventSubscription({ subscription_id, configuration }),
			)
			yield* subscriptions.send(new ClaimMcpEventLease({ subscription_id, expected_attempt: 0 }))
			yield* subscriptions.send(
				new SettleMcpEventLease({
					subscription_id,
					attempt: 1,
					lease: { remote_id: "vendor-sub", refresh_before: 1000 },
				}),
			)

			// 1. Authorization commits in Vaults just before revocation, then process is interrupted before FireAuthorizedMcpEvent.
			const authReceipt = yield* authorize.send(
				new AuthorizeMcpEventDelivery({
					subscription_id,
					vault_id: configuration.vault_id,
					credential_id: configuration.credential_id,
					credential_revision: configuration.credential_revision,
					remote_id: "vendor-sub",
					event: configuration.event,
					event_id: "mcp_event_interrupted",
					delivery_digest: "digest_interrupted",
				}),
			)
			expect(authReceipt.events).toHaveLength(1)

			// 2. Subscription is revoked before the interrupted delivery retries.
			yield* subscriptions.send(new RevokeMcpEventSubscription({ subscription_id }))

			// 3. When the provider retries the signed callback, revocation blocks admission before workflow firing.
			const encoder = new TextEncoder()
			const secret = Redacted.make(
				"whsec_" + Base64.encode(encoder.encode("mcp-interrupted-test-signing-secret-1")),
			)
			const receive = yield* makeMcpEventCallbacks({
				secrets: () => Effect.succeed([secret]),
				authorization: () => Effect.succeed(configuration.credential_revision),
				verify: verifyBoundMcpEventCallback,
			})
			const body = JSON.stringify({
				eventId: "delivery-interrupted",
				name: configuration.event,
				timestamp: "2026-12-11T00:00:00Z",
				data: { record: "interrupted" },
				cursor: null,
			})
			const timestampSeconds = Math.floor((yield* Clock.currentTimeMillis) / 1000)
			const signature = yield* signStandardWebhook({
				secrets: [Redacted.value(secret)],
				webhookId: "delivery-interrupted",
				timestampSeconds,
				payload: body,
			})
			expect(
				yield* receive(
					subscription_id,
					new Headers({
						"webhook-id": "delivery-interrupted",
						"webhook-timestamp": String(timestampSeconds),
						"webhook-signature": signature,
						"x-mcp-subscription-id": "vendor-sub",
					}),
					encoder.encode(body),
				),
			).toMatchObject({ status: 404 })
			expect((yield* automation.get(automation_id)).runs).toBe(0)
		}).pipe(
			Effect.provide([
				Layer.mergeAll(
					CallbackVaultModel.layer(Layer.empty),
					CallbackAutomationModel.layer(Layer.empty),
				).pipe(Layer.provide(storage.layer)),
				Digest.layerWebCrypto,
				RuntimeContext.phantom,
			]),
		)
	},
)
