import { RuntimeContext } from "alchemy/RuntimeContext"
import { AutomationId, SessionInputsUnresolved, automationRunId } from "@checkfu/domain/Automation"
import { EMPTY_RESOURCE_METADATA } from "@checkfu/domain/ResourceMetadata"
import { OutputsUnsaved } from "@checkfu/domain/Session"
import {
	CredentialId,
	MAX_VAULT_CREDENTIALS,
	VaultId,
	encodeCredentialAuth,
} from "@checkfu/domain/Vault"
import { WebhookEventsNoop } from "@checkfu/domain/Webhook"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import { expect, it } from "@effect/vitest"
import * as Clock from "effect/Clock"
import * as Base64 from "effect/encoding/Base64"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { makeMcpEventCallbacks } from "../src/Incoming/McpEventCallbacks.ts"
import { verifyBoundMcpEventCallback } from "../src/Incoming/VerifyMcpEventCallback.ts"
import { makeRepoClientMemory } from "../src/Repo/RepoClientMemory.ts"
import { makeSessionClientMemory } from "../src/Session/SessionClientMemory.ts"
import { SessionEventBusRemoteLive } from "../src/Session/SessionEventBus.ts"
import { SessionRunnerLive } from "../src/Session/SessionRunner.ts"
import { TenantClient } from "../src/Tenant/TenantClient.ts"
import { makeTenantClientMemory } from "../src/Tenant/TenantClientMemory.ts"
import { makeUsageStoreMemory } from "../src/Usage/UsageStore.ts"
import { signStandardWebhook } from "../src/Webhooks/WebhookSigning.ts"
import { AutomationClient } from "../src/Workflow/AutomationClient.ts"
import type { AutomationClientService } from "../src/Workflow/AutomationClient.ts"
import { makeAutomationClientMemory } from "../src/Workflow/AutomationClientMemory.ts"
import { AutomationRunExecutorLive } from "../src/Workflow/AutomationRunExecutor.ts"
import { AutomationRunExecutor } from "../src/Workflow/AutomationRunExecutorService.ts"
import { ADMISSION_KEPT_MS } from "../src/Workflow/AutomationStore.ts"

const makeCallbackTestLayer = (
	now: () => number = () => 1,
	wrapAutomationClient: (client: AutomationClientService) => AutomationClientService = (client) =>
		client,
) => {
	const tenantClient = makeTenantClientMemory(now)
	const automationMemory = makeAutomationClientMemory(now)
	const automationClient = {
		layer: Layer.succeed(AutomationClient, wrapAutomationClient(automationMemory.service)),
		close: automationMemory.close,
	}
	const sessionClient = makeSessionClientMemory(now)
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
	const layer = Layer.mergeAll(
		tenantClient.layer,
		automationClient.layer,
		executorLayer,
		Digest.layerWebCrypto,
		RuntimeContext.phantom,
	)
	const close = () => {
		tenantClient.close()
		automationClient.close()
		sessionClient.close()
		repoClient.close()
	}
	return { layer, close }
}

it.effect(
	"acknowledges a verified challenge before activation and fires once for the bound event",
	() => {
		const env = makeCallbackTestLayer(() => 1)
		return Effect.gen(function* () {
			const automations = yield* AutomationClient
			const tenants = yield* TenantClient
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
			const tenant = tenants.forTenant(configuration.workspace_id)
			const autoStub = automations.forAutomation(automation_id)
			yield* autoStub.upsertConfig({
				automationId: automation_id,
				tenantId: configuration.workspace_id,
				name: "Record callbacks",
				status: "active",
				graphJson: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
				maxConcurrency: 10,
				reuseKey: null,
				scheduleCron: null,
			})
			yield* autoStub.patchDetails({
				agent_id: "agent_callbacks",
				agent_version: 1,
				environment_id: "env_callbacks",
				text: "Record the updated entry.",
			})
			yield* tenant.createVault({
				id: configuration.vault_id,
				workspace_id: configuration.workspace_id,
				display_name: "Callback account",
				metadata_json: EMPTY_RESOURCE_METADATA,
			})
			yield* tenants.directory.registerVaultDirectory(
				configuration.vault_id,
				configuration.workspace_id,
			)
			yield* tenant.createCredential({
				id: configuration.credential_id,
				workspace_id: configuration.workspace_id,
				vault_id: configuration.vault_id,
				display_name: null,
				url_claim: "claim-callback",
				metadata_json: EMPTY_RESOURCE_METADATA,
				max_credentials: MAX_VAULT_CREDENTIALS,
				auth_json: encodeCredentialAuth({
					type: "static_secret",
					scope: { match: "exact", targets: [configuration.address] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				}),
			})
			yield* tenant.confirmCredentialStored({
				vault_id: configuration.vault_id,
				credential_id: configuration.credential_id,
			})
			yield* tenant.configureMcpEventSubscription({ id: subscription_id, configuration })
			yield* tenants.directory.registerMcpEventSubscriptionDirectory(
				subscription_id,
				configuration.workspace_id,
			)
			yield* tenant.claimMcpEventLease({ id: subscription_id, expected_attempt: 0 })

			const encoder = new TextEncoder()
			const secret = Redacted.make(
				"whsec_" + Base64.encode(encoder.encode("mcp-callback-test-signing-secret-data")),
			)
			let authorization: string | null = configuration.credential_revision
			const verifiedRemoteIds: Array<string | null> = []
			const verificationStarted = yield* Deferred.make<void>()
			const finishVerification = yield* Deferred.make<void>()
			const executor = yield* AutomationRunExecutor
			let refusal: "at_capacity" | "starting" | undefined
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
			}).pipe(
				Effect.provideService(AutomationRunExecutor, {
					...executor,
					fireMcpEvent: (input) =>
						refusal === undefined
							? executor.fireMcpEvent(input)
							: Effect.succeed({ status: refusal, retry_at_ms: 5001 }),
				}),
			)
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
			expect((yield* autoStub.getDetails()).runs_count).toBe(0)
			yield* tenant.settleMcpEventLease({
				id: subscription_id,
				attempt: 1,
				lease: { remote_id: "vendor-subscription", refresh_before: 1000 },
			})
			expect(yield* callback(event, "delivery-one", "foreign-subscription")).toMatchObject({
				status: 401,
			})
			expect(yield* callback(event, "different-signed-id")).toMatchObject({ status: 401 })
			authorization = null
			expect(yield* callback()).toMatchObject({ status: 401 })
			expect((yield* autoStub.getDetails()).runs_count).toBe(0)
			authorization = configuration.credential_revision
			const first = yield* callback()
			expect(first).toMatchObject({
				status: 200,
				body: { run_id: automationRunId(automation_id, 1) },
			})
			expect(yield* callback()).toEqual(first)
			expect(yield* callback({ ...event, data: { record: "changed" } })).toMatchObject({
				status: 409,
			})
			yield* tenant.claimMcpEventLease({ id: subscription_id, expected_attempt: 1 })
			yield* tenant.settleMcpEventLease({
				id: subscription_id,
				attempt: 2,
				lease: { remote_id: "vendor-subscription", refresh_before: 2000 },
			})
			expect(yield* callback({ ...event, data: { record: "changed again" } })).toMatchObject({
				status: 409,
			})
			expect(yield* callback()).toEqual(first)
			expect((yield* autoStub.getDetails()).runs_count).toBe(1)
			for (const [status, error] of [
				["at_capacity", "This automation has too many unfinished runs."],
				["starting", "The run for this event is still starting."],
			] as const) {
				refusal = status
				expect(yield* callback()).toEqual({ status: 429, body: { error }, retry_at: 5001 })
			}
			refusal = undefined
			authorization = "replaced-credential-revision"
			expect(
				yield* callback({ ...event, eventId: "delivery-replaced" }, "delivery-replaced"),
			).toMatchObject({
				status: 401,
			})
			expect((yield* autoStub.getDetails()).runs_count).toBe(1)
			authorization = configuration.credential_revision

			const inFlight = yield* Effect.forkScoped(
				callback({ ...event, eventId: "delivery-two" }, "delivery-two"),
			)
			yield* Deferred.await(verificationStarted)
			yield* tenant.revokeMcpEventSubscription(subscription_id)
			yield* Deferred.succeed(finishVerification, undefined)
			expect(yield* Fiber.join(inFlight)).toMatchObject({ status: 404 })
			expect(yield* callback()).toMatchObject({ status: 404 })
			expect(verifiedRemoteIds).toEqual([
				null,
				null,
				null,
				...Array.from({ length: 12 }, () => "vendor-subscription"),
			])
			expect((yield* autoStub.getDetails()).runs_count).toBe(1)
		}).pipe(Effect.scoped, Effect.ensuring(Effect.sync(env.close)), Effect.provide(env.layer))
	},
)

it.effect(
	"does not fire when an authorization receipt committed just before revocation is retried after interruption",
	() => {
		const env = makeCallbackTestLayer(() => 1)
		return Effect.gen(function* () {
			const automations = yield* AutomationClient
			const tenants = yield* TenantClient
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
			const tenant = tenants.forTenant(configuration.workspace_id)
			const autoStub = automations.forAutomation(automation_id)
			yield* autoStub.upsertConfig({
				automationId: automation_id,
				tenantId: configuration.workspace_id,
				name: "Interrupted authorization",
				status: "active",
				graphJson: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
				maxConcurrency: 10,
				reuseKey: null,
				scheduleCron: null,
			})
			yield* autoStub.patchDetails({
				agent_id: "agent_interrupted",
				agent_version: 1,
				environment_id: "env_interrupted",
				text: "Should not run after revocation.",
			})
			yield* tenant.createVault({
				id: configuration.vault_id,
				workspace_id: configuration.workspace_id,
				display_name: "Interrupted vault",
				metadata_json: EMPTY_RESOURCE_METADATA,
			})
			yield* tenants.directory.registerVaultDirectory(
				configuration.vault_id,
				configuration.workspace_id,
			)
			yield* tenant.createCredential({
				id: configuration.credential_id,
				workspace_id: configuration.workspace_id,
				vault_id: configuration.vault_id,
				display_name: null,
				url_claim: "claim-interrupted",
				metadata_json: EMPTY_RESOURCE_METADATA,
				max_credentials: MAX_VAULT_CREDENTIALS,
				auth_json: encodeCredentialAuth({
					type: "static_secret",
					scope: { match: "exact", targets: [configuration.address] },
					send: { type: "header", name: "Authorization", value: "Bearer {token}" },
				}),
			})
			yield* tenant.confirmCredentialStored({
				vault_id: configuration.vault_id,
				credential_id: configuration.credential_id,
			})
			yield* tenant.configureMcpEventSubscription({ id: subscription_id, configuration })
			yield* tenants.directory.registerMcpEventSubscriptionDirectory(
				subscription_id,
				configuration.workspace_id,
			)
			yield* tenant.claimMcpEventLease({ id: subscription_id, expected_attempt: 0 })
			yield* tenant.settleMcpEventLease({
				id: subscription_id,
				attempt: 1,
				lease: { remote_id: "vendor-sub", refresh_before: 1000 },
			})

			// 1. Authorization commits in TenantDO just before revocation, then process is interrupted before firing.
			const authReceipt = yield* tenant.authorizeMcpEventDelivery({
				subscription_id,
				vault_id: configuration.vault_id,
				credential_id: configuration.credential_id,
				credential_revision: configuration.credential_revision,
				remote_id: "vendor-sub",
				event: configuration.event,
				event_id: "mcp_event_interrupted",
				delivery_digest: "digest_interrupted",
			})
			expect(authReceipt.status).toBe("authorized")

			// 2. Subscription is revoked before the interrupted delivery retries.
			yield* tenant.revokeMcpEventSubscription(subscription_id)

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
			expect((yield* autoStub.getDetails()).runs_count).toBe(0)
		}).pipe(Effect.ensuring(Effect.sync(env.close)), Effect.provide(env.layer))
	},
)

const firedEvent = Effect.fnUntraced(function* () {
	const automation_id = AutomationId.make("auto_mcp_copies")
	const workspace_id = WorkspaceId.make("workspace_copies")
	const automation = (yield* AutomationClient).forAutomation(automation_id)
	const setStatus = (status: "active" | "paused" | "archived") =>
		automation.upsertConfig({
			automationId: automation_id,
			tenantId: workspace_id,
			name: "Record callbacks",
			status,
			graphJson: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
			maxConcurrency: 10,
			reuseKey: null,
			scheduleCron: null,
		})
	yield* setStatus("active")
	const subscription_id = "inb_mcp_copies"
	const tenant = (yield* TenantClient).forTenant(workspace_id)
	yield* tenant.configureMcpEventSubscription({
		id: subscription_id,
		configuration: {
			automation_id,
			workspace_id,
			vault_id: VaultId.make("vlt_copies"),
			credential_id: CredentialId.make("vcrd_copies"),
			event: "record.updated",
			address: "https://tools.example.com/mcp",
			callback_url: "https://hooks.example.com/mcp",
			arguments_json: "{}",
			credential_revision: "revision-one",
			reconcile_by_subscribe: false,
		},
	})
	const executor = yield* AutomationRunExecutor
	return {
		automation,
		setStatus,
		revoke: tenant.revokeMcpEventSubscription(subscription_id),
		fire: executor.fireMcpEvent({
			receipt_id: "mcp_event_copied",
			subscription_id,
			automation_id,
			workspace_id,
			delivery_digest: "digest",
			delivery: { source: "mcp", event: "record.updated", body: "{}" },
		}),
	}
})

it.live("starts one run for two copies of an event that arrive at once", () => {
	const env = makeCallbackTestLayer(Date.now, (client) => ({
		...client,
		forRun: (id) => {
			const run = client.forRun(id)
			return {
				...run,
				initRun: (input) => Effect.andThen(Effect.sleep("50 millis"), run.initRun(input)),
			}
		},
	}))
	return Effect.gen(function* () {
		const { automation, fire } = yield* firedEvent()
		const [first, copy] = yield* Effect.all([fire, fire], { concurrency: "unbounded" })
		expect(first.status).toBe("fired")
		expect(copy).toEqual(first)
		expect((yield* automation.getDetails()).runs_count).toBe(1)
		expect(yield* automation.getMcpEventFiring("mcp_event_copied")).toMatchObject({
			payload_json: "{}",
		})
	}).pipe(Effect.ensuring(Effect.sync(env.close)), Effect.provide(env.layer))
})

it.live("starts no run for a copy whose subscription was revoked while it waited", () => {
	const started = Deferred.makeUnsafe<void>()
	const waiting = Deferred.makeUnsafe<void>()
	const lost = Deferred.makeUnsafe<void>()
	const env = makeCallbackTestLayer(Date.now, (client) => ({
		...client,
		forRun: (id) => {
			const run = client.forRun(id)
			return {
				...run,
				getRun: () => Effect.tap(run.getRun(), () => Deferred.succeed(waiting, undefined)),
				initRun: (input) =>
					Effect.gen(function* () {
						if (yield* Deferred.isDone(lost)) {
							return yield* run.initRun(input)
						}
						yield* Deferred.succeed(started, undefined)
						yield* Deferred.await(lost)
						return yield* Effect.die(new Error("The run object was reset"))
					}),
			}
		},
	}))
	return Effect.gen(function* () {
		const { automation, fire, revoke } = yield* firedEvent()
		const failing = yield* Effect.forkChild(Effect.exit(fire))
		yield* Deferred.await(started)
		const copy = yield* Effect.forkChild(fire)
		yield* Deferred.await(waiting)
		yield* revoke
		yield* Deferred.succeed(lost, undefined)
		expect((yield* Fiber.join(failing))._tag).toBe("Failure")
		expect(yield* Fiber.join(copy)).toEqual({ status: "not_found" })
		expect(yield* automation.listMcpEventFirings("inb_mcp_copies", 500)).toEqual([])
	}).pipe(Effect.ensuring(Effect.sync(env.close)), Effect.provide(env.layer))
})

it.live("answers a copy that arrives after its run's slot was deleted with that run", () => {
	let ahead = 0
	const env = makeCallbackTestLayer(() => Date.now() + ahead)
	return Effect.gen(function* () {
		const { automation, fire } = yield* firedEvent()
		const first = yield* fire
		expect(first).toEqual({ status: "fired", run_id: "arun_auto_mcp_copies_1" })
		yield* automation.releaseRun("arun_auto_mcp_copies_1", "completed")
		ahead = ADMISSION_KEPT_MS + 60_000
		// the next admission deletes the slots of ended runs that old
		expect(yield* automation.admitRun({ slotId: "later" })).toMatchObject({ admitted: true })
		expect(yield* automation.runOfSlot("mcp_event_copied")).toBeNull()
		expect(yield* fire).toEqual(first)
		expect((yield* automation.getDetails()).runs_count).toBe(2)
	}).pipe(Effect.ensuring(Effect.sync(env.close)), Effect.provide(env.layer))
})

it.live(
	"finds the run of an event whose firing was not recorded, also once the automation is stopped",
	() => {
		let lost = false
		const env = makeCallbackTestLayer(Date.now, (client) => ({
			...client,
			forAutomation: (id) => {
				const automation = client.forAutomation(id)
				return {
					...automation,
					recordMcpEventFiring: (input) =>
						Effect.suspend(() => {
							if (lost) {
								return automation.recordMcpEventFiring(input)
							}
							lost = true
							return Effect.die(new Error("The object was reset"))
						}),
				}
			},
		}))
		return Effect.gen(function* () {
			const { automation, fire, setStatus } = yield* firedEvent()
			yield* setStatus("paused")
			expect(yield* fire).toEqual({ status: "conflict" })
			yield* setStatus("active")
			expect((yield* Effect.exit(fire))._tag).toBe("Failure")
			for (const status of ["active", "paused", "archived"] as const) {
				yield* setStatus(status)
				expect(yield* fire).toMatchObject({ status: "fired", run_id: "arun_auto_mcp_copies_1" })
			}
			expect((yield* automation.getDetails()).runs_count).toBe(1)
		}).pipe(Effect.ensuring(Effect.sync(env.close)), Effect.provide(env.layer))
	},
)
