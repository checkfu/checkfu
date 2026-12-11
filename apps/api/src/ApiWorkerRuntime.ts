import {
	CloudflareDecisionGatewayLive,
	ConnectionExecutorLive,
	CustomToolFaultsLive,
	ModelImageSupportLive,
	OpenApiImporterLive,
	PreviewSourceLive,
	RunnerWorkLive,
	SessionWorkspacesLive,
	SkillReaderLive,
} from "./Harness/SessionHostClient.ts"
import { MachineCredentialAccess } from "./MachineCredentialAccess.ts"
import { Session, SessionView, MarkSessionModelSpendBlocked } from "@checkfu/domain/Session"
import type { ModelSpendStopReason } from "@checkfu/domain/Session"
import {
	ModelRequest,
	BeginModelUsage,
	SettleModelUsage,
	BeginModelUsageDecision,
	SettleModelUsageDecision,
} from "@checkfu/domain/Usage"
import { ModelPricingSnapshot } from "@checkfu/sdk/ModelUsageLedger"
import { AgentId, SessionId } from "@checkfu/sdk/Schemas"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Audit, AuditHandlersLive } from "@checkfu/domain/Audit.model"
import { Budgets, BudgetsHandlersLive } from "@checkfu/domain/Budgets.model"
import { Erasure, ErasureHandlersLive } from "@checkfu/domain/Erasure.model"
import { SiteAccess, SiteAccessHandlersLive } from "@checkfu/domain/SiteAccess.model"
import { Vaults, VaultsHandlersLive } from "@checkfu/domain/Vaults.model"
import * as Alchemy from "alchemy"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Clock from "effect/Clock"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import { Checkfu, CheckfuHandlersLive } from "@checkfu/domain/Checkfu.model"
import { Webhooks, WebhooksHandlersLive } from "@checkfu/domain/Webhooks.model"
import { Workspaces, WorkspacesHandlersLive } from "@checkfu/domain/Workspaces.model"
import { ApiKeys, ApiKeysHandlersLive } from "@checkfu/domain/ApiKeys.model"
import { TRACE_SAMPLING_RATE } from "./Compatibility.ts"
import { MetricsLive } from "./Metrics.ts"
import {
	CredentialSecretsLive,
	credentialAccessInVault,
	requireCredentialReconnect,
} from "./Connection/CredentialCustody.ts"
import { ProviderCredentialRegistry } from "./Connection/ProviderCredentialRegistry.ts"
import { InboundObjectsLive } from "./Incoming/InboundObjects.ts"
import { InboundChannelsLive } from "./Incoming/InboundChannels.ts"
import { InboundChannelVaultLive } from "./Incoming/InboundChannelVault.ts"
import { InboundSecretsLive } from "./Incoming/InboundSecrets.ts"
import { InboundSubscriptionLive } from "./Incoming/InboundSubscription.ts"
import { McpEventRegistrationLive } from "./Incoming/McpEventRegistrationLive.ts"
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
import {
	ArtifactDataObjectsLive,
	ArtifactDatabaseDurable,
} from "./ArtifactData/ArtifactDatabase.do.ts"
import { DataThrottleLive } from "./ArtifactData/DataThrottleLive.ts"
import { ArtifactBytesLive } from "./Artifacts/ArtifactBytesLive.ts"
import { ArtifactObjectsLive, ArtifactStoreR2 } from "./Artifacts/ArtifactObjects.do.ts"
import { FileBytesLive } from "./Files/FileBytesLive.ts"
import { FileObjectsLive, FileStoreR2 } from "./Files/FileObjects.do.ts"
import { ArtifactVersionResolver } from "./Artifacts/ResolveArtifactVersion.ts"
import { PublicationResolver } from "./Artifacts/ResolvePublication.ts"
import { ArtifactLinksLive } from "./Content/ArtifactLinks.ts"
import { D1AuditStore } from "./Audit/AuditStore.ts"
import { D1ListingStore } from "./D1ListingStore.ts"
import { makeApiKeyWorkspaceVerifier } from "./Http/ApiKeyAuth.ts"
import { ViewEventsOverObjectSockets } from "./Http/ObjectSocketEvents.ts"
import {
	ApiKeyListingQueryLive,
	BudgetListingQueryLive,
	ErasureJobListingQueryLive,
	WebhookListingQueryLive,
	WorkspaceListingQueryLive,
	vaultListingQueriesFrom,
} from "./Http/Listing.ts"
import {
	D1UsageStore,
	UsageStore,
	enforceRunawaySpendAbort,
	getSettlementBudgetTargets,
	isBlockedByWorkspaceBudget,
	recordSpendAgainstWorkspaceBudgets,
} from "./Usage/UsageStore.ts"
import { ApiTracerDisabledWhen, makeApiHandler } from "./Http/Router.ts"
import { requestPath } from "./Http/HttpHelpers.ts"
import { conversationName } from "@checkfu/harnesses/session-protocol"
import { isRunnerRelayPath, makeRunnerRelayHttpHandler } from "./Http/RunnerRelay.ts"
import { RunnerKeyVerifier } from "./RunnerKey.ts"
import { bindAlternateRelay } from "./Harness/AlternateHarness.ts"
import { previewOpenApiToolset } from "./Http/OpenApiTools.ts"
import { SessionHarnessLive } from "./Harness/SessionHarness.ts"
import { TurnExecutorLive } from "./Harness/TurnExecutor.ts"
import { SessionHostWorker } from "./Harness/SessionHost.ts"
import { PlacedDurableObjects, PlacedObjectHost } from "./PlacedDurableObjects.ts"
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

const ArtifactDatabaseLive = ArtifactDatabaseDurable.pipe(Layer.provide(ArtifactDataObjectsLive))

const FileStoreLive = FileStoreR2.pipe(
	Layer.provide(FileObjectsLive),
	Layer.provide([Cloudflare.R2.ReadBucketBinding, Cloudflare.R2.ReadWriteBucketBinding]),
)

const ProviderCredentialRegistryLive = Layer.effect(
	ProviderCredentialRegistry,
	Cloudflare.Workers.bindWorker(SessionHostWorker),
)

const ListingLive = D1ListingStore.pipe(Layer.provide(Cloudflare.D1.QueryDatabaseBinding))
const UsageStoreLive = D1UsageStore.pipe(Layer.provide(Cloudflare.D1.QueryDatabaseBinding))
const AuditStoreLive = D1AuditStore.pipe(Layer.provide(Cloudflare.D1.QueryDatabaseBinding))

const WorkspacesLive = Workspaces.layer(WorkspacesHandlersLive.pipe(Layer.provide(ListingLive)), {
	legacyData: false,
}).pipe(Layer.provide(PlacedDurableObjects))

const WorkspaceListingLive = WorkspaceListingQueryLive.pipe(Layer.provide(WorkspacesLive))

const ApiKeysLive = ApiKeys.layer(ApiKeysHandlersLive.pipe(Layer.provide(ListingLive)), {
	legacyData: false,
}).pipe(Layer.provide(PlacedDurableObjects))

const ApiKeyListingLive = ApiKeyListingQueryLive.pipe(Layer.provide(ApiKeysLive))

const SiteAccessLive = SiteAccess.layer(SiteAccessHandlersLive, {
	legacyData: false,
}).pipe(Layer.provide(PlacedDurableObjects))

const BudgetsModelLive = Budgets.layer(BudgetsHandlersLive.pipe(Layer.provide(ListingLive)), {
	legacyData: false,
}).pipe(Layer.provide(PlacedDurableObjects))

const BudgetListingLive = BudgetListingQueryLive.pipe(Layer.provide(BudgetsModelLive))

const AuditModelLive = Audit.layer(AuditHandlersLive, {
	legacyData: false,
}).pipe(Layer.provide(PlacedDurableObjects))

const ErasureModelLive = Erasure.layer(ErasureHandlersLive.pipe(Layer.provide(ListingLive)), {
	legacyData: false,
}).pipe(Layer.provide(PlacedDurableObjects))

const ErasureJobListingLive = ErasureJobListingQueryLive.pipe(Layer.provide(ErasureModelLive))

const WebhooksLive = Webhooks.layer(WebhooksHandlersLive.pipe(Layer.provide(ListingLive)), {
	legacyData: false,
}).pipe(Layer.provide(PlacedDurableObjects))

const WebhookListingLive = WebhookListingQueryLive.pipe(Layer.provide(WebhooksLive))

const WebhookMasterKeyLive = WebhookSigningMasterKeyLive

const WebhookDeliveriesLive = makeWebhookDeliveryStoreObjects(
	Effect.map(Effect.serviceOption(Cloudflare.DurableObjectState), (native) =>
		Option.getOrUndefined(
			Option.map(native, (state) => () => readRetainedWebhookRows(state.raw.storage.sql)),
		),
	),
).pipe(
	Layer.provide(WebhooksLive),
	Layer.provide(WebhookMasterKeyLive),
	Layer.provide(Mac.layerWebCrypto),
	Layer.provide(PlacedObjectHost),
)

const WebhookFanoutRuntimeLive = WebhookFanoutContinuationObjects.pipe(
	Layer.provide(ListingLive),
	Layer.provide(WebhooksLive),
	Layer.provide(WebhookDeliveriesLive),
	Layer.provide(Digest.layerWebCrypto),
	Layer.provide(PlacedObjectHost),
)

const WebhookEventsRuntimeLive = WebhookEventsLive.pipe(
	Layer.provide(ListingLive),
	Layer.provide(WebhooksLive),
	Layer.provide(WebhookDeliveriesLive),
	Layer.provide(WebhookFanoutRuntimeLive),
	Layer.provide(Digest.layerWebCrypto),
)

const McpSigningLive = McpEventSigningLive.pipe(
	Layer.provide(WebhookMasterKeyLive),
	Layer.provide(Mac.layerWebCrypto),
)

const VaultsLive = Vaults.layer(
	VaultsHandlersLive.pipe(
		Layer.provide(ListingLive),
		Layer.provide(WebhookEventsRuntimeLive),
		Layer.provide(McpEventRegistrationLive.pipe(Layer.provide(McpSigningLive))),
	),
	{
		legacyData: false,
	},
).pipe(
	Layer.provideMerge(CredentialSecretsLive),
	Layer.provideMerge(ConnectionExecutorLive),
	Layer.provide(PlacedDurableObjects),
)

const WorkflowOutputsLive = WorkflowOutputsR2.pipe(
	Layer.provide(WorkflowOutputObjectsLive),
	Layer.provide(Cloudflare.R2.ReadWriteBucketBinding),
)

const WorkflowCodeLive = AutomationCodeLive.pipe(
	Layer.provide(VaultsLive),
	Layer.provide(PlacedDurableObjects),
)

const CheckfuLive = Checkfu.layer(
	CheckfuHandlersLive.pipe(
		Layer.provide(SessionHarnessLive.pipe(Layer.provide(VaultsLive))),
		Layer.provide(OutputsSaverLive),
		Layer.provide(
			SessionInputsLive.pipe(Layer.provide(VaultsLive), Layer.provide(SkillReaderLive)),
		),
		Layer.provide(
			SystemOneJudgmentLive.pipe(
				Layer.provide([ProviderCredentialRegistryLive, CloudflareDecisionGatewayLive]),
			),
		),
		Layer.provide(AutomationHttpLive.pipe(Layer.provide(VaultsLive))),
		Layer.provide(AutomationCatalogPollLive.pipe(Layer.provide(VaultsLive))),
		Layer.provide(WorkflowCodeLive),
		Layer.provide(AutomationModelLive),
		Layer.provide(WorkflowOutputsLive),
		Layer.provide(
			AutomationResourcesLive.pipe(
				Layer.provide([
					FileStoreLive,
					ArtifactStoreLive,
					ListingLive,
					ArtifactLinksLive.pipe(Layer.provide(Mac.layerWebCrypto)),
				]),
			),
		),
		Layer.provide(AutomationToolLive.pipe(Layer.provide(VaultsLive))),
		Layer.provide(ArtifactBytesLive),
		Layer.provide(FileBytesLive),
		Layer.provide(ListingLive),
		Layer.provide(WebhookEventsRuntimeLive),
	),
	{ legacyData: false },
).pipe(
	Layer.provide([TurnExecutorLive, SessionWorkspacesLive]),
	Layer.provide(PlacedDurableObjects),
	Layer.provide(ArtifactStoreLive),
	Layer.provide(ArtifactDatabaseLive),
	Layer.provide(FileStoreLive),
)

const HarnessLive = SessionHarnessLive.pipe(
	Layer.provide([TurnExecutorLive, SessionWorkspacesLive]),
	Layer.provide(CheckfuLive),
	Layer.provide(VaultsLive),
	Layer.provide(FileStoreLive),
)

export const ApiWorkerLive = Layer.mergeAll(
	ListingLive,
	UsageStoreLive,
	AuditStoreLive,
	WorkspacesLive,
	WorkspaceListingLive,
	ApiKeysLive,
	ApiKeyListingLive,
	SiteAccessLive,
	BudgetsModelLive,
	BudgetListingLive,
	AuditModelLive,
	ErasureModelLive,
	ErasureJobListingLive,
	WebhooksLive,
	WebhookListingLive,
	WebhookDeliveriesLive,
	WebhookEventsRuntimeLive,
	WebhookMasterKeyLive,
	PreviewSourceLive,
	RunnerWorkLive,
	VaultsLive,
	vaultListingQueriesFrom(VaultsLive),
	CheckfuLive,
	ArtifactStoreLive,
	ArtifactDatabaseLive,
	DataThrottleLive,
	FileStoreLive,
	CustomToolFaultsLive,
	ModelImageSupportLive,
	OpenApiImporterLive,
	ProviderCredentialRegistryLive,
	CloudflareDecisionGatewayLive,
	AutomationToolCatalogLive,
	WorkflowCodeLive,
	WorkflowOutputsLive,
	McpEventDiscoveryLive.pipe(Layer.provide(VaultsLive)),
	McpEventIngressLive.pipe(
		Layer.provide(McpEventDiscoveryLive),
		Layer.provide([VaultsLive, CheckfuLive, ListingLive, McpSigningLive, Digest.layerWebCrypto]),
	),
	InboundObjectsLive.pipe(
		Layer.provide([
			CheckfuLive,
			PlacedObjectHost,
			InboundSecretsLive,
			InboundSubscriptionLive.pipe(Layer.provide(VaultsLive)),
		]),
	),
	InboundChannelsLive.pipe(
		Layer.provide([
			CheckfuLive,
			VaultsLive,
			ArtifactStoreLive,
			FileStoreLive,
			ModelImageSupportLive,
			PlacedObjectHost,
			InboundSecretsLive,
			InboundChannelVaultLive.pipe(Layer.provide(VaultsLive)),
		]),
	),
	Layer.succeed(ViewEventsOverObjectSockets, true),
	ArtifactLinksLive.pipe(Layer.provide(Mac.layerWebCrypto)),
	HarnessLive,
	Cloudflare.Telemetry({ headSamplingRate: TRACE_SAMPLING_RATE }),
	Alchemy.Telemetry.layer(ApiTracerDisabledWhen),
	Mac.layerWebCrypto,
).pipe(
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
	const visitorData = yield* Effect.cached(
		Effect.promise(() => import("./ArtifactData/VisitorData.ts")).pipe(
			Effect.flatMap(({ VisitorData }) => VisitorData),
			Effect.provide(services),
		),
	)
	const resolveArtifactVersion = yield* ArtifactVersionResolver.pipe(Effect.provide(services))
	const resolvePublication = yield* PublicationResolver.pipe(Effect.provide(services))
	const verifyPublicationApiKey = yield* makeApiKeyWorkspaceVerifier.pipe(Effect.provide(services))
	const { from, sessionMounts } = yield* makeApiWorkerCalls.pipe(Effect.provide(services))
	const fromHarness = from("harness")
	const fromContent = from("content")
	const bodies = yield* makeWorkBodies.pipe(Effect.provide(services))
	const oauth = yield* OwnerOAuthApi.pipe(Effect.provide(services))
	const verifyRunnerKey = yield* RunnerKeyVerifier.pipe(Effect.provide(services))
	const forwardRelay = yield* bindAlternateRelay
	const runnerRelayFetch = makeRunnerRelayHttpHandler({
		verifyRunnerKey,
		sessionEnvironmentId: (sessionId) =>
			Effect.flatMap(SessionView, (views) =>
				views.get(Session.ref(SessionId.make(sessionId))),
			).pipe(
				Effect.map((view) =>
					Option.isSome(view) && view.value !== null && view.value.status !== "terminated"
						? view.value.environment_id
						: null,
				),
				Effect.provide(services),
				Effect.provideService(RuntimeContext, runtime),
				Effect.orElseSucceed(() => null),
			),
		resolveConversation: (sessionId) =>
			Effect.flatMap(SessionView, (views) =>
				views.get(Session.ref(SessionId.make(sessionId))),
			).pipe(
				Effect.map((view) =>
					Option.isSome(view) && view.value !== null
						? conversationName(sessionId, view.value.runtime?.generation)
						: sessionId,
				),
				Effect.provide(services),
				Effect.provideService(RuntimeContext, runtime),
				Effect.orElseSucceed(() => sessionId),
			),
		forwardRelay,
	})
	const apiFetch = Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest
		if (isRunnerRelayPath(requestPath(request))) {
			return yield* runnerRelayFetch
		}
		return yield* handler.fetch
	})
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
		checkCatalogCredential: (request) =>
			from("app")(
				Effect.promise(async () => {
					const { checkCatalogCredential } = await import("./Connection/CatalogCredential.ts")
					return checkCatalogCredential(request, fetch)
				}),
			),
		fetch: apiFetch,
		beginModelUsage: (input) =>
			fromHarness(
				Effect.gen(function* () {
					yield* decodeUsagePricing(input.pricing_json)
					const decision = yield* BeginModelUsageDecision
					const refuse = (reason: typeof ModelSpendStopReason.Type) =>
						Effect.gen(function* () {
							const sessions = yield* Session
							yield* sessions.send(
								new MarkSessionModelSpendBlocked({
									session_id: input.session_id,
									turn: input.turn,
									reason,
								}),
							)
							return { ok: false as const, stop_reason: reason }
						})
					const sessionState = yield* Effect.flatMap(Session, (s) => s.get(input.session_id))
					if (
						sessionState._tag !== "Uninitialized" &&
						sessionState._tag !== "AdmissionFenced" &&
						sessionState._tag !== "Deleted"
					) {
						const sessionView = Option.getOrNull(
							yield* Effect.flatMap(SessionView, (v) => v.get(Session.ref(input.session_id))).pipe(
								Effect.orElseSucceed(() => Option.none()),
							),
						)
						const blocked = yield* isBlockedByWorkspaceBudget({
							workspaceId: sessionState.workspace_id,
							agentId: sessionView?.agent_id ?? "",
							sessionId: input.session_id,
							nowMs: yield* Clock.currentTimeMillis,
						})
						if (blocked) {
							return yield* refuse("budget_reached")
						}
					}
					return yield* decision.send(new BeginModelUsage(input)).pipe(
						Effect.as({ ok: true as const }),
						Effect.catchTags({
							ModelSpendLimitReached: () => refuse("budget_reached"),
							ModelSpendUnconfirmed: ({ reason }) =>
								reason === "unknown"
									? refuse("budget_unavailable")
									: Effect.succeed({ ok: false as const }),
						}),
					)
				}).pipe(
					Effect.provide(services),
					Effect.provideService(RuntimeContext, runtime),
					Effect.orElseSucceed(() => ({ ok: false as const })),
				),
			),
		settleModelUsage: (input) =>
			fromHarness(
				Effect.gen(function* () {
					const decision = yield* SettleModelUsageDecision
					const sessions = yield* Session
					const requests = yield* ModelRequest
					const usageStore = yield* UsageStore
					const sessionState = yield* sessions.get(input.session_id)
					const hasWorkspace =
						sessionState._tag !== "Uninitialized" &&
						sessionState._tag !== "AdmissionFenced" &&
						sessionState._tag !== "Deleted"
					const sessionView = hasWorkspace
						? Option.getOrNull(
								yield* Effect.flatMap(SessionView, (v) =>
									v.get(Session.ref(input.session_id)),
								).pipe(Effect.orElseSucceed(() => Option.none())),
							)
						: null
					const agentIdStr = sessionView?.agent_id ?? "unknown"
					const previous = yield* requests.get(input.request_id)
					const budgetTargets =
						hasWorkspace &&
						previous.status === "pending" &&
						previous.session_id === input.session_id &&
						input.usage_known
							? yield* getSettlementBudgetTargets({
									workspaceId: sessionState.workspace_id,
									agentId: agentIdStr,
									sessionId: input.session_id,
								})
							: undefined
					yield* decision.send(
						new SettleModelUsage({
							...input,
							...(budgetTargets === undefined ? {} : { budget_targets: budgetTargets }),
						}),
					)
					const reqState = yield* requests.get(input.request_id)
					if (hasWorkspace && reqState.status === "settled" && reqState.usage_known) {
						const inputTokens =
							reqState.input_tokens +
							reqState.cache_creation_input_tokens +
							reqState.cache_read_input_tokens
						const outputTokens = reqState.output_tokens
						const totalTokens = inputTokens + outputTokens
						const costMicroUsd = reqState.cost_micro_usd ?? 0
						const settledAtMs = reqState.settled_at
						yield* usageStore
							.record({
								id: input.request_id,
								workspace_id: sessionState.workspace_id,
								session_id: SessionId.make(input.session_id),
								agent_id: AgentId.make(agentIdStr),
								model: reqState.model === "" ? "unknown" : reqState.model,
								input_tokens: inputTokens,
								output_tokens: outputTokens,
								total_tokens: totalTokens,
								cost_micro_usd: costMicroUsd,
								occurred_at_ms: settledAtMs,
							})
							.pipe(Effect.ignore)
						yield* recordSpendAgainstWorkspaceBudgets({
							requestId: input.request_id,
							budgetTargets: reqState.budget_targets,
							workspaceId: sessionState.workspace_id,
							totalTokens,
							costMicroUsd,
							nowMs: settledAtMs,
						})
					}
					if (hasWorkspace && reqState.status === "settled") {
						yield* enforceRunawaySpendAbort({
							sessionId: SessionId.make(input.session_id),
							workspaceId: sessionState.workspace_id,
							agentId: agentIdStr,
							nowMs: reqState.settled_at,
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
		artifactData: (address, call) =>
			fromContent(Effect.flatMap(visitorData, (serve) => serve(address, call))),
		resolveArtifactVersion: (...args) => fromContent(resolveArtifactVersion(...args)),
		resolvePublication: (...args) => fromContent(resolvePublication(...args)),
		authorizePublicationAccess: (token, workspaceId) =>
			fromContent(verifyPublicationApiKey(token, workspaceId)),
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
		sessionArtifactData: (...args) =>
			fromHarness(Effect.flatMap(saves, (service) => service.sessionArtifactData(...args))),
	} satisfies Parameters<typeof ApiWorker.of>[0]
})
