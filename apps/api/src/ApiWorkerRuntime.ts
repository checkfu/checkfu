import { CallerKeys } from "./Connection/CallerSigning.ts"
import {
	CloudflareDecisionGatewayLive,
	ConnectionExecutorLive,
	CustodyRewrapperLive,
	CustomToolFaultsLive,
	JsonReplyGraderLive,
	ModelImageSupportLive,
	OpenApiImporterLive,
	BrowserSourceLive,
	PreviewSourceLive,
	RunnerWorkLive,
	SessionWorkspacesLive,
	TraceTransportLive,
	WorkspaceRelayLive,
	SkillReaderLive,
} from "./Harness/SessionHostClient.ts"
import { MachineCredentialAccess } from "./MachineCredentialAccess.ts"
import { WebhookEvents } from "@checkfu/domain/Webhook"
import type { WebhookEventPublication } from "@checkfu/domain/Webhook"
import { WorkspaceId } from "@checkfu/sdk/Schemas"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Config from "effect/Config"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import { PRICE_REFRESH_CRON, priceRefreshSource, refreshPrices } from "./Pi/PriceRefresh.ts"
import { ArtifactBucket } from "./Artifacts/ArtifactBucket.ts"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import { TRACE_SAMPLING_RATE } from "./Compatibility.ts"
import { customDomains } from "./CustomDomain.ts"
import { INBOUND_REGISTRATION_ORIGIN_ENV } from "./Incoming/Inbound.ts"
import { MetricsLive } from "./Metrics.ts"
import { optionalSecret } from "./Secrets.ts"
import { turnTelemetryWorkerEnv } from "./Sqlite/TurnTelemetry.ts"
import { lifecycleKillWorkerEnv } from "./LifecycleBoundary.ts"
import {
	CredentialSecretsLive,
	credentialAccessInVault,
	requireCredentialReconnect,
} from "./Connection/CredentialCustody.ts"
import {
	ProviderCredentialRegistry,
	reachRegistry,
} from "./Connection/ProviderCredentialRegistry.ts"
import { OAuthClientRegistry } from "./Connection/OAuthClientRegistry.ts"
import { VaultCustodySettlerLive } from "./Connection/VaultCustodySettler.ts"
import { InboundObjectsLive } from "./Incoming/InboundObjects.ts"
import { InboundChannelsLive } from "./Incoming/InboundChannels.ts"
import { sessionChannelMessage } from "./Incoming/SessionChannelMessages.ts"
import { sessionConnectionRequest } from "./Incoming/SessionConnectionRequests.ts"
import { InboundChannelVaultLive } from "./Incoming/InboundChannelVault.ts"
import { InboundSecretsLive } from "./Incoming/InboundSecrets.ts"
import { InboundSubscriptionLive } from "./Incoming/InboundSubscription.ts"
import { McpEventRegistrationLive } from "./Incoming/McpEventRegistrationLive.ts"
import { McpEventRunner, McpEventRunnerLive } from "./Incoming/McpEventRunner.ts"
import type { McpEventRunnerService } from "./Incoming/McpEventRunner.ts"
import { McpEventSigningLive } from "./Incoming/McpEventSigning.ts"
import { McpEventIngressLive } from "./Incoming/McpEventIngress.ts"
import { McpEventDiscoveryLive } from "./Incoming/McpEventDiscovery.ts"
import type { ApiWorker } from "./Api.ts"
import { makeApiWorkerCalls } from "./ApiWorkerCalls.ts"
import { makeWorkBodies } from "./SelfHosted/WorkBodies.ts"
import { OwnerOAuthApi } from "./Connection/OwnerOAuthApi.ts"
import { SessionInputsLive } from "./Http/SessionInputs.ts"
import { SYSTEM_ONE_KEY_ENV, SystemOneJudgmentLive } from "./Judgment/SystemOne.ts"
import { apiWorkerBrowserEnv } from "./Pi/PiBrowserBindings.ts"
import {
	AutomationDOLive,
	AutomationPollDriver,
	AutomationScheduleDriver,
	McpEventRecoveryDriver,
} from "./Workflow/Automation.do.ts"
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
import { EvalSettlement, makeEvalSettlement } from "./Evals/EvalSettlement.ts"
import { SessionDOLive } from "./Session/Session.do.ts"
import { SessionClient, SessionClientLive } from "./Session/SessionClient.ts"
import { SessionEventBusRemoteLive } from "./Session/SessionEventBus.ts"
import { SessionRunnerRemoteLive } from "./Session/SessionRunner.ts"
import { WORKSPACE_COMMIT_STEP } from "./Session/SessionStore.ts"
import { TenantClient, TenantClientLive } from "./Tenant/TenantClient.ts"
import {
	TenantAuditStore,
	TenantListingStore,
	TenantUsageStore,
} from "./Tenant/TenantDataStores.ts"
import { ResizeMessageImage } from "./Http/MessageImages.ts"
import { ApiTracerDisabledWhen, makeApiHandler } from "./Http/Router.ts"
import { dashboardSession } from "./Http/ApiKeyAuth.ts"
import { previewOpenApiToolset } from "./Http/OpenApiTools.ts"
import { WorkspaceRateLimiterLive } from "./Http/WorkspaceRateLimit.ts"
import { SessionHarnessLive } from "./Harness/SessionHarness.ts"
import { TurnExecutorLive } from "./Harness/TurnExecutor.ts"
import { SessionHostWorker } from "./Harness/SessionHost.ts"
import { PlacedObjectHost } from "./PlacedDurableObjects.ts"
import { readRetainedWebhookRows } from "./Webhooks/RetainedWebhookSql.ts"
import { makeWebhookDeliveryStoreObjects } from "./Webhooks/WebhookDeliverer.ts"
import { WebhookEventsLive } from "./Webhooks/WebhookEventsLive.ts"
import { WebhookFanoutContinuationObjects } from "./Webhooks/WebhookFanout.ts"
import {
	WorkspaceDeletionDriver,
	runWorkspaceDeletionStep,
} from "./Workspaces/WorkspaceDeletion.ts"
import { WorkspaceStopDriver, runWorkspaceStopStep } from "./Workspaces/WorkspaceStop.ts"
import { WebhookSigningMasterKeyLive } from "./Webhooks/WebhookSigning.ts"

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
	Effect.map(Cloudflare.Workers.bindWorker(SessionHostWorker), reachRegistry),
)

const CallerKeysLive = Layer.effect(
	CallerKeys,
	Effect.map(Cloudflare.Workers.bindWorker(SessionHostWorker), (host) => ({
		publicKeys: () => host.callerPublicKeys(),
	})),
)

const OAuthClientRegistryLive = Layer.effect(
	OAuthClientRegistry,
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

// The object that carries a stop is built before the session runner, so it runs each page here.
let workspaceStopStep: WorkspaceStopDriver["Service"]["step"] | undefined

const WorkspaceStopDriverLive = Layer.succeed(WorkspaceStopDriver, {
	step: (step) =>
		Effect.suspend(() =>
			workspaceStopStep === undefined
				? Effect.die(new Error("Workspace stops are not initialized yet."))
				: workspaceStopStep(step),
		),
})

let workspaceDeletionStep: WorkspaceDeletionDriver["Service"]["step"] | undefined

const WorkspaceDeletionDriverLive = Layer.succeed(WorkspaceDeletionDriver, {
	step: (step) =>
		Effect.suspend(() =>
			workspaceDeletionStep === undefined
				? Effect.die(new Error("Workspace deletions are not initialized yet."))
				: workspaceDeletionStep(step),
		),
})

const WebhookFanoutRuntimeLive = WebhookFanoutContinuationObjects.pipe(
	Layer.provide(WorkspaceStopDriverLive),
	Layer.provide(WorkspaceDeletionDriverLive),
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

// A Session's lifecycle events also start the Automations whose platform triggers name them.
const SESSION_PLATFORM_EVENTS: ReadonlySet<string> = new Set([
	"session.status_idled",
	"session.status_terminated",
])

const dispatchSessionPlatformEvent = (event: WebhookEventPublication) =>
	Effect.suspend(() =>
		automationRunDriverExecutor === undefined ||
		event.workspace_id === undefined ||
		event.resource_type !== "session" ||
		!SESSION_PLATFORM_EVENTS.has(event.event_type)
			? Effect.void
			: automationRunDriverExecutor.dispatchPlatformEvent({
					workspaceId: event.workspace_id,
					eventId: event.event_id,
					eventType: event.event_type,
					resourceId: event.resource_id,
					resourceType: event.resource_type,
					occurredAt: event.occurred_at,
				}),
	)

const SessionWebhookEventsLive = Layer.effect(
	WebhookEvents,
	Effect.gen(function* () {
		const events = yield* WebhookEvents
		return {
			...events,
			publish: (event: WebhookEventPublication) =>
				Effect.andThen(events.publish(event), dispatchSessionPlatformEvent(event)),
		}
	}),
).pipe(Layer.provide(WebhookEventsRuntimeLive))

const McpSigningLive = McpEventSigningLive.pipe(
	Layer.provide(WebhookMasterKeyLive),
	Layer.provide(Mac.layerWebCrypto),
)

const VaultCustodyRuntimeLive = VaultCustodySettlerLive.pipe(Layer.provide(ConnectionExecutorLive))

const WorkflowOutputsLive = WorkflowOutputsR2.pipe(
	Layer.provide(WorkflowOutputObjectsLive),
	Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
)

const WorkflowCodeLive = AutomationCodeLive.pipe(Layer.provide(TenantClientLive))

let automationRunDriverExecutor: AutomationRunExecutorService | undefined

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
	resumeInterruptedRun: (input) =>
		Effect.suspend(() =>
			automationRunDriverExecutor === undefined
				? Effect.die(
						new Error(
							"AutomationRunExecutor is not initialized yet for alarm-driven automation run recovery.",
						),
					)
				: automationRunDriverExecutor.resumeInterruptedRun(input),
		),
	settleExhaustedRun: (input) =>
		Effect.suspend(() =>
			automationRunDriverExecutor === undefined
				? Effect.die(
						new Error("AutomationRunExecutor is not initialized yet to settle a struck-out run."),
					)
				: automationRunDriverExecutor.settleExhaustedRun(input),
		),
	drivePiece: (input) =>
		Effect.suspend(() =>
			automationRunDriverExecutor === undefined
				? Effect.die(new Error("AutomationRunExecutor is not initialized yet for a run's piece."))
				: automationRunDriverExecutor.drivePiece(input),
		),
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
let mcpEventRecoveryRunner: McpEventRunnerService | undefined

const McpEventRecoveryDriverLive = Layer.succeed(McpEventRecoveryDriver, {
	recover: (workspaceId, subscriptionId) =>
		Effect.suspend(() => {
			if (mcpEventRecoveryRunner === undefined) {
				return Effect.die(
					new Error("McpEventRunner is not initialized yet for MCP event subscription recovery."),
				)
			}
			return mcpEventRecoveryRunner.recoverSubscription(workspaceId, subscriptionId)
		}),
})
const AutomationPollDriverLive = Layer.succeed(AutomationPollDriver, {
	poll: (input) =>
		Effect.suspend(() => {
			if (automationRunDriverExecutor === undefined) {
				return Effect.die(
					new Error("AutomationRunExecutor is not initialized yet for automation polls."),
				)
			}
			return automationRunDriverExecutor.pollAutomation(input)
		}),
})
const AutomationClientRuntimeLive = AutomationClientLive.pipe(
	Layer.provide(
		Layer.mergeAll(
			AutomationDOLive.pipe(
				Layer.provide([
					AutomationScheduleDriverLive,
					McpEventRecoveryDriverLive,
					AutomationPollDriverLive,
				]),
			),
			AutomationRunDOLive.pipe(
				Layer.provide([AutomationRunDriverLive, TenantClientLive, WebhookEventsRuntimeLive]),
			),
		).pipe(Layer.provide(PlacedObjectHost)),
	),
)

const McpEventRunnerRuntimeLive = McpEventRunnerLive.pipe(
	Layer.provide([
		TenantClientLive,
		AutomationClientRuntimeLive,
		McpEventRegistrationLive.pipe(Layer.provide([TenantClientLive, McpSigningLive])),
	]),
)

const TurnExecutorRuntimeLive = TurnExecutorLive.pipe(Layer.provide(MetricsLive))

const EvalSettlementLive = Layer.sync(EvalSettlement, makeEvalSettlement)
const SessionClientRuntimeLive = SessionClientLive.pipe(
	Layer.provide(
		SessionDOLive.pipe(
			Layer.provide([
				EvalSettlementLive,
				TenantClientLive,
				RepoClientLive,
				FileStoreLive,
				SessionWebhookEventsLive,
				AutomationClientRuntimeLive,
				SessionWorkspacesLive,
				TraceTransportLive,
				ConnectionExecutorLive,
				TurnExecutorRuntimeLive,
				ProviderCredentialRegistryLive,
				MetricsLive,
				Digest.layerWebCrypto,
				SecureRandom.layerWebCrypto,
				Cloudflare.R2.ReadWriteBucketBinding,
				PlacedObjectHost,
			]),
		),
	),
)

const SessionEventBusRuntimeLive = SessionEventBusRemoteLive.pipe(
	Layer.provide(SessionClientRuntimeLive),
)

const HarnessLive = SessionHarnessLive.pipe(
	Layer.provide([TurnExecutorRuntimeLive, SessionWorkspacesLive, WebhookEventsRuntimeLive]),
	Layer.provide(TenantClientLive),
	Layer.provide(SessionClientRuntimeLive),
	Layer.provide(FileStoreLive),
)

const SessionRunnerRuntimeLive = SessionRunnerRemoteLive.pipe(
	Layer.provide([SessionClientRuntimeLive, RepoClientLive, TurnExecutorRuntimeLive]),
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
		AutomationModelLive,
		WorkflowOutputsLive,
		AutomationResourcesRuntimeLive,
		AutomationToolRuntimeLive,
		WebhookEventsRuntimeLive,
		SecureRandom.layerWebCrypto,
	]),
)

const ArtifactBytesRuntimeLive = ArtifactBytesLive.pipe(Layer.provide(ArtifactStoreLive))
const FileBytesRuntimeLive = FileBytesLive.pipe(Layer.provide(FileStoreLive))

export const apiWorkerEnvProps = Effect.gen(function* () {
	const { api } = yield* customDomains
	const revision = yield* Config.option(Config.String("CHECKFU_DEPLOY_SOURCE_REVISION"))
	const { apiWorkerConfiguredProvidersEnv, apiWorkerCustomProvidersProps } = yield* Effect.promise(
		() => import("./Pi/PiCatalog.ts"),
	)
	const customCatalogProps = yield* apiWorkerCustomProvidersProps
	const { apiWorkerWebhookEgressProps } = yield* Effect.promise(
		() => import("./Webhooks/WebhookEgressConfig.ts"),
	)
	const webhookEgressProps = yield* apiWorkerWebhookEgressProps
	const systemOneKey = yield* optionalSecret(SYSTEM_ONE_KEY_ENV)
	const mergedEnv = {
		...(typeof api.domain === "string"
			? { [INBOUND_REGISTRATION_ORIGIN_ENV]: "https://" + api.domain }
			: {}),
		...(Option.isSome(revision) ? { CHECKFU_DEPLOY_SOURCE_REVISION: revision.value } : {}),
		...customCatalogProps.env,
		...(yield* apiWorkerConfiguredProvidersEnv),
		...webhookEgressProps.env,
		...(systemOneKey === null ? {} : { [SYSTEM_ONE_KEY_ENV]: systemOneKey }),
		...(yield* turnTelemetryWorkerEnv),
		...(yield* lifecycleKillWorkerEnv),
		...(yield* apiWorkerBrowserEnv),
	}
	return {
		...api,
		...(Object.keys(mergedEnv).length === 0 ? {} : { env: mergedEnv }),
	}
})

export const ApiWorkerLive = Layer.mergeAll(
	EvalSettlementLive,
	RepoClientLive,
	SessionEventBusRuntimeLive,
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
	WorkspaceRelayLive,
	ConnectionExecutorLive,
	CustodyRewrapperLive,
	CredentialSecretsLive.pipe(Layer.provide(ConnectionExecutorLive)),
	VaultCustodyRuntimeLive,
	McpEventRunnerRuntimeLive,
	ArtifactStoreLive,
	ArtifactBytesRuntimeLive,
	FileStoreLive,
	FileBytesRuntimeLive,
	CustomToolFaultsLive,
	JsonReplyGraderLive,
	ModelImageSupportLive,
	OpenApiImporterLive,
	ProviderCredentialRegistryLive,
	OAuthClientRegistryLive,
	CallerKeysLive,
	CloudflareDecisionGatewayLive,
	AutomationToolCatalogLive,
	WorkflowCodeLive,
	WorkflowOutputsLive,
	AutomationHttpRuntimeLive,
	AutomationCatalogPollRuntimeLive,
	AutomationModelLive,
	AutomationResourcesRuntimeLive,
	AutomationToolRuntimeLive,
	SystemOneJudgmentRuntimeLive,
	SessionInputsRuntimeLive,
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
			InboundSubscriptionLive.pipe(Layer.provide(TenantClientLive)),
			WebhookEventsRuntimeLive,
		]),
	),
	WebhookFanoutRuntimeLive,
	HarnessLive,
	WorkspaceRateLimiterLive,
	Cloudflare.Telemetry({ headSamplingRate: TRACE_SAMPLING_RATE }),
	Alchemy.Telemetry.layer(ApiTracerDisabledWhen),
	Mac.layerWebCrypto,
).pipe(
	Layer.provideMerge(SessionRunnerRuntimeLive),
	Layer.provideMerge(SessionClientRuntimeLive),
	Layer.provideMerge(SessionWorkspacesLive),
	Layer.provideMerge(TraceTransportLive),
	Layer.provideMerge(TenantClientLive),
	Layer.provideMerge(MetricsLive),
	Layer.provideMerge(SkillReaderLive),
	Layer.provideMerge(Digest.layerWebCrypto),
	Layer.provideMerge(SecureRandom.layerWebCrypto),
)

const schedulePriceRefresh = (runtime: RuntimeContext["Service"]) =>
	Effect.gen(function* () {
		if ((yield* Effect.orDie(priceRefreshSource)) === "off") {
			return
		}
		const bucket = yield* Cloudflare.R2.ReadWriteBucket(yield* Effect.orDie(ArtifactBucket))
		yield* Cloudflare.Workers.cron(PRICE_REFRESH_CRON, () =>
			refreshPrices(bucket, runtime).pipe(
				Effect.flatMap((models) => Effect.logInfo("Refreshed model prices", { models })),
				Effect.catchCause((cause) => Effect.logError("Model prices were not refreshed", cause)),
				Effect.provide(FetchHttpClient.layer),
			),
		)
	}).pipe(
		Effect.provide([Cloudflare.Workers.CronEventSourceLive, Cloudflare.R2.ReadWriteBucketBinding]),
	)

export const apiWorkerImplementation = Effect.gen(function* () {
	const scope = Option.getOrUndefined(yield* Effect.serviceOption(Scope.Scope))
	if (scope === undefined) {
		return yield* Effect.die(new Error("ApiWorker requires an owning instance Scope."))
	}
	const services = yield* Layer.buildWithScope(ApiWorkerLive, scope)
	automationRunDriverExecutor = yield* AutomationRunExecutor.pipe(Effect.provide(services))
	workspaceStopStep = (step) => runWorkspaceStopStep(step).pipe(Effect.provide(services))
	workspaceDeletionStep = (step) => runWorkspaceDeletionStep(step).pipe(Effect.provide(services))
	mcpEventRecoveryRunner = yield* McpEventRunner.pipe(Effect.provide(services))
	const runtime = yield* Cloudflare.Worker
	yield* schedulePriceRefresh(runtime)
	const images = yield* Cloudflare.Images.Images("MESSAGE_IMAGES").pipe(
		Effect.provide(Cloudflare.Images.ImagesBinding),
	)
	const handler = yield* makeApiHandler.pipe(
		Effect.provideService(ResizeMessageImage, (input, edge, quality) =>
			Effect.gen(function* () {
				const pipeline = yield* images.input(input)
				const result = yield* pipeline
					.transform({ width: edge, height: edge, fit: "scale-down" })
					.output({ format: "image/jpeg", quality, background: "#ffffff", anim: false })
				const response = yield* result.response
				return new Uint8Array(
					yield* Effect.tryPromise({
						try: () => response.arrayBuffer(),
						catch: () => "Image read failed" as const,
					}),
				)
			}).pipe(
				Effect.provideService(RuntimeContext, runtime),
				Effect.orElseSucceed(() => null),
			),
		),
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
	const ofSession = <A>(
		sessionId: string,
		use: (session: ReturnType<SessionClient["Service"]["forSession"]>) => Effect.Effect<A>,
	) =>
		fromHarness(
			Effect.gen(function* () {
				return yield* use((yield* SessionClient).forSession(sessionId))
			}).pipe(Effect.provide(services), Effect.provideService(RuntimeContext, runtime)),
		)
	const tenants = yield* TenantClient.pipe(Effect.provide(services))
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
		dashboardSession: (command) =>
			from("app")(dashboardSession(command).pipe(Effect.provide(services))),
		previewOpenApi: (request) =>
			from("app")(previewOpenApiToolset(request).pipe(Effect.provide(services))),
		fetch: handler.fetch,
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
		workspaceStorage: (sessionId) =>
			ofSession(sessionId, (session) =>
				Effect.zipWith(session.getMeta(), session.getState(), (meta, state) => ({
					tenantId: meta.tenantId,
					lineageId: meta.lineageId,
					refName: meta.refName,
					headCommitId: state.headCommitId,
				})),
			),
		recordWorkspaceCommit: (sessionId, turn, commitId) =>
			ofSession(sessionId, (session) =>
				Effect.asVoid(
					session.recordStep({
						runId: "",
						turn,
						kind: WORKSPACE_COMMIT_STEP,
						commitId,
						payload: {},
					}),
				),
			),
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
		storeWorkBody: (bytes, environmentId) =>
			fromHarness(
				Effect.orDie(
					environmentId === undefined
						? bodies.store(bytes)
						: Effect.flatMap(tenants.resolveEnvironmentWorkspace(environmentId), (workspaceId) =>
								bodies.store(bytes, WorkspaceId.make(workspaceId)),
							),
				),
			),
		takeWorkBody: (fileId) => fromHarness(Effect.orDie(bodies.take(fileId))),
		dropWorkBody: (fileId) => fromHarness(Effect.orDie(bodies.drop(fileId))),
		sessionArtifactSourceCheck: (...args) =>
			fromHarness(Effect.flatMap(saves, (service) => service.sessionArtifactSourceCheck(...args))),
		sessionFileSave: (...args) =>
			fromHarness(Effect.flatMap(saves, (service) => service.sessionFileSave(...args))),
		sessionArtifactSave: (...args) =>
			fromHarness(Effect.flatMap(saves, (service) => service.sessionArtifactSave(...args))),
		sessionSubagent: (...args) =>
			fromHarness(
				Effect.flatMap(
					Effect.promise(() => import("./Session/SessionSubagents.ts")),
					({ sessionSubagent }) => sessionSubagent(...args),
				).pipe(Effect.provide(services), Effect.provideService(RuntimeContext, runtime)),
			),
		sessionChannelMessage: (...args) =>
			fromHarness(
				sessionChannelMessage(...args).pipe(
					Effect.provide(services),
					Effect.provideService(RuntimeContext, runtime),
				),
			),
		sessionConnectionRequest: (...args) =>
			fromHarness(
				sessionConnectionRequest(...args).pipe(
					Effect.provide(services),
					Effect.provideService(RuntimeContext, runtime),
				),
			),
	} satisfies Parameters<typeof ApiWorker.of>[0]
})
