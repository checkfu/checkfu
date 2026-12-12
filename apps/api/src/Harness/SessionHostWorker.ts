import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { TRACE_SAMPLING_RATE, TURN_WORKER_PROPS } from "../Compatibility.ts"
import { Connection, ConnectionLive, ConnectionNetwork } from "../Connection/Connection.do.ts"
import { CustodyCipherLive, vaultEncryptionEnv } from "../Connection/CustodyCipherLive.ts"
import { mcpLocalRuntimeEnv } from "../Connection/McpDestination.ts"
import { listPublicMcpTools } from "../Connection/PublicMcpTools.ts"
import { PROVIDER_CREDENTIAL_REGISTRY } from "../Connection/ProviderCredentialRegistry.ts"
import type { ProviderCredentialAdminCalls } from "../Connection/ProviderCredentialRegistry.ts"
import { placedStub, placement } from "../Placement.ts"
import { SessionHostWorker } from "./SessionHost.ts"
import { piHarnessAiBindingProps } from "../Pi/PiModels.ts"
import { makePiModelImageSupport } from "../Pi/PiModelImageSupport.ts"
import { SandboxesCloudflare, sandboxEgress } from "../Sandbox/CloudflareSandboxes.do.ts"
import { readSkill } from "../Skills/ReadSkill.ts"
import { SessionWorkspace, SessionWorkspaceLive } from "../Workspace/SessionWorkspace.do.ts"
import { EnvironmentWork } from "../SelfHosted/EnvironmentWork.do.ts"
import { SelfHostedSandboxesLive } from "../SelfHosted/SelfHostedSandboxes.ts"
import { PiSession, PiSessionLive } from "../Pi/PiSession.do.ts"
import { customToolFaults } from "@checkfu/pi/openapi"
import { makeCloudflareDecisionGateway } from "../Judgment/CloudflareDecision.ts"
import {
	readTurnTelemetryReporter,
	traceRpcEffect,
	turnTelemetryWorkerEnv,
} from "../Sqlite/TurnTelemetry.ts"

export const SESSION_HOST_WORKER_PROPS = {
	...TURN_WORKER_PROPS,
	main: import.meta.url,
	workersDev: false,
	observability: {
		...TURN_WORKER_PROPS.observability,
		logs: { enabled: true, invocationLogs: false },
	},
	dev: { port: 1339 },
} satisfies Cloudflare.WorkerProps

export const sessionHostRoutes = (credentials?: ProviderCredentialAdminCalls) =>
	Effect.gen(function* () {
		const where = yield* placement
		const telemetry = yield* readTurnTelemetryReporter
		const piSession = placedStub(yield* PiSession, where)
		const workspace = placedStub(yield* SessionWorkspace, where)
		const connection = placedStub(yield* Connection, where)
		const environmentWork = placedStub(yield* EnvironmentWork, where)
		const network = yield* ConnectionNetwork
		const decisionGateway = yield* makeCloudflareDecisionGateway(network)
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
			deleteProviderCredential: (...args) =>
				Effect.orDie(providerCredentials().deleteProviderCredential(...args)),
			dispatchJudgment: (id, body) =>
				Effect.orDie(providerCredentials().dispatchJudgment(id, body)),
		}
		return SessionHostWorker.of({
			...credentialAdmin,
			dispatchWorkflowModel: (...args) =>
				Effect.orDie(providerCredentials().dispatchWorkflowModel(...args)),
			cloudflareDecisionAvailable: () => decisionGateway.available,
			dispatchCloudflareDecision: decisionGateway.dispatch,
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
			closeUnsubmittedTurn: (conversation, operationId) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"closeUnsubmittedTurn",
					Effect.orDie(piSession(conversation).closeUnsubmittedTurn(operationId)),
				),
			toolAuthorization: (vault, credential) =>
				Effect.orDie(connection(vault).toolAuthorization(credential)),
			mcpList: (vault, ...args) => Effect.orDie(connection(vault).mcpList(...args)),
			publicMcpList: (url) => listPublicMcpTools(url, network),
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
			eraseConversation: (conversation) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"eraseConversation",
					Effect.orDie(piSession(conversation).eraseConversation()),
				),
			enterHarnessWorkspace: (session, token) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"enter",
					Effect.orDie(workspace(session).enter(token)),
				),
			runHarnessWorkspaceTool: (session, call, token, taskId) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"runTool",
					Effect.orDie(workspace(session).runTool(call, token, taskId)),
				),
			stopHarnessWorkspaceTask: (session, token, taskId) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"stopTask",
					Effect.orDie(workspace(session).stopTask(token, taskId)),
				),
			saveToolResultFiles: (session, files, token, taskId) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"saveToolResultFiles",
					Effect.orDie(workspace(session).saveToolResultFiles(files, token, taskId)),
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
			answerCall: (conversation, toolUseId, answer) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"PiSession",
					"answerCall",
					Effect.orDie(piSession(conversation).answerCall(toolUseId, answer)),
				),
			customToolFaults: (tools, taken) => Effect.sync(() => customToolFaults(tools, taken)),
			importOpenApi: (document, include, options) =>
				Effect.promise(() => import("../OpenApi/OpenApiImport.ts")).pipe(
					Effect.flatMap(({ importOpenApi }) => importOpenApi(document, include, options)),
					Effect.map((imported) => ({ _tag: "imported" as const, imported })),
					Effect.catchTag("OpenApiImportError", ({ reason, message }) =>
						Effect.succeed({ _tag: "refused" as const, reason, message }),
					),
				),
			prepareWorkspace: (sessionId, token, repositories, config, environmentId) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"prepare",
					Effect.orDie(workspace(sessionId).prepare(token, repositories, config, environmentId)),
				),
			leaseWork: (environmentId, runner, capacity, waitMs) =>
				Effect.orDie(environmentWork(environmentId).lease(runner, capacity, waitMs)),
			heartbeatWork: (environmentId, runner, leased) =>
				Effect.orDie(environmentWork(environmentId).heartbeat(runner, leased)),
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
			discardWorkspace: (sessionId) =>
				traceRpcEffect(
					telemetry,
					"SessionHostWorker",
					"SessionWorkspace",
					"discard",
					Effect.orDie(workspace(sessionId).discard(sessionId)),
				),
			readSkill: (markdown) => Effect.promise(() => readSkill(markdown)),
			fetch: yield* sandboxEgress((sessionId, request) =>
				Effect.orDie(workspace(sessionId).fetch(request)),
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
			rewrapVaultSecrets: (vaultId, direction) =>
				Effect.orDie(connection(vaultId).rewrapSecrets(direction)),
			rewrapWorkspaceTokens: (sessionId, direction) =>
				Effect.orDie(workspace(sessionId).rewrapRepositoryTokens(direction)),
		})
	})

export const sessionHostImplementation = sessionHostRoutes().pipe(
	Effect.provide(
		Layer.mergeAll(
			Layer.provideMerge(
				PiSessionLive,
				Layer.provide(SessionWorkspaceLive, [SandboxesCloudflare, SelfHostedSandboxesLive]),
			),
			Cloudflare.Telemetry({ headSamplingRate: TRACE_SAMPLING_RATE }),
		).pipe(Layer.provideMerge(ConnectionLive), Layer.provide(CustodyCipherLive)),
	),
)

export default SessionHostWorker.make(
	Effect.gen(function* () {
		const aiProps = yield* piHarnessAiBindingProps
		return {
			...SESSION_HOST_WORKER_PROPS,
			...aiProps,
			env: {
				...aiProps.env,
				...(yield* mcpLocalRuntimeEnv),
				...(yield* turnTelemetryWorkerEnv),
				...(yield* vaultEncryptionEnv),
			},
		}
	}),
	sessionHostImplementation,
)
