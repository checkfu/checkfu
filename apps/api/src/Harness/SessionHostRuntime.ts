import type { RunnerMounts } from "@checkfu/sdk/Schemas"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { sandboxSession } from "../Workspace/EnvironmentLayers.ts"
import { CALLER_SIGNING_KEYS } from "../Connection/CallerSigning.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Duration from "effect/Duration"
import { PiProviderRuntime, staticPiProviderRuntime } from "../Pi/PiProviderRuntime.ts"
import { MACHINE_IDLE_ENV } from "../Sandbox/Sandboxes.ts"
import type { SessionHostOptions } from "./SessionHostWorker.ts"
import { TRACE_SAMPLING_RATE } from "../Compatibility.ts"
import { Connection, ConnectionLive, ConnectionNetwork } from "../Connection/Connection.do.ts"
import { traceCustody } from "../Webhooks/TraceCustody.ts"
import { CustodyCipher, checkedSweep } from "../Connection/CustodyCipher.ts"
import { apiWorkerWebhookEgressProps } from "../Webhooks/WebhookEgressConfig.ts"
import { CustodyCipherLive, vaultEncryptionEnv } from "../Connection/CustodyCipherLive.ts"
import { allowLoopbackMcp, mcpLocalRuntimeEnv } from "../Connection/McpDestination.ts"
import { OAUTH_CLIENT_REGISTRY } from "../Connection/OAuthClientRegistry.ts"
import { PROVIDER_CREDENTIAL_REGISTRY } from "../Connection/ProviderCredentialRegistry.ts"
import type { ProviderCredentialAdminCalls } from "../Connection/ProviderCredentialRegistry.ts"
import { makeCloudflareDecisionGateway } from "../Judgment/CloudflareDecision.ts"
import { piBrowserBindingProps } from "../Pi/PiBrowserBindings.ts"
import { makePiModelImageSupport } from "../Pi/PiModelImageSupport.ts"
import { piHarnessAiBindingProps } from "../Pi/PiModels.ts"
import { PiSession, PiSessionLive } from "../Pi/PiSession.do.ts"
import { placedStub, placement } from "../Placement.ts"
import { SandboxesCloudflare, sandboxEgress } from "../Sandbox/CloudflareSandboxes.do.ts"
import { EnvironmentWork } from "../SelfHosted/EnvironmentWork.do.ts"
import { prepareOnRunner } from "../SelfHosted/PrepareOnRunner.ts"
import { SelfHostedSandboxesLive } from "../SelfHosted/SelfHostedSandboxes.ts"
import {
	readTurnTelemetryReporter,
	traceRpcEffect,
	turnTelemetryWorkerEnv,
} from "../Sqlite/TurnTelemetry.ts"
import { readMachineStatus } from "../Workspace/ReadMachineStatus.ts"
import { SessionWorkspace, SessionWorkspaceLive } from "../Workspace/SessionWorkspace.do.ts"
import { SessionHostWorker } from "./SessionHost.ts"

type ProviderPolicy = SessionHostOptions["providers"]

export const makeSessionHostEnvProps = (providers: ProviderPolicy, idle?: Duration.Input) =>
	Effect.gen(function* () {
		const aiProps = providers === "environment" ? yield* piHarnessAiBindingProps : { env: {} }
		const browserProps = yield* piBrowserBindingProps
		return {
			...aiProps,
			env: {
				...aiProps.env,
				...(idle === undefined ? {} : { [MACHINE_IDLE_ENV]: `${Duration.toMillis(idle)} millis` }),
				...browserProps.env,
				...(yield* mcpLocalRuntimeEnv),
				...(yield* turnTelemetryWorkerEnv),
				...(yield* vaultEncryptionEnv),
				...(yield* apiWorkerWebhookEgressProps).env,
			},
		}
	})

export const sessionHostRoutes = (
	credentials?: ProviderCredentialAdminCalls,
	providers: ProviderPolicy = "environment",
) =>
	Effect.gen(function* () {
		const where = yield* placement
		const telemetry = yield* readTurnTelemetryReporter
		const piSession = placedStub(yield* PiSession, where)
		const workspace = placedStub(yield* SessionWorkspace, where)
		const connection = placedStub(yield* Connection, where)
		const environmentWork = placedStub(yield* EnvironmentWork, where)
		const cipher = yield* CustodyCipher
		const network = yield* ConnectionNetwork
		const allowLoopback = yield* allowLoopbackMcp
		const decisionGateway =
			providers === "environment"
				? yield* makeCloudflareDecisionGateway(network)
				: { available: Effect.succeed(false), dispatch: () => Effect.succeed(null) }
		const modelAcceptsImages = yield* makePiModelImageSupport
		const providerCredentials = () => connection(PROVIDER_CREDENTIAL_REGISTRY)
		const credentialAdmin: ProviderCredentialAdminCalls = credentials ?? {
			listProviderCredentials: (...args) =>
				Effect.orDie(providerCredentials().listProviderCredentials(...args)),
			getProviderCredential: (...args) =>
				Effect.orDie(providerCredentials().getProviderCredential(...args)),
			createProviderCredential: (...args) =>
				Effect.orDie(providerCredentials().createProviderCredential(...args)),
			updateProviderCredential: (...args) =>
				Effect.orDie(providerCredentials().updateProviderCredential(...args)),
			listProviderModels: (...args) =>
				Effect.orDie(providerCredentials().listProviderModels(...args)),
			deleteProviderCredential: (...args) =>
				Effect.orDie(providerCredentials().deleteProviderCredential(...args)),
			eraseProviderCredentials: (...args) =>
				Effect.orDie(providerCredentials().eraseProviderCredentials(...args)),
			dispatchJudgment: (id, body) =>
				Effect.orDie(providerCredentials().dispatchJudgment(id, body)),
		}
		return SessionHostWorker.of({
			...credentialAdmin,
			dispatchWorkflowModel: (...args) =>
				Effect.orDie(providerCredentials().dispatchWorkflowModel(...args)),
			cloudflareDecisionAvailable: () => decisionGateway.available,
			dispatchCloudflareDecision: decisionGateway.dispatch,
			listOAuthClients: (...args) =>
				Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).listOAuthClients(...args)),
			getOAuthClient: (...args) =>
				Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).getOAuthClient(...args)),
			createOAuthClient: (...args) =>
				Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).createOAuthClient(...args)),
			updateOAuthClient: (...args) =>
				Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).updateOAuthClient(...args)),
			deleteOAuthClient: (...args) =>
				Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).deleteOAuthClient(...args)),
			eraseOAuthClients: (...args) =>
				Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).eraseOAuthClients(...args)),
			oauthClientForService: (...args) =>
				Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).oauthClientForService(...args)),
			recordConnectSignIn: (...args) =>
				Effect.orDie(connection(OAUTH_CLIENT_REGISTRY).recordConnectSignIn(...args)),
			beginConnectSignIn: (vaultId, attempt) =>
				Effect.orDie(connection(vaultId).beginConnectSignIn(attempt)),
			takeConnectSignIn: (vaultId, id, nonce) =>
				Effect.orDie(connection(vaultId).takeConnectSignIn(id, nonce)),
			startMcpAuthorization: (vaultId, request) =>
				Effect.orDie(connection(vaultId).startMcpAuthorization(request)),
			stageMcpAuthorization: (vaultId, ...args) =>
				Effect.orDie(connection(vaultId).stageMcpAuthorization(...args)),
			confirmMcpAuthorization: (vaultId, ...args) =>
				Effect.orDie(connection(vaultId).confirmMcpAuthorization(...args)),
			mcpAuthorizationStatus: (vaultId, credentialId) =>
				Effect.orDie(connection(vaultId).mcpAuthorizationStatus(credentialId)),
			watchPreviews: (conversation) => piSession(conversation).watchPreviews(conversation),
			recoverTurn: (conversation, operationId, segment) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"recoverTurn",
					Effect.orDie(piSession(conversation).recoverTurn(operationId, segment)),
				),
			toolAuthorization: (vault, credential) =>
				Effect.orDie(connection(vault).toolAuthorization(credential)),
			mcpList: (vault, ...args) => Effect.orDie(connection(vault).mcpList(...args)),
			publicMcpList: (url) =>
				Effect.promise(() => import("../Connection/PublicMcpTools.ts")).pipe(
					Effect.flatMap(({ listPublicMcpTools }) => listPublicMcpTools(url, network)),
				),
			mcpCall: (vault, ...args) => Effect.orDie(connection(vault).mcpCall(...args)),
			mcpCancel: (vault, ...args) => Effect.orDie(connection(vault).mcpCancel(...args)),
			apiCall: (vault, ...args) => Effect.orDie(connection(vault).apiCall(...args)),
			apiCallWithFixedHeaders: (vault, ...args) =>
				Effect.orDie(connection(vault).apiCallWithFixedHeaders(...args)),
			mcpEventRpc: (vault, ...args) => Effect.orDie(connection(vault).mcpEventRpc(...args)),
			downloadChannelFile: (vault, ...args) =>
				Effect.orDie(connection(vault).downloadChannelFile(...args)),
			catalogPoll: (vault, ...args) => Effect.orDie(connection(vault).catalogPoll(...args)),
			runTurn: (conversation, request) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"runTurn",
					Effect.orDie(piSession(conversation).runTurn(request)),
				),
			modelAcceptsImages,
			abortTurn: (conversation, operationId) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"abortTurn",
					Effect.orDie(piSession(conversation).abortTurn(operationId)),
				),
			steerTurn: (conversation, operationId, steerOperationId, text) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"steerTurn",
					Effect.orDie(piSession(conversation).steerTurn(operationId, steerOperationId, text)),
				),
			eraseConversation: (conversation) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"eraseConversation",
					Effect.orDie(piSession(conversation).eraseConversation()),
				),
			changeContext: (conversation, change) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"changeContext",
					Effect.orDie(piSession(conversation).changeContext(change)),
				),
			forkConversation: (source, target, cut) =>
				Effect.gen(function* () {
					const messages = yield* traceRpcEffect(
						telemetry,
						"SessionHostWorker",
						"PiSession",
						"exportContext",
						Effect.orDie(piSession(source).exportContext(cut)),
					)
					if (messages === null) {
						return false
					}
					yield* traceRpcEffect(
						telemetry,
						"SessionHostWorker",
						"PiSession",
						"importContext",
						Effect.orDie(piSession(target).importContext(cut.turn, messages)),
					)
					return true
				}),
			browserLiveView: (conversation) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"browserLiveView",
					Effect.orDie(piSession(conversation).browserLiveView()),
				),
			listOutputs: (sessionId, turn) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"listOutputs",
					Effect.orDie(workspace(sessionId).listOutputs(turn)),
				),
			readOutputs: (sessionId, turn, files) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"readOutputs",
					Effect.orDie(workspace(sessionId).readOutputs(turn, files)),
				),
			pauseUsage: (conversation, operationId, pause, segment) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"pauseUsage",
					Effect.orDie(piSession(conversation).pauseUsage(operationId, pause, segment)),
				),
			toolEvents: (conversation, operationId, segment) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"toolEvents",
					Effect.orDie(piSession(conversation).toolEvents(operationId, segment)),
				),
			answerCall: (conversation, toolUseId, answer) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"answerCall",
					Effect.orDie(piSession(conversation).answerCall(toolUseId, answer)),
				),
			customToolFaults: (tools, taken) =>
				Effect.promise(() => import("@checkfu/pi/openapi")).pipe(
					Effect.map(({ customToolFaults }) => customToolFaults(tools, taken)),
				),
			gradeJsonReply: (reply, schema) =>
				Effect.promise(() => import("@checkfu/pi/openapi")).pipe(
					Effect.map(({ gradeReply }) => {
						const grade = gradeReply(reply, schema)
						return grade.status === "valid"
							? { status: "valid" as const }
							: { status: "invalid" as const, errors: grade.errors }
					}),
				),
			importOpenApi: (document, include, options) =>
				Effect.promise(() => import("../OpenApi/OpenApiImport.ts")).pipe(
					Effect.flatMap(({ importOpenApi }) => importOpenApi(document, include, options)),
					Effect.map((imported) => ({ _tag: "imported" as const, imported })),
					Effect.catchTag("OpenApiImportError", ({ reason, message }) =>
						Effect.succeed({ _tag: "refused" as const, reason, message }),
					),
				),
			...traceCustody(cipher, (endpoint, headers, body, protocol) =>
				Effect.gen(function* () {
					const { sendTrace } = yield* Effect.promise(() => import("../Webhooks/TraceDelivery.ts"))
					return yield* sendTrace(endpoint, headers, body, protocol)
				}),
			),
			machineStatus: (id) => readMachineStatus(workspace(id), id),
			environmentBuild: (id, config, action) =>
				Effect.orDie(workspace(`build-${id}`).environmentBuild(id, config, action)),
			prepareWorkspace: (
				sessionId,
				token,
				repositories,
				config,
				environmentId,
				gitIdentity,
				session,
			) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"prepare",
					Effect.suspend(() => {
						const prepare = (mounts?: RunnerMounts) =>
							workspace(sessionId).prepare(
								token,
								repositories,
								config,
								environmentId,
								gitIdentity,
								mounts,
								session,
							)
						return config?.type === "self_hosted"
							? prepareOnRunner(environmentWork(environmentId).runner(sessionId), prepare)
							: prepare()
					}).pipe(Effect.orDie),
				),
			leaseWork: (environmentId, runner, capacity, waitMs, mounts) =>
				Effect.orDie(environmentWork(environmentId).lease(runner, capacity, waitMs, mounts)),
			environmentRunner: (environmentId) => Effect.orDie(environmentWork(environmentId).runner()),
			heartbeatWork: (environmentId, runner, leased, stopping, notReceived) =>
				Effect.orDie(
					environmentWork(environmentId).heartbeat(runner, leased, stopping, notReceived),
				),
			leasedWork: (environmentId, item) =>
				Effect.orDie(environmentWork(environmentId).leased(item)),
			reportWork: (environmentId, runner, item, result) =>
				Effect.orDie(environmentWork(environmentId).result(runner, item, result)),
			storeRepositoryToken: (sessionId, resourceId, token, replace) =>
				Effect.orDie(workspace(sessionId).storeRepositoryToken(resourceId, token, replace)),
			interruptWorkspace: (sessionId, token) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"interrupt",
					Effect.orDie(workspace(sessionId).interrupt(token)),
				),
			checkpointWorkspace: (sessionId, token) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"checkpoint",
					Effect.orDie(workspace(sessionId).checkpoint(token)),
				),
			verifyWorkspace: (sessionId, token, step) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"verify",
					Effect.orDie(workspace(sessionId).verify(token, step)),
				),
			editWorkspaceFile: (sessionId, token, edit) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"editFile",
					Effect.orDie(workspace(sessionId).editFile(token, edit)),
				),
			workspaceProcess: (sessionId, token, call) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"process",
					Effect.orDie(workspace(sessionId).process(token, call)),
				),
			restoreWorkspace: (sessionId, commitId, turn) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"restore",
					Effect.orDie(workspace(sessionId).restore(commitId, turn)),
				),
			discardWorkspace: (sessionId) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"discard",
					Effect.orDie(workspace(sessionId).discard(sessionId)),
				),
			readSkill: (markdown) =>
				Effect.promise(() =>
					import("../Skills/ReadSkill.ts").then(({ readSkill }) => readSkill(markdown)),
				),
			relayWorkspaceEgress: (sessionId, request) =>
				Effect.orDie(workspace(sessionId).fetch(HttpServerRequest.fromWeb(request))).pipe(
					Effect.map(HttpServerResponse.toWeb),
				),
			fetch: yield* sandboxEgress((key, request) =>
				Effect.orDie(workspace(sandboxSession(key)).fetch(request)),
			),
			putSecret: (vaultId, credentialId, secret, mode) =>
				Effect.orDie(connection(vaultId).putSecret(credentialId, secret, mode)),
			putOAuthSecret: (vaultId, credentialId, auth, grant, mode) =>
				Effect.orDie(connection(vaultId).putOAuthSecret(credentialId, auth, grant, mode)),
			oauthSummary: (vaultId, credentialId) =>
				Effect.orDie(connection(vaultId).oauthSummary(credentialId)),
			eraseSecret: (vaultId, credentialId) =>
				Effect.orDie(connection(vaultId).eraseSecret(credentialId)),
			sealVault: (vaultId) => Effect.orDie(connection(vaultId).seal()),
			callerPublicKeys: () => Effect.orDie(connection(CALLER_SIGNING_KEYS).callerPublicKeys()),
			callToolUrl: (call) =>
				Effect.promise(() => import("../Connection/ToolUrlCall.ts")).pipe(
					Effect.flatMap(({ callToolUrl }) =>
						callToolUrl(call, {
							network,
							allowLoopback,
							sign: (claims) =>
								Effect.orDie(connection(CALLER_SIGNING_KEYS).signCallerToken(claims)),
							vaultCall: (vaultId, credentialId, request, callId, responseLimit) =>
								Effect.orDie(
									connection(vaultId).apiCall(
										credentialId,
										request,
										callId,
										undefined,
										responseLimit,
									),
								),
						}),
					),
				),
			rewrapVaultSecrets: (vaultId, direction) =>
				connection(vaultId)
					.rewrapSecrets(direction)
					.pipe(
						Effect.map((result) => checkedSweep(cipher, result)),
						Effect.orDie,
					),
			rewrapWorkspaceTokens: (sessionId, direction) =>
				workspace(sessionId)
					.rewrapRepositoryTokens(direction)
					.pipe(
						Effect.map((result) => checkedSweep(cipher, result)),
						Effect.orDie,
					),
		})
	})

export const makeSessionHostImplementation = (providers: ProviderPolicy) =>
	sessionHostRoutes(undefined, providers).pipe(
		Effect.provide(
			Layer.mergeAll(
				Layer.provideMerge(
					providers === "environment"
						? PiSessionLive
						: Layer.provide(
								PiSessionLive,
								Layer.succeed(PiProviderRuntime, staticPiProviderRuntime({ env: {} })),
							),
					Layer.provide(SessionWorkspaceLive, [SandboxesCloudflare, SelfHostedSandboxesLive]),
				),
				Cloudflare.Telemetry({ headSamplingRate: TRACE_SAMPLING_RATE }),
			).pipe(Layer.provideMerge(ConnectionLive), Layer.provideMerge(CustodyCipherLive)),
		),
	)

export const sessionHostImplementation = makeSessionHostImplementation("environment")
