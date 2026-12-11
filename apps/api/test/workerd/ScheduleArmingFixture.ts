import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Domain from "@alchemy.run/domain"
import {
	ArmMcpEventSubscription,
	ArmMcpEventSubscriptionLive,
} from "@checkfu/domain/Automation/ArmMcpEventSubscription.policy"
import { AuthorizeMcpEventDeliveryDecision } from "@checkfu/domain/Automation/AuthorizeMcpEventDelivery.decision"
import { Automation } from "@checkfu/domain/Automation/Automation.aggregate"
import { CreateAutomation } from "@checkfu/domain/Automation/CreateAutomation.command"
import { FireAuthorizedMcpEventDecision } from "@checkfu/domain/Automation/FireAuthorizedMcpEvent.decision"
import { McpEventFiring } from "@checkfu/domain/Automation/McpEventFiring.aggregate"
import { AutomationId } from "@checkfu/domain/Automation/Automation.id"
import { McpEventRegistration } from "@checkfu/domain/Automation/McpEventRegistration.external"
import {
	ConfigureMcpEventSubscription,
	McpEventSubscription,
	RevokeMcpEventSubscription,
} from "@checkfu/domain/Automation/McpEventSubscription.aggregate"
import {
	RunMcpEventSubscription,
	RunMcpEventSubscriptionLive,
} from "@checkfu/domain/Automation/RunMcpEventSubscription.policy"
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
import * as Config from "effect/Config"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { sendMcpEventRpc } from "../../src/Connection/McpEventRpc.ts"
import { makeMcpEventCallbacks } from "../../src/Incoming/McpEventCallbacks.ts"
import { verifyBoundMcpEventCallback } from "../../src/Incoming/VerifyMcpEventCallback.ts"
import { makeMcpEventControl } from "../../src/Incoming/McpEventControl.ts"
import { makeMcpEventRegistration } from "../../src/Incoming/McpEventRegistrationLive.ts"
import { COMPATIBILITY_DATE } from "../../src/Compatibility.ts"
import { PlacedDurableObjects } from "../../src/PlacedDurableObjects.ts"

class Fired extends Domain.Event("Fired") {}
class Fire extends Domain.Command("Fire", {
	input: { counter: Schema.String },
	events: [Fired],
}) {}
class Counter extends Domain.Aggregate("Counter", {
	id: Schema.String,
	state: Schema.Struct({ runs: Schema.Int }),
	initial: { runs: 0 },
	commands: [Fire],
	keyOf: ({ counter }) => counter,
	decide: { Fire: () => [new Fired()] },
	evolve: { Fired: ({ runs }) => ({ runs: runs + 1 }) },
}) {}
class ScheduleArmingModel extends Domain.Model("ScheduleArming", {
	aggregates: [Counter, McpEventSubscription, Vault, Credential, CredentialUrlClaim],
	decisions: [
		AuthorizeMcpEventDeliveryDecision,
		CreateCredentialDecision,
		ConfirmCredentialStoredDecision,
	],
	policies: [ArmMcpEventSubscription, RunMcpEventSubscription],
}) {}

class ScheduleArmingWorkflows extends Domain.Model("ScheduleArmingWorkflows", {
	aggregates: [Automation, McpEventFiring],
	decisions: [FireAuthorizedMcpEventDecision],
}) {}

const subscription_id = "fixture-mcp-event"
const callbackConfiguration = {
	workspace_id: WorkspaceId.make("fixture-workspace"),
	automation_id: AutomationId.make("auto_fixture_mcp"),
	vault_id: VaultId.make("fixture-vault"),
	credential_id: CredentialId.make("fixture-credential"),
	credential_revision: "fixture-authorization",
	address: "https://rpc.example.com/mcp",
	callback_url: "https://callback.example.com/incoming/fixture-mcp-event",
	event: "record.changed",
	arguments_json: '{"record":"fixture"}',
	reconcile_by_subscribe: true,
}

const signingSecret = Redacted.make("whsec_" + btoa("fixture-subscription-signing-key"))

const fixtureRegistration = McpEventRegistration.toLayer(
	Effect.gen(function* () {
		const provider = yield* Config.option(Config.String("OAUTH_PROVIDER_URL"))
		const control = makeMcpEventControl(
			{
				mcpEventRpc: (_vault, _credential, url, request) =>
					Effect.promise((signal) =>
						Option.isNone(provider)
							? Promise.resolve({ status: "refused" as const })
							: sendMcpEventRpc(
									new URL(url),
									request,
									{ headers: [["Authorization", "Bearer fixture-custody"]], valid: () => true },
									signal,
									(input, init) => fetch(new Request(provider.value, new Request(input, init))),
								),
					),
			},
			() => Effect.succeed(Option.isSome(provider)),
		)
		return makeMcpEventRegistration(control, () => Effect.succeed(signingSecret))
	}),
)

const services = Layer.mergeAll(
	ScheduleArmingModel.layer(
		Layer.mergeAll(ArmMcpEventSubscriptionLive, RunMcpEventSubscriptionLive).pipe(
			Layer.provide(fixtureRegistration),
		),
	),
	ScheduleArmingWorkflows.layer(Layer.empty),
).pipe(
	Layer.provide(PlacedDurableObjects),
	Layer.provide(SecureRandom.layerWebCrypto),
	Layer.provideMerge(Digest.layerWebCrypto),
)

export class ScheduleArmingFixture extends Cloudflare.Worker<
	ScheduleArmingFixture,
	Record<never, never>
>()("ScheduleArmingFixture") {}

export default ScheduleArmingFixture.make(
	Effect.map(Config.option(Config.String("OAUTH_PROVIDER_URL")), (provider) => ({
		main: import.meta.url,
		compatibility: { date: COMPATIBILITY_DATE },
		dev: { port: 17_988 },
		...(Option.isNone(provider) ? {} : { env: { OAUTH_PROVIDER_URL: provider.value } }),
	})),
	Effect.gen(function* () {
		const counters = yield* Counter
		const subscriptions = yield* McpEventSubscription
		const automations = yield* Automation
		const vaults = yield* Vault
		const createCredential = yield* CreateCredentialDecision
		const confirmCredential = yield* ConfirmCredentialStoredDecision
		const receive = yield* makeMcpEventCallbacks({
			secrets: () => Effect.succeed([signingSecret]),
			authorization: () => Effect.succeed(callbackConfiguration.credential_revision),
			verify: verifyBoundMcpEventCallback,
		})
		const configureFixtures = Effect.gen(function* () {
			const { vault_id, credential_id, workspace_id, automation_id, address } =
				callbackConfiguration
			yield* vaults.send(new CreateVault({ vault_id, workspace_id, display_name: "Fixture Vault" }))
			yield* createCredential.send(
				new CreateCredential({
					vault_id,
					credential_id,
					display_name: null,
					url_claim: CredentialUrlClaimId.make("fixture-mcp-url-claim"),
					auth: encodeCredentialAuth({
						type: "static_secret",
						scope: { match: "exact", targets: [address] },
						send: { type: "header", name: "Authorization", value: "Bearer {token}" },
					}),
				}),
			)
			yield* confirmCredential.send(new ConfirmCredentialStored({ vault_id, credential_id }))
			yield* automations.send(
				new CreateAutomation({
					automation_id,
					workspace_id,
					name: "Fixture workflow",
					description: null,
					agent_id: "agent_fixture",
					agent_version: 1,
					environment_id: "env_fixture",
					text: "Record the change.",
					schedule: null,
					graph: JSON.stringify({ start: "done", nodes: { done: { type: "end" } } }),
				}),
			)
		})
		const arm = (at: number) =>
			counters.schedule(new Fire({ counter: "counter" }), {
				at: DateTime.makeUnsafe(at),
				commandId: "alarm",
			})
		return {
			fetch: Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				const path = new URL(request.url, "http://fixture.test").pathname
				switch (path) {
					case "/health":
						return HttpServerResponse.empty({ status: 200 })
					case "/invalid":
						return HttpServerResponse.jsonUnsafe({
							rejected: Exit.isFailure(yield* Effect.exit(arm(0))),
						})
					case "/cancel": {
						const outcome = yield* counters.unschedule("counter", "alarm").pipe(
							Effect.as("Cancelled"),
							Effect.catch((error) => Effect.succeed(error._tag)),
						)
						return HttpServerResponse.jsonUnsafe({ outcome })
					}
					case "/arm":
					case "/arm-deferred": {
						const delay = path === "/arm" ? 250 : 20_000
						const at = (yield* Clock.currentTimeMillis) + delay
						yield* arm(at)
						return HttpServerResponse.jsonUnsafe({ at }, { status: 202 })
					}
					case "/count":
						return HttpServerResponse.jsonUnsafe(yield* counters.get("counter"))
					case "/mcp/configure":
						yield* configureFixtures
						yield* subscriptions.send(
							new ConfigureMcpEventSubscription({
								subscription_id,
								configuration: callbackConfiguration,
							}),
						)
						return HttpServerResponse.empty({ status: 202 })
					case "/mcp/callback":
					case "/mcp/callback-lost": {
						const reply = yield* receive(
							subscription_id,
							new Headers(request.headers),
							new Uint8Array(yield* request.arrayBuffer),
						)
						if (reply.status === 200 && path === "/mcp/callback-lost") {
							return yield* Effect.never
						}
						return HttpServerResponse.jsonUnsafe(reply.body, { status: reply.status })
					}
					case "/mcp/run-count": {
						const { runs } = yield* automations.get(callbackConfiguration.automation_id)
						return HttpServerResponse.jsonUnsafe({ runs })
					}
					case "/mcp/revoke":
						yield* subscriptions.send(new RevokeMcpEventSubscription({ subscription_id }))
						return HttpServerResponse.empty({ status: 202 })
					case "/mcp/state": {
						const { status, attempt, cleanup, lease } = yield* subscriptions.get(subscription_id)
						return HttpServerResponse.jsonUnsafe({ status, attempt, cleanup, lease })
					}
					default:
						return HttpServerResponse.empty({ status: 404 })
				}
			}),
		}
	}).pipe(Effect.provide(services)),
)
