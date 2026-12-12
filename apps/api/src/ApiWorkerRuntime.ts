import {
	CloudflareDecisionGatewayLive,
	ConnectionExecutorLive,
	CustomToolFaultsLive,
	ModelImageSupportLive,
	OpenApiImporterLive,
	BrowserSourceLive,
	PreviewSourceLive,
	RunnerWorkLive,
	SessionWorkspacesLive,
	SkillReaderLive,
} from "./Harness/SessionHostClient.ts"
import { MachineCredentialAccess } from "./MachineCredentialAccess.ts"
import { SessionId as DomainSessionId } from "@checkfu/domain/Session"
import { ModelPricingSnapshot } from "@checkfu/sdk/ModelUsageLedger"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import { TRACE_SAMPLING_RATE } from "./Compatibility.ts"
import { MetricsLive } from "./Metrics.ts"
import {
	CredentialSecretsLive,
	credentialAccessInVault,
	requireCredentialReconnect,
} from "./Connection/CredentialCustody.ts"
import { ProviderCredentialRegistry } from "./Connection/ProviderCredentialRegistry.ts"
import { VaultCustodySettlerLive } from "./Connection/VaultCustodySettler.ts"
import { InboundObjectsLive } from "./Incoming/InboundObjects.ts"
import { InboundChannelsLive } from "./Incoming/InboundChannels.ts"
import { InboundChannelVaultLive } from "./Incoming/InboundChannelVault.ts"
import { InboundSecretsLive } from "./Incoming/InboundSecrets.ts"
import { InboundSubscriptionLive } from "./Incoming/InboundSubscription.ts"
import { McpEventRegistrationLive } from "./Incoming/McpEventRegistrationLive.ts"
import { McpEventRunnerLive } from "./Incoming/McpEventRunner.ts"
import { McpEventSigningLive } from "./Incoming/McpEventSigning.ts"
import { McpEventIngressLive } from "./Incoming/McpEventIngress.ts"
import { McpEventDiscoveryLive } from "./Incoming/McpEventDiscovery.ts"
import type { ApiWorker } from "./Api.ts"
import { makeApiWorkerCalls } from "./ApiWorkerCalls.ts"
import { makeWorkBodies } from "./SelfHosted/WorkBodies.ts"
import { OwnerOAuthApi } from "./Connection/OwnerOAuthApi.ts"
import { OutputsSaverLive } from "./Files/OutputsSaverLive.ts"
import { SessionInputsLive } from "./Http/SessionInputs.ts"
import { SystemOneJudgmentLive } from "./Judgment/SystemOne.ts"
import { AutomationDOLive, AutomationScheduleDriver } from "./Workflow/Automation.do.ts"
import { AutomationRunDOLive, AutomationRunDriver } from "./Workflow/AutomationRun.do.ts"
import { AutomationClientLive } from "./Workflow/AutomationClient.ts"
import { AutomationRunExecutorLive } from "./Workflow/AutomationRunExecutor.ts"
import { AutomationRunExecutor } from "./Workflow/AutomationRunExecutorService.ts"
import { fireScheduleTick } from "./Workflow/AutomationScheduleFiring.ts"
import type { AutomationRunExecutorService } from "./Workflow/AutomationRunExecutorService.ts"
import { AutomationModelLive } from "./Workflow/AutomationModel.ts"
import { AutomationHttpLive } from "./Workflow/AutomationHttp.ts"
import { AutomationCatalogPollLive } from "./Workflow/AutomationCatalogPoll.ts"
import {
	WorkflowOutputObjectsLive,
	WorkflowOutputsR2,
} from "./Workflow/WorkflowOutputObjects.do.ts"
import { AutomationResourcesLive } from "./Workflow/AutomationResources.ts"
import { AutomationCodeLive } from "./Workflow/AutomationCode.ts"
import { AutomationToolCatalogLive, AutomationToolLive } from "./Workflow/AutomationTool.ts"
import { ArtifactBytesLive } from "./Artifacts/ArtifactBytesLive.ts"
import { ArtifactObjectsLive, ArtifactStoreR2 } from "./Artifacts/ArtifactObjects.do.ts"
import { FileBytesLive } from "./Files/FileBytesLive.ts"
import { FileObjectsLive, FileStoreR2 } from "./Files/FileObjects.do.ts"
import { RepoClientLive } from "./Repo/RepoClient.ts"
import {
	SessionDOLive,
	SessionDeletionDriver,
	SessionRecoveryDriver,
} from "./Session/Session.do.ts"
import { SessionClient, SessionClientLive } from "./Session/SessionClient.ts"
import { SessionEventBusLive } from "./Session/SessionEventBus.ts"
import { SessionRunner, SessionRunnerLive } from "./Session/SessionRunner.ts"
import type { SessionRunnerService } from "./Session/SessionRunner.ts"
import { TenantClient, TenantClientLive } from "./Tenant/TenantClient.ts"
import { SessionWorkspaces } from "./Workspace/SessionWorkspaces.ts"
import {
	TenantAuditStore,
	TenantListingStore,
	TenantUsageStore,
} from "./Tenant/TenantDataStores.ts"
import {
	getSettlementBudgetTargets,
	recordSpendAgainstWorkspaceBudgets,
} from "./Usage/UsageStore.ts"
import { ApiTracerDisabledWhen, makeApiHandler } from "./Http/Router.ts"
import { previewOpenApiToolset } from "./Http/OpenApiTools.ts"
import { SessionHarnessLive } from "./Harness/SessionHarness.ts"
import { TurnExecutorLive } from "./Harness/TurnExecutor.ts"
import { SessionHostWorker } from "./Harness/SessionHost.ts"
import { PlacedObjectHost } from "./PlacedDurableObjects.ts"
import { readRetainedWebhookRows } from "./Webhooks/RetainedWebhookSql.ts"
import { makeWebhookDeliveryStoreObjects } from "./Webhooks/WebhookDeliverer.ts"
import { WebhookEventsLive } from "./Webhooks/WebhookEventsLive.ts"
import { WebhookFanoutContinuationObjects } from "./Webhooks/WebhookFanout.ts"
import { WebhookSigningMasterKeyLive } from "./Webhooks/WebhookSigning.ts"

const decodeUsagePricing = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelPricingSnapshot), {
	onExcessProperty: "error",
})

const ArtifactStoreLive = ArtifactStoreR2.pipe(
	Layer.provide(ArtifactObjectsLive),
	Layer.provide([Cloudflare.R2.ReadBucketBinding, Cloudflare.R2.ReadWriteBucketBinding]),
)

const FileStoreLive = FileStoreR2.pipe(
	Layer.provide(FileObjectsLive),
	Layer.provide([Cloudflare.R2.ReadBucketBinding, Cloudflare.R2.ReadWriteBucketBinding]),
)

const ProviderCredentialRegistryLive = Layer.effect(
	ProviderCredentialRegistry,
	Cloudflare.Workers.bindWorker(SessionHostWorker),
)

const ListingLive = TenantListingStore.pipe(Layer.provide(TenantClientLive))
const UsageStoreLive = TenantUsageStore.pipe(Layer.provide(TenantClientLive))
const AuditStoreLive = TenantAuditStore.pipe(Layer.provide(TenantClientLive))

const WebhookMasterKeyLive = WebhookSigningMasterKeyLive

const WebhookDeliveriesLive = makeWebhookDeliveryStoreObjects(
	Effect.map(Effect.serviceOption(Cloudflare.DurableObjectState), (native) =>
		Option.getOrUndefined(
			Option.map(native, (state) => () => readRetainedWebhookRows(state.raw.storage.sql)),
		),
	),
).pipe(
	Layer.provide(TenantClientLive),
	Layer.provide(WebhookMasterKeyLive),
	Layer.provide(Mac.layerWebCrypto),
	Layer.provide(PlacedObjectHost),
)

const WebhookFanoutRuntimeLive = WebhookFanoutContinuationObjects.pipe(
	Layer.provide(TenantClientLive),
	Layer.provide(WebhookDeliveriesLive),
	Layer.provide(Digest.layerWebCrypto),
	Layer.provide(PlacedObjectHost),
)

const WebhookEventsRuntimeLive = WebhookEventsLive.pipe(
	Layer.provide(TenantClientLive),
	Layer.provide(WebhookDeliveriesLive),
	Layer.provide(WebhookFanoutRuntimeLive),
	Layer.provide(Digest.layerWebCrypto),
)

const McpSigningLive = McpEventSigningLive.pipe(
	Layer.provide(WebhookMasterKeyLive),
	Layer.provide(Mac.layerWebCrypto),
)

const VaultCustodyRuntimeLive = VaultCustodySettlerLive.pipe(Layer.provide(ConnectionExecutorLive))

const McpEventRunnerRuntimeLive = McpEventRunnerLive.pipe(
	Layer.provide([
		TenantClientLive,
		McpEventRegistrationLive.pipe(Layer.provide([TenantClientLive, McpSigningLive])),
	]),
)

const WorkflowOutputsLive = WorkflowOutputsR2.pipe(
	Layer.provide(WorkflowOutputObjectsLive),
	Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
)

const WorkflowCodeLive = AutomationCodeLive.pipe(Layer.provide(TenantClientLive))

let recoveryRunner: SessionRunnerService | undefined
let automationRunDriverExecutor: AutomationRunExecutorService | undefined

const SessionRecoveryDriverLive = Layer.succeed(SessionRecoveryDriver, {
	recoverSession: (sessionId, workspaceId) =>
		Effect.suspend(() => {
			if (recoveryRunner === undefined) {
				return Effect.die(
					new Error("SessionRunner is not initialized yet for alarm-driven session recovery."),
				)
			}
			return recoveryRunner.recoverSessionFromAlarm(
				DomainSessionId.make(sessionId),
				WorkspaceId.make(workspaceId),
			)
		}),
})

const SessionDeletionDriverLive = Layer.effect(
	SessionDeletionDriver,
	Effect.map(SessionWorkspaces, (workspaces) => ({
		discardWorkspace: (sessionId) => Effect.orDie(workspaces.discardWorkspace(sessionId)),
	})),
).pipe(Layer.provide(SessionWorkspacesLive))

const AutomationRunDriverLive = Layer.succeed(AutomationRunDriver, {
	resumeAfterWait: (input) =>
		Effect.suspend(() => {
			if (automationRunDriverExecutor === undefined) {
				return Effect.die(
					new Error(
						"AutomationRunExecutor is not initialized yet for alarm-driven automation wait resume.",
					),
				)
			}
			return automationRunDriverExecutor.resumeAfterWait(input)
		}),
})

const AutomationScheduleDriverLive = Layer.succeed(AutomationScheduleDriver, {
	fire: (input) =>
		Effect.suspend(() => {
			if (automationRunDriverExecutor === undefined) {
				return Effect.die(
					new Error("AutomationRunExecutor is not initialized yet for scheduled automation runs."),
				)
			}
			return fireScheduleTick(automationRunDriverExecutor.startRun)(input)
		}),
})

const SessionClientRuntimeLive = SessionClientLive.pipe(
	Layer.provide(
		SessionDOLive.pipe(
			Layer.provide(TenantClientLive),
			Layer.provide(RepoClientLive),
			Layer.provide(SessionRecoveryDriverLive),
			Layer.provide(SessionDeletionDriverLive),
			Layer.provide(SessionEventBusLive),
			Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
			Layer.provide(PlacedObjectHost),
		),
	),
)

const AutomationClientRuntimeLive = AutomationClientLive.pipe(
	Layer.provide(
		Layer.mergeAll(
			AutomationDOLive.pipe(Layer.provide(AutomationScheduleDriverLive)),
			AutomationRunDOLive.pipe(Layer.provide(AutomationRunDriverLive)),
		).pipe(Layer.provide(PlacedObjectHost)),
	),
)

const OutputsSaverRuntimeLive = OutputsSaverLive.pipe(
	Layer.provide([
		FileStoreLive,
		TenantClientLive,
		SessionClientRuntimeLive,
		WebhookEventsRuntimeLive,
	]),
)

const HarnessLive = SessionHarnessLive.pipe(
	Layer.provide([TurnExecutorLive, SessionWorkspacesLive]),
	Layer.provide(TenantClientLive),
	Layer.provide(SessionClientRuntimeLive),
	Layer.provide(FileStoreLive),
)

const SessionRunnerRuntimeLive = SessionRunnerLive.pipe(
	Layer.provide([
		SessionClientRuntimeLive,
		TenantClientLive,
		RepoClientLive,
		SessionEventBusLive,
		UsageStoreLive,
		WebhookEventsRuntimeLive,
		OutputsSaverRuntimeLive,
		HarnessLive,
	]),
)

const SessionInputsRuntimeLive = SessionInputsLive.pipe(
	Layer.provide([
		TenantClientLive,
		SessionClientRuntimeLive,
		SkillReaderLive,
		FileStoreLive,
		ArtifactStoreLive,
	]),
)

const SystemOneJudgmentRuntimeLive = SystemOneJudgmentLive.pipe(
	Layer.provide([ProviderCredentialRegistryLive, CloudflareDecisionGatewayLive]),
)

const AutomationHttpRuntimeLive = AutomationHttpLive.pipe(Layer.provide(TenantClientLive))
const AutomationCatalogPollRuntimeLive = AutomationCatalogPollLive.pipe(
	Layer.provide(TenantClientLive),
)
const AutomationToolRuntimeLive = AutomationToolLive.pipe(Layer.provide(TenantClientLive))

const AutomationResourcesRuntimeLive = AutomationResourcesLive.pipe(
	Layer.provide([
		TenantClientLive,
		SessionClientRuntimeLive,
		SessionRunnerRuntimeLive,
		FileStoreLive,
		ArtifactStoreLive,
		ListingLive,
	]),
)

const AutomationModelRuntimeLive = AutomationModelLive.pipe(Layer.provide(TenantClientLive))

const AutomationRunExecutorRuntimeLive = AutomationRunExecutorLive.pipe(
	Layer.provide([
		AutomationClientRuntimeLive,
		TenantClientLive,
		SessionClientRuntimeLive,
		SessionRunnerRuntimeLive,
		SessionInputsRuntimeLive,
		SystemOneJudgmentRuntimeLive,
		AutomationHttpRuntimeLive,
		AutomationCatalogPollRuntimeLive,
		WorkflowCodeLive,
		AutomationModelRuntimeLive,
		WorkflowOutputsLive,
		AutomationResourcesRuntimeLive,
		AutomationToolRuntimeLive,
		SecureRandom.layerWebCrypto,
	]),
)

const ArtifactBytesRuntimeLive = ArtifactBytesLive.pipe(Layer.provide(ArtifactStoreLive))
const FileBytesRuntimeLive = FileBytesLive.pipe(Layer.provide(FileStoreLive))

export const ApiWorkerLive = Layer.mergeAll(
	RepoClientLive,
	SessionEventBusLive,
	AutomationClientRuntimeLive,
	AutomationRunExecutorRuntimeLive,
	ListingLive,
	UsageStoreLive,
	AuditStoreLive,
	WebhookDeliveriesLive,
	WebhookEventsRuntimeLive,
	WebhookMasterKeyLive,
	BrowserSourceLive,
	PreviewSourceLive,
	RunnerWorkLive,
	ConnectionExecutorLive,
	CredentialSecretsLive.pipe(Layer.provide(ConnectionExecutorLive)),
	VaultCustodyRuntimeLive,
	McpEventRunnerRuntimeLive,
	ArtifactStoreLive,
	ArtifactBytesRuntimeLive,
	FileStoreLive,
	FileBytesRuntimeLive,
	CustomToolFaultsLive,
	ModelImageSupportLive,
	OpenApiImporterLive,
	ProviderCredentialRegistryLive,
	CloudflareDecisionGatewayLive,
	AutomationToolCatalogLive,
	WorkflowCodeLive,
	WorkflowOutputsLive,
	AutomationHttpRuntimeLive,
	AutomationCatalogPollRuntimeLive,
	AutomationModelRuntimeLive,
	AutomationResourcesRuntimeLive,
	AutomationToolRuntimeLive,
	SystemOneJudgmentRuntimeLive,
	SessionInputsRuntimeLive,
	OutputsSaverRuntimeLive,
	McpEventDiscoveryLive.pipe(Layer.provide(TenantClientLive)),
	McpEventIngressLive.pipe(
		Layer.provide(McpEventDiscoveryLive.pipe(Layer.provide(TenantClientLive))),
		Layer.provide([
			TenantClientLive,
			McpEventRunnerRuntimeLive,
			AutomationClientRuntimeLive,
			AutomationRunExecutorRuntimeLive,
			ListingLive,
			McpSigningLive,
			Digest.layerWebCrypto,
		]),
	),
	InboundObjectsLive.pipe(
		Layer.provide([
			TenantClientLive,
			AutomationClientRuntimeLive,
			AutomationRunExecutorRuntimeLive,
			PlacedObjectHost,
			InboundSecretsLive,
			InboundSubscriptionLive.pipe(Layer.provide(TenantClientLive)),
		]),
	),
	InboundChannelsLive.pipe(
		Layer.provide([
			TenantClientLive,
			SessionClientRuntimeLive,
			SessionRunnerRuntimeLive,
			ArtifactStoreLive,
			FileStoreLive,
			ModelImageSupportLive,
			PlacedObjectHost,
			InboundSecretsLive,
			InboundChannelVaultLive.pipe(Layer.provide(TenantClientLive)),
		]),
	),
	HarnessLive,
	Cloudflare.Telemetry({ headSamplingRate: TRACE_SAMPLING_RATE }),
	Alchemy.Telemetry.layer(ApiTracerDisabledWhen),
	Mac.layerWebCrypto,
).pipe(
	Layer.provideMerge(SessionRunnerRuntimeLive),
	Layer.provideMerge(SessionClientRuntimeLive),
	Layer.provideMerge(SessionWorkspacesLive),
	Layer.provideMerge(TenantClientLive),
	Layer.provideMerge(MetricsLive),
	Layer.provideMerge(SkillReaderLive),
	Layer.provideMerge(Digest.layerWebCrypto),
	Layer.provideMerge(SecureRandom.layerWebCrypto),
)

export const apiWorkerImplementation = Effect.gen(function* () {
	const scope = Option.getOrUndefined(yield* Effect.serviceOption(Scope.Scope))
	if (scope === undefined) {
		return yield* Effect.die(new Error("ApiWorker requires an owning instance Scope."))
	}
	const services = yield* Layer.buildWithScope(ApiWorkerLive, scope)
	recoveryRunner = yield* SessionRunner.pipe(Effect.provide(services))
	automationRunDriverExecutor = yield* AutomationRunExecutor.pipe(Effect.provide(services))
	const runtime = yield* Cloudflare.Worker
	const handler = yield* makeApiHandler.pipe(
		Scope.provide(scope),
		Effect.provide(services),
		Effect.provideService(RuntimeContext, runtime),
	)
	const machineCredentials = yield* MachineCredentialAccess.pipe(Effect.provide(services))
	const saves = yield* Effect.cached(
		Effect.promise(() => import("./SessionArtifactSaves.ts")).pipe(
			Effect.flatMap(({ SessionArtifactSaves }) => SessionArtifactSaves),
			Effect.provide(services),
		),
	)
	const sessionAutomationMcp = yield* Effect.cached(
		Effect.promise(() => import("./Workflow/SessionAutomationMcp.ts")).pipe(
			Effect.flatMap(({ makeSessionAutomationMcp }) => makeSessionAutomationMcp),
			Effect.provide(services),
		),
	)
	const { from, sessionMounts } = yield* makeApiWorkerCalls.pipe(Effect.provide(services))
	const fromHarness = from("harness")
	const bodies = yield* makeWorkBodies.pipe(Effect.provide(services))
	const oauth = yield* OwnerOAuthApi.pipe(Effect.provide(services))
	return {
		startMcpAuthorization: (request) =>
			from("app")(oauth.startMcpAuthorization(request).pipe(Effect.provide(services))),
		stageMcpAuthorization: (...args) =>
			from("app")(oauth.stageMcpAuthorization(...args).pipe(Effect.provide(services))),
		confirmMcpAuthorization: (...args) =>
			from("app")(oauth.confirmMcpAuthorization(...args).pipe(Effect.provide(services))),
		mcpAuthorizationStatus: (...args) =>
			from("app")(oauth.mcpAuthorizationStatus(...args).pipe(Effect.provide(services))),
		previewMcpTools: (request) =>
			from("app")(oauth.previewMcpTools(request).pipe(Effect.provide(services))),
		previewOpenApi: (request) =>
			from("app")(previewOpenApiToolset(request).pipe(Effect.provide(services))),
		fetch: handler.fetch,
		beginModelUsage: (input) =>
			fromHarness(
				Effect.gen(function* () {
					yield* decodeUsagePricing(input.pricing_json)
					const runner = yield* SessionRunner
					const client = yield* SessionClient
					const meta = yield* client.forSession(input.session_id).getMeta()
					if (meta.tenantId === "") {
						return { ok: false as const }
					}
					const outcome = yield* runner.beginModelUsage({
						session_id: DomainSessionId.make(input.session_id),
						workspace_id: WorkspaceId.make(meta.tenantId),
						request_id: input.request_id,
						turn: input.turn,
						provider: input.provider,
						model: input.model,
						pricing_json: input.pricing_json,
					})
					return outcome.allowed
						? { ok: true as const }
						: { ok: false as const, stop_reason: outcome.reason }
				}).pipe(
					Effect.provide(services),
					Effect.provideService(RuntimeContext, runtime),
					Effect.orElseSucceed(() => ({ ok: false as const })),
				),
			),
		settleModelUsage: (input) =>
			fromHarness(
				Effect.gen(function* () {
					const runner = yield* SessionRunner
					const client = yield* SessionClient
					const stub = client.forSession(input.session_id)
					const meta = yield* stub.getMeta()
					if (meta.tenantId === "") {
						return { ok: false as const }
					}
					const workspaceId = WorkspaceId.make(meta.tenantId)
					const agentId = meta.agentId === "" ? "unknown" : meta.agentId
					const prev = yield* stub.getModelRequest(input.request_id)
					const inputTokens =
						input.input_tokens + input.cache_creation_input_tokens + input.cache_read_input_tokens
					const outputTokens = input.output_tokens
					const totalTokens = inputTokens + outputTokens
					const priced = input.cost.type !== "unknown"
					const costMicroUsd = input.cost.micro_usd ?? 0
					const nowMs = yield* Clock.currentTimeMillis
					const budgetTargets = input.usage_known
						? yield* getSettlementBudgetTargets({
								workspaceId,
								agentId,
								sessionId: input.session_id,
							})
						: []
					yield* runner.settleModelUsage({
						session_id: DomainSessionId.make(input.session_id),
						workspace_id: workspaceId,
						agent_id: agentId,
						request_id: input.request_id,
						model: prev === null || prev.model === "" ? "unknown" : prev.model,
						status: input.usage_known && !input.close_unadmitted ? "settled" : "failed",
						input_tokens: inputTokens,
						output_tokens: outputTokens,
						total_tokens: totalTokens,
						cost_micro_usd: costMicroUsd,
						priced,
					})
					if (input.usage_known && budgetTargets.length > 0) {
						yield* recordSpendAgainstWorkspaceBudgets({
							requestId: input.request_id,
							budgetTargets,
							workspaceId,
							totalTokens,
							costMicroUsd,
							nowMs,
						})
					}
					return { ok: true as const }
				}).pipe(
					Effect.provide(services),
					Effect.provideService(RuntimeContext, runtime),
					Effect.orElseSucceed(() => ({ ok: false as const })),
				),
			),
		credentialAccess: (vaultId, credentialId) =>
			fromHarness(credentialAccessInVault(vaultId, credentialId).pipe(Effect.provide(services))),
		credentialReconnectRequired: (vaultId, credentialId, epoch, reason) =>
			fromHarness(
				requireCredentialReconnect(vaultId, credentialId, epoch, reason).pipe(
					Effect.provide(services),
					Effect.orElseSucceed(() => false),
				),
			),
		sessionAutomationMcp: (...args) =>
			fromHarness(Effect.flatMap(sessionAutomationMcp, (respond) => respond(...args))),
		machineCredentials: (sessionId) => fromHarness(machineCredentials(sessionId)),
		newWorkPaused: (sessionId) =>
			fromHarness(
				Effect.gen(function* () {
					const sessions = yield* SessionClient
					const tenants = yield* TenantClient
					const meta = yield* sessions.forSession(sessionId).getMeta()
					return yield* tenants.workspacePaused(meta.tenantId)
				}).pipe(Effect.provide(services), Effect.provideService(RuntimeContext, runtime)),
			),
		...sessionMounts,
		storeWorkBody: (bytes) => fromHarness(Effect.orDie(bodies.store(bytes))),
		takeWorkBody: (fileId) => fromHarness(Effect.orDie(bodies.take(fileId))),
		dropWorkBody: (fileId) => fromHarness(Effect.orDie(bodies.drop(fileId))),
		sessionArtifactSourceCheck: (...args) =>
			fromHarness(Effect.flatMap(saves, (service) => service.sessionArtifactSourceCheck(...args))),
		sessionFileSave: (...args) =>
			fromHarness(Effect.flatMap(saves, (service) => service.sessionFileSave(...args))),
		sessionArtifactSave: (...args) =>
			fromHarness(Effect.flatMap(saves, (service) => service.sessionArtifactSave(...args))),
	} satisfies Parameters<typeof ApiWorker.of>[0]
})
