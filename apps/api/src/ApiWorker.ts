import { MachineCredentialAccess } from "./MachineCredentialAccess.ts"
import { SessionPreviewSource } from "./Http/SessionPreviewSource.ts"
import { Session } from "@checkfu/domain/Session/Session.aggregate"
import { MarkSessionModelSpendBlocked } from "@checkfu/domain/Session/SetSessionModelSpendLimit.command"
import type { ModelSpendStopReason } from "@checkfu/domain/Session/SetSessionModelSpendLimit.command"
import { AlternateHarnessWorker } from "./Harness/AlternateHarness.ts"
import { BeginModelUsage, SettleModelUsage } from "@checkfu/domain/Usage/RecordModelUsage.command"
import {
	BeginModelUsageDecision,
	SettleModelUsageDecision,
} from "@checkfu/domain/Usage/RecordModelUsage.decision"
import { ModelPricingSnapshot } from "@checkfu/sdk/ModelUsageLedger"
import { fileURLToPath } from "node:url"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Vaults, VaultsHandlersLive } from "@checkfu/domain/Vaults.model"
import * as Alchemy from "alchemy"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Cause from "effect/Cause"
import * as Config from "effect/Config"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Mac from "effect/crypto/Mac"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import { Checkfu, CheckfuHandlersLive } from "@checkfu/domain/Checkfu.model"
import { Webhooks, WebhooksHandlersLive } from "@checkfu/domain/Webhooks.model"
import { COMPATIBILITY_DATE, TRACE_SAMPLING_RATE } from "./Compatibility.ts"
import {
	ConnectionCallFailed,
	ConnectionExecutor,
	CredentialSecretsLive,
	credentialAccessInVault,
} from "./Connection/CredentialCustody.ts"
import { ProviderCredentialRegistry } from "./Connection/ProviderCredentialRegistry.ts"
import { InboundObjectsLive } from "./Incoming/InboundObjects.ts"
import { InboundSecretsLive } from "./Incoming/InboundSecrets.ts"
import { ApiWorker, calledBy } from "./Api.ts"
import { OwnerOAuthApi } from "./Connection/OwnerOAuthApi.ts"
import type { ApiCaller } from "./Api.ts"
import { customDomains } from "./CustomDomain.ts"
import { OutputsSaverLive } from "./Files/OutputsSaverLive.ts"
import { SessionInputsLive } from "./Http/SessionInputs.ts"
import { SYSTEM_ONE_KEY_ENV, SystemOneJudgmentLive } from "./Judgment/SystemOne.ts"
import { optionalSecret } from "./Secrets.ts"
import { AutomationHttpLive } from "./Workflow/AutomationHttp.ts"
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
import { D1ListingStore } from "./D1ListingStore.ts"
import { ViewEventsOverObjectSockets } from "./Http/ObjectSocketEvents.ts"
import { WebhookListingQueryLive, vaultListingQueriesFrom } from "./Http/Listing.ts"
import { HealthTracerDisabledWhen, makeApiHandler } from "./Http/Router.ts"
import { apiCustomHarnessEnv } from "./Harness/CustomHarnessDeployment.ts"
import { apiWorkerCustomProvidersProps } from "./Pi/PiCatalog.ts"
import { CustomToolFaults, OpenApiImporter } from "./Http/ToolSchemas.ts"
import { previewOpenApiToolset } from "./Http/OpenApiTools.ts"
import { SessionHarnessLive } from "./Harness/SessionHarness.ts"
import { TurnExecutorLive } from "./Harness/TurnExecutor.ts"
import { putSecretArguments } from "./Harness/SessionHostCalls.ts"
import { harnessCall } from "./HarnessCall.ts"
import { OpenApiImportError } from "@checkfu/cloudflare-harnesses/openapi"
import { SessionHostWorker, TURN_CODE_UPDATE_STRATEGY } from "./Harness/SessionHost.ts"
import { PlacedDurableObjects, PlacedObjectHost } from "./PlacedDurableObjects.ts"
import { readRetainedWebhookRows } from "./Webhooks/RetainedWebhookSql.ts"
import { makeWebhookDeliveryStoreObjects } from "./Webhooks/WebhookDeliverer.ts"
import { WebhookEventsLive } from "./Webhooks/WebhookEventsLive.ts"
import { WebhookFanoutContinuationObjects } from "./Webhooks/WebhookFanout.ts"
import { WebhookSigningMasterKeyLive } from "./Webhooks/WebhookSigning.ts"
import { SessionArtifactAccess } from "./SessionArtifactAccess.ts"
import { SessionMemoryAccess } from "./SessionMemoryAccess.ts"
import { SkillReader } from "./Skills/SkillReader.ts"
import { SessionWorkspaces } from "./Workspace/SessionWorkspaces.ts"

const decodeUsagePricing = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelPricingSnapshot), {
	onExcessProperty: "error",
})

const SessionWorkspacesLive = Layer.effect(
	SessionWorkspaces,
	Effect.gen(function* () {
		const harness = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		return {
			prepareWorkspace: (sessionId, token, repositories, hosts, config) =>
				harnessCall(
					Effect.suspend(() =>
						harness.prepareWorkspace(sessionId, token, repositories, hosts, config),
					),
				).pipe(Effect.withSpan("SessionWorkspaces.prepareWorkspace")),
			storeRepositoryToken: (sessionId, resourceId, token, replace) =>
				harnessCall(
					Effect.suspend(() => harness.storeRepositoryToken(sessionId, resourceId, token, replace)),
				).pipe(Effect.withSpan("SessionWorkspaces.storeRepositoryToken")),
			interruptWorkspace: (sessionId, token) =>
				harnessCall(Effect.suspend(() => harness.interruptWorkspace(sessionId, token))).pipe(
					Effect.withSpan("SessionWorkspaces.interruptWorkspace"),
				),
			listOutputs: (sessionId, turn) =>
				harnessCall(Effect.suspend(() => harness.listOutputs(sessionId, turn))).pipe(
					Effect.withSpan("SessionWorkspaces.listOutputs"),
				),
			readOutputs: (sessionId, turn, files) =>
				harnessCall(Effect.suspend(() => harness.readOutputs(sessionId, turn, files))).pipe(
					Effect.withSpan("SessionWorkspaces.readOutputs"),
				),
			discardWorkspace: (sessionId) =>
				harnessCall(Effect.suspend(() => harness.discardWorkspace(sessionId))).pipe(
					Effect.withSpan("SessionWorkspaces.discardWorkspace"),
				),
		}
	}),
)

const ArtifactStoreLive = ArtifactStoreR2.pipe(
	Layer.provide(ArtifactObjectsLive),
	Layer.provide([Cloudflare.R2.ReadBucketBinding, Cloudflare.R2.ReadWriteBucketBinding]),
)

const ArtifactDatabaseLive = ArtifactDatabaseDurable.pipe(Layer.provide(ArtifactDataObjectsLive))

const FileStoreLive = FileStoreR2.pipe(
	Layer.provide(FileObjectsLive),
	Layer.provide([Cloudflare.R2.ReadBucketBinding, Cloudflare.R2.ReadWriteBucketBinding]),
)

const connectionCall = <A, E, R>(
	call: Effect.Effect<A, E, R>,
): Effect.Effect<A, ConnectionCallFailed, R> =>
	Effect.catchCause(call, (cause): Effect.Effect<never, ConnectionCallFailed> =>
		Cause.hasInterruptsOnly(cause)
			? Effect.interrupt
			: Effect.fail(new ConnectionCallFailed({ cause })),
	)

const ConnectionExecutorLive = Layer.effect(
	ConnectionExecutor,
	Effect.gen(function* () {
		const harness = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		return {
			put: (vaultId, credentialId, secret, mode) =>
				connectionCall(
					Effect.suspend(() =>
						harness.putSecret(...putSecretArguments(vaultId, credentialId, secret, mode)),
					),
				).pipe(Effect.withSpan("Connection.put")),
			erase: (vaultId, credentialId) =>
				connectionCall(Effect.suspend(() => harness.eraseSecret(vaultId, credentialId))).pipe(
					Effect.withSpan("Connection.erase"),
				),
			seal: (vaultId) =>
				connectionCall(Effect.suspend(() => harness.sealVault(vaultId))).pipe(
					Effect.withSpan("Connection.seal"),
				),
		}
	}),
)

const ProviderCredentialRegistryLive = Layer.effect(
	ProviderCredentialRegistry,
	Cloudflare.Workers.bindWorker(SessionHostWorker),
)

const CustomToolFaultsLive = Layer.effect(
	CustomToolFaults,
	Effect.gen(function* () {
		const harness = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		return (tools, taken) =>
			harnessCall(Effect.suspend(() => harness.customToolFaults(tools, taken))).pipe(
				Effect.mapError(() => ({ _tag: "CustomToolsUncheckable" as const })),
				Effect.withSpan("PiHarness.customToolFaults"),
			)
	}),
)

const OpenApiImporterLive = Layer.effect(
	OpenApiImporter,
	Effect.gen(function* () {
		const harness = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		return (document, include, options) =>
			harnessCall(Effect.suspend(() => harness.importOpenApi(document, include, options))).pipe(
				Effect.mapError(() => ({ _tag: "OpenApiImportUnavailable" as const })),
				Effect.flatMap((outcome) =>
					outcome._tag === "imported"
						? Effect.succeed(outcome.imported)
						: Effect.fail(
								new OpenApiImportError({ reason: outcome.reason, message: outcome.message }),
							),
				),
				Effect.withSpan("PiHarness.importOpenApi"),
			)
	}),
)

const ListingLive = D1ListingStore.pipe(Layer.provide(Cloudflare.D1.QueryDatabaseBinding))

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

const VaultsLive = Vaults.layer(
	VaultsHandlersLive.pipe(Layer.provide(ListingLive), Layer.provide(WebhookEventsRuntimeLive)),
	{
		legacyData: false,
	},
).pipe(
	Layer.provideMerge(CredentialSecretsLive),
	Layer.provide(ConnectionExecutorLive),
	Layer.provide(PlacedDurableObjects),
)

const SkillReaderLive = Layer.effect(
	SkillReader,
	Effect.gen(function* () {
		const harness = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		return {
			read: (markdown: string) =>
				harnessCall(Effect.suspend(() => harness.readSkill(markdown))).pipe(
					Effect.withSpan("PiHarness.readSkill"),
					Effect.orDie,
				),
		}
	}),
)

const CheckfuLive = Checkfu.layer(
	CheckfuHandlersLive.pipe(
		Layer.provide(SessionHarnessLive.pipe(Layer.provide(VaultsLive))),
		Layer.provide(OutputsSaverLive),
		Layer.provide(
			SessionInputsLive.pipe(Layer.provide(VaultsLive), Layer.provide(SkillReaderLive)),
		),
		Layer.provide(SystemOneJudgmentLive.pipe(Layer.provide(ProviderCredentialRegistryLive))),
		Layer.provide(AutomationHttpLive),
		Layer.provide(AutomationCodeLive),
		Layer.provide(AutomationToolLive),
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
)

const PreviewSourceLive = Layer.effect(
	SessionPreviewSource,
	Effect.gen(function* () {
		const pi = yield* Cloudflare.Workers.bindWorker(SessionHostWorker)
		const alternate = yield* Cloudflare.Workers.bindWorker(AlternateHarnessWorker)
		return (id, harness) => (harness === "pi" ? pi : alternate).watchPreviews(id)
	}),
)

export const ApiWorkerLive = Layer.mergeAll(
	WebhooksLive,
	WebhookListingLive,
	WebhookDeliveriesLive,
	WebhookMasterKeyLive,
	PreviewSourceLive,
	VaultsLive,
	vaultListingQueriesFrom(VaultsLive),
	CheckfuLive,
	ArtifactStoreLive,
	ArtifactDatabaseLive,
	DataThrottleLive,
	FileStoreLive,
	CustomToolFaultsLive,
	OpenApiImporterLive,
	ProviderCredentialRegistryLive,
	AutomationToolCatalogLive,
	InboundObjectsLive.pipe(Layer.provide([CheckfuLive, PlacedObjectHost, InboundSecretsLive])),
	Layer.succeed(ViewEventsOverObjectSockets, true),
	ArtifactLinksLive.pipe(Layer.provide(Mac.layerWebCrypto)),
	HarnessLive,
	Cloudflare.Telemetry({ headSamplingRate: TRACE_SAMPLING_RATE }),
	Alchemy.Telemetry.layer(HealthTracerDisabledWhen),
	Mac.layerWebCrypto,
).pipe(
	Layer.provideMerge(SkillReaderLive),
	Layer.provideMerge(Digest.layerWebCrypto),
	Layer.provideMerge(SecureRandom.layerWebCrypto),
)

export const API_WORKER_PROPS = {
	main: import.meta.url,
	compatibility: {
		date: COMPATIBILITY_DATE,
		flags: ["global_fetch_strictly_public"],
	},
	codeUpdateStrategy: TURN_CODE_UPDATE_STRATEGY,
	assets: fileURLToPath(new URL("../public", import.meta.url)),
	observability: {
		enabled: true,
		issues: { enabled: true },
	},
} satisfies Cloudflare.WorkerProps

export const apiWorkerProps = Effect.gen(function* () {
	const { api } = yield* customDomains
	const revision = yield* Config.option(Config.String("CHECKFU_DEPLOY_SOURCE_REVISION"))
	const customCatalogProps = yield* apiWorkerCustomProvidersProps
	const { apiWorkerWebhookEgressProps } = yield* Effect.promise(
		() => import("./Webhooks/WebhookEgressConfig.ts"),
	)
	const webhookEgressProps = yield* apiWorkerWebhookEgressProps
	const systemOneKey = yield* optionalSecret(SYSTEM_ONE_KEY_ENV)
	const mergedEnv = {
		...(Option.isSome(revision) ? { CHECKFU_DEPLOY_SOURCE_REVISION: revision.value } : {}),
		...(yield* apiCustomHarnessEnv),
		...customCatalogProps.env,
		...webhookEgressProps.env,
		...(systemOneKey === null ? {} : { [SYSTEM_ONE_KEY_ENV]: systemOneKey }),
	}
	return {
		...API_WORKER_PROPS,
		...api,
		...(Object.keys(mergedEnv).length === 0 ? {} : { env: mergedEnv }),
	}
})

export const apiWorkerImplementation = Effect.gen(function* () {
	const scope = Option.getOrUndefined(yield* Effect.serviceOption(Scope.Scope))
	if (scope === undefined) {
		return yield* Effect.die(new Error("ApiWorker requires an owning instance Scope."))
	}
	const services = yield* Layer.buildWithScope(ApiWorkerLive, scope)
	const handler = yield* makeApiHandler.pipe(
		Scope.provide(scope),
		Effect.provide(services),
		Effect.provideService(RuntimeContext, yield* Cloudflare.Worker),
	)
	const memory = yield* SessionMemoryAccess.pipe(Effect.provide(services))
	const machineCredentials = yield* MachineCredentialAccess.pipe(Effect.provide(services))
	const artifacts = yield* SessionArtifactAccess.pipe(Effect.provide(services))
	const saves = yield* Effect.cached(
		Effect.promise(() => import("./SessionArtifactSaves.ts")).pipe(
			Effect.flatMap(({ SessionArtifactSaves }) => SessionArtifactSaves),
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
	const runtime = yield* Cloudflare.Worker
	const from =
		(caller: ApiCaller) =>
		<A, E>(call: Effect.Effect<A, E>) =>
			calledBy(caller)(call).pipe(Effect.provideService(RuntimeContext, runtime))
	const fromHarness = from("harness")
	const fromContent = from("content")
	const oauth = yield* OwnerOAuthApi.pipe(Effect.provide(services))
	return ApiWorker.of({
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
		...handler,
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
					Effect.orElseSucceed(() => ({ ok: false as const })),
				),
			),
		settleModelUsage: (input) =>
			fromHarness(
				Effect.gen(function* () {
					const decision = yield* SettleModelUsageDecision
					yield* decision.send(new SettleModelUsage(input))
					return { ok: true as const }
				}).pipe(
					Effect.provide(services),
					Effect.orElseSucceed(() => ({ ok: false as const })),
				),
			),
		credentialAccess: (vaultId, credentialId) =>
			fromHarness(credentialAccessInVault(vaultId, credentialId).pipe(Effect.provide(services))),
		machineCredentials: (sessionId) => fromHarness(machineCredentials(sessionId)),
		artifactData: (address, call) =>
			fromContent(Effect.flatMap(visitorData, (serve) => serve(address, call))),
		resolveArtifactVersion: (...args) => fromContent(resolveArtifactVersion(...args)),
		resolvePublication: (...args) => fromContent(resolvePublication(...args)),
		memoryMounts: (sessionId) => fromHarness(Effect.orDie(memory.memoryMounts(sessionId))),
		memoryList: (sessionId, name, after) =>
			fromHarness(Effect.orDie(memory.memoryList(sessionId, name, after))),
		memoryStat: (sessionId, name, path) =>
			fromHarness(Effect.orDie(memory.memoryStat(sessionId, name, path))),
		memoryRead: (sessionId, name, path) =>
			fromHarness(Effect.orDie(memory.memoryRead(sessionId, name, path))),
		memoryReadRange: (sessionId, name, path, range) =>
			fromHarness(Effect.orDie(memory.memoryReadRange(sessionId, name, path, range))),
		memoryWrite: (sessionId, name, path, content, exclusive) =>
			fromHarness(Effect.orDie(memory.memoryWrite(sessionId, name, path, content, exclusive))),
		memoryRemove: (sessionId, name, path, expected) =>
			fromHarness(Effect.orDie(memory.memoryRemove(sessionId, name, path, expected))),
		artifactMounts: (sessionId) => fromHarness(Effect.orDie(artifacts.artifactMounts(sessionId))),
		artifactFiles: (sessionId, mountPath, path) =>
			fromHarness(Effect.orDie(artifacts.artifactFiles(sessionId, mountPath, path))),
		artifactRead: (sessionId, mountPath, path, offset, length) =>
			fromHarness(Effect.orDie(artifacts.artifactRead(sessionId, mountPath, path, offset, length))),
		sessionArtifactSourceCheck: (...args) =>
			fromHarness(Effect.flatMap(saves, (service) => service.sessionArtifactSourceCheck(...args))),
		sessionFileSave: (...args) =>
			fromHarness(Effect.flatMap(saves, (service) => service.sessionFileSave(...args))),
		sessionArtifactSave: (...args) =>
			fromHarness(Effect.flatMap(saves, (service) => service.sessionArtifactSave(...args))),
		sessionArtifactData: (...args) =>
			fromHarness(Effect.flatMap(saves, (service) => service.sessionArtifactData(...args))),
	})
})

export default ApiWorker.make(apiWorkerProps, apiWorkerImplementation)
