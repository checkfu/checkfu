import * as Workers from "@alchemy.run/cloudflare/Workers"
import { OpenApiImportError } from "@checkfu/pi/openapi"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { ConnectionCallFailed, ConnectionExecutor } from "../Connection/CredentialCustody.ts"
import { CustodyRewrapper } from "../Connection/CustodyRewrapper.ts"
import { harnessCall } from "../HarnessCall.ts"
import { ModelImageSupport } from "../Session/ModelImageSupport.ts"
import { SessionBrowserSource } from "../Http/SessionBrowserSource.ts"
import { SessionPreviewSource } from "../Http/SessionPreviewSource.ts"
import { CustomToolFaults, JsonReplyGrader, OpenApiImporter } from "../Http/ToolSchemas.ts"
import { CloudflareDecisionGateway } from "../Judgment/CloudflareDecisionGateway.ts"
import { SkillReader } from "../Skills/SkillReader.ts"
import { TraceTransport } from "../Webhooks/TraceTransport.ts"
import { SessionWorkspaces } from "../Workspace/SessionWorkspaces.ts"
import { RunnerWork } from "../SelfHosted/RunnerWork.ts"
import { WorkspaceRelay, WorkspaceRelayFailed } from "../SelfHosted/WorkspaceRelay.ts"
import { readTurnTelemetryReporter, traceRpcEffect } from "../Sqlite/TurnTelemetry.ts"
import { SessionHostWorker } from "./SessionHost.ts"

export const CloudflareDecisionGatewayLive = Layer.effect(
	CloudflareDecisionGateway,
	Effect.gen(function* () {
		const harness = yield* Workers.bindWorker(SessionHostWorker)
		return {
			available: harnessCall(Effect.suspend(() => harness.cloudflareDecisionAvailable())),
			dispatch: (model, input) =>
				harnessCall(Effect.suspend(() => harness.dispatchCloudflareDecision(model, input))),
		}
	}),
)

export const TraceTransportLive = Layer.effect(
	TraceTransport,
	Effect.gen(function* () {
		const harness = yield* Workers.bindWorker(SessionHostWorker)
		return {
			sealTraceHeaders: (...args) =>
				harnessCall(Effect.suspend(() => harness.sealTraceHeaders(...args))).pipe(
					Effect.orElseSucceed(() => null),
				),
			rewrapTraceHeaders: (...args) =>
				Effect.orDie(Effect.suspend(() => harness.rewrapTraceHeaders(...args))),
			sendTrace: (...args) =>
				harnessCall(Effect.suspend(() => harness.sendTrace(...args))).pipe(
					Effect.orElseSucceed(() => null),
				),
		}
	}),
)
export const SessionWorkspacesLive = Layer.effect(
	SessionWorkspaces,
	Effect.gen(function* () {
		const telemetry = yield* readTurnTelemetryReporter
		const harness = yield* Workers.bindWorker(SessionHostWorker)
		return {
			machineStatus: (id) => harnessCall(Effect.suspend(() => harness.machineStatus(id))),
			environmentBuild: (id, config, action) =>
				harnessCall(Effect.suspend(() => harness.environmentBuild(id, config, action))),
			prepareWorkspace: (...args) =>
				harnessCall(
					traceRpcEffect(
						telemetry,
						"ApiWorker",
						"SessionHostWorker",
						"prepareWorkspace",
						Effect.suspend(() => harness.prepareWorkspace(...args)),
					),
				).pipe(Effect.withSpan("SessionWorkspaces.prepareWorkspace")),
			storeRepositoryToken: (sessionId, resourceId, token, replace) =>
				harnessCall(
					traceRpcEffect(
						telemetry,
						"ApiWorker",
						"SessionHostWorker",
						"storeRepositoryToken",
						Effect.suspend(() =>
							harness.storeRepositoryToken(sessionId, resourceId, token, replace),
						),
					),
				).pipe(Effect.withSpan("SessionWorkspaces.storeRepositoryToken")),
			interruptWorkspace: (sessionId, token) =>
				harnessCall(
					traceRpcEffect(
						telemetry,
						"ApiWorker",
						"SessionHostWorker",
						"interruptWorkspace",
						Effect.suspend(() => harness.interruptWorkspace(sessionId, token)),
					),
				).pipe(Effect.withSpan("SessionWorkspaces.interruptWorkspace")),
			checkpointWorkspace: (sessionId, token) =>
				harnessCall(
					traceRpcEffect(
						telemetry,
						"ApiWorker",
						"SessionHostWorker",
						"checkpointWorkspace",
						Effect.suspend(() => harness.checkpointWorkspace(sessionId, token)),
					),
				).pipe(Effect.withSpan("SessionWorkspaces.checkpointWorkspace")),
			verifyWorkspace: (sessionId, token, step) =>
				harnessCall(
					traceRpcEffect(
						telemetry,
						"ApiWorker",
						"SessionHostWorker",
						"verifyWorkspace",
						Effect.suspend(() => harness.verifyWorkspace(sessionId, token, step)),
					),
				).pipe(Effect.withSpan("SessionWorkspaces.verifyWorkspace")),
			editWorkspaceFile: (sessionId, token, edit) =>
				harnessCall(
					traceRpcEffect(
						telemetry,
						"ApiWorker",
						"SessionHostWorker",
						"editWorkspaceFile",
						Effect.suspend(() => harness.editWorkspaceFile(sessionId, token, edit)),
					),
				).pipe(Effect.withSpan("SessionWorkspaces.editWorkspaceFile")),
			workspaceProcess: (sessionId, token, call) =>
				harnessCall(
					traceRpcEffect(
						telemetry,
						"ApiWorker",
						"SessionHostWorker",
						"workspaceProcess",
						Effect.suspend(() => harness.workspaceProcess(sessionId, token, call)),
					),
				).pipe(Effect.withSpan("SessionWorkspaces.workspaceProcess")),
			restoreWorkspace: (sessionId, commitId, turn) =>
				harnessCall(
					traceRpcEffect(
						telemetry,
						"ApiWorker",
						"SessionHostWorker",
						"restoreWorkspace",
						Effect.suspend(() => harness.restoreWorkspace(sessionId, commitId, turn)),
					),
				).pipe(Effect.withSpan("SessionWorkspaces.restoreWorkspace")),
			listOutputs: (sessionId, turn) =>
				harnessCall(
					traceRpcEffect(
						telemetry,
						"ApiWorker",
						"SessionHostWorker",
						"listOutputs",
						Effect.suspend(() => harness.listOutputs(sessionId, turn)),
					),
				).pipe(Effect.withSpan("SessionWorkspaces.listOutputs")),
			readOutputs: (sessionId, turn, files) =>
				harnessCall(
					traceRpcEffect(
						telemetry,
						"ApiWorker",
						"SessionHostWorker",
						"readOutputs",
						Effect.suspend(() => harness.readOutputs(sessionId, turn, files)),
					),
				).pipe(Effect.withSpan("SessionWorkspaces.readOutputs")),
			discardWorkspace: (sessionId) =>
				harnessCall(
					traceRpcEffect(
						telemetry,
						"ApiWorker",
						"SessionHostWorker",
						"discardWorkspace",
						Effect.suspend(() => harness.discardWorkspace(sessionId)),
					),
				).pipe(Effect.withSpan("SessionWorkspaces.discardWorkspace")),
		}
	}),
)

const connectionCall = <A, E, R>(
	call: Effect.Effect<A, E, R>,
): Effect.Effect<A, ConnectionCallFailed, R> =>
	Effect.catchCause(call, (cause): Effect.Effect<never, ConnectionCallFailed> =>
		Cause.hasInterruptsOnly(cause)
			? Effect.interrupt
			: Effect.fail(new ConnectionCallFailed({ cause })),
	)

export const ConnectionExecutorLive = Layer.effect(
	ConnectionExecutor,
	Effect.gen(function* () {
		const harness = yield* Workers.bindWorker(SessionHostWorker)
		return {
			put: (vaultId, credentialId, secret, mode) =>
				connectionCall(
					Effect.suspend(() => harness.putSecret(vaultId, credentialId, secret, mode)),
				).pipe(Effect.withSpan("Connection.put")),
			putOAuth: (vaultId, credentialId, auth, grant, mode) =>
				connectionCall(
					Effect.suspend(() => harness.putOAuthSecret(vaultId, credentialId, auth, grant, mode)),
				).pipe(Effect.withSpan("Connection.putOAuth")),
			oauthSummary: (vaultId, credentialId) =>
				connectionCall(Effect.suspend(() => harness.oauthSummary(vaultId, credentialId))).pipe(
					Effect.withSpan("Connection.oauthSummary"),
				),
			oauthStatus: (vaultId, credentialId) =>
				connectionCall(
					Effect.suspend(() => harness.mcpAuthorizationStatus(vaultId, credentialId)),
				).pipe(Effect.withSpan("Connection.oauthStatus")),
			erase: (vaultId, credentialId) =>
				connectionCall(Effect.suspend(() => harness.eraseSecret(vaultId, credentialId))).pipe(
					Effect.withSpan("Connection.erase"),
				),
			seal: (vaultId) =>
				connectionCall(Effect.suspend(() => harness.sealVault(vaultId))).pipe(
					Effect.withSpan("Connection.seal"),
				),
			callToolUrl: (call) =>
				connectionCall(Effect.suspend(() => harness.callToolUrl(call))).pipe(
					Effect.withSpan("Connection.callToolUrl"),
				),
		}
	}),
)

export const CustodyRewrapperLive = Layer.effect(
	CustodyRewrapper,
	Effect.gen(function* () {
		const harness = yield* Workers.bindWorker(SessionHostWorker)
		return {
			vault: (vaultId, direction) =>
				Effect.orDie(Effect.suspend(() => harness.rewrapVaultSecrets(vaultId, direction))).pipe(
					Effect.withSpan("Connection.rewrap"),
				),
			session: (sessionId, direction) =>
				Effect.orDie(
					Effect.suspend(() => harness.rewrapWorkspaceTokens(sessionId, direction)),
				).pipe(Effect.withSpan("SessionWorkspace.rewrap")),
		}
	}),
)

export const CustomToolFaultsLive = Layer.effect(
	CustomToolFaults,
	Effect.gen(function* () {
		const harness = yield* Workers.bindWorker(SessionHostWorker)
		return (tools, taken) =>
			harnessCall(Effect.suspend(() => harness.customToolFaults(tools, taken))).pipe(
				Effect.mapError(() => ({ _tag: "CustomToolsUncheckable" as const })),
				Effect.withSpan("PiHarness.customToolFaults"),
			)
	}),
)

export const JsonReplyGraderLive = Layer.effect(
	JsonReplyGrader,
	Effect.gen(function* () {
		const harness = yield* Workers.bindWorker(SessionHostWorker)
		return (reply, schema) =>
			harnessCall(Effect.suspend(() => harness.gradeJsonReply(reply, schema))).pipe(
				Effect.mapError(() => ({ _tag: "JsonReplyUngradable" as const })),
				Effect.withSpan("PiHarness.gradeJsonReply"),
			)
	}),
)

export const ModelImageSupportLive = Layer.effect(
	ModelImageSupport,
	Effect.gen(function* () {
		const worker = yield* Workers.bindWorker(SessionHostWorker)
		return (provider, model, stored) =>
			harnessCall(
				Effect.suspend(() =>
					stored === undefined
						? worker.modelAcceptsImages(provider, model)
						: worker.modelAcceptsImages(provider, model, stored),
				),
			).pipe(Effect.orElseSucceed(() => null))
	}),
)

export const OpenApiImporterLive = Layer.effect(
	OpenApiImporter,
	Effect.gen(function* () {
		const harness = yield* Workers.bindWorker(SessionHostWorker)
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

export const SkillReaderLive = Layer.effect(
	SkillReader,
	Effect.gen(function* () {
		const harness = yield* Workers.bindWorker(SessionHostWorker)
		return {
			read: (markdown: string) =>
				harnessCall(Effect.suspend(() => harness.readSkill(markdown))).pipe(
					Effect.withSpan("PiHarness.readSkill"),
					Effect.orDie,
				),
		}
	}),
)

export const BrowserSourceLive = Layer.effect(
	SessionBrowserSource,
	Effect.gen(function* () {
		const harness = yield* Workers.bindWorker(SessionHostWorker)
		return (conversation) =>
			harnessCall(Effect.suspend(() => harness.browserLiveView(conversation))).pipe(
				Effect.withSpan("SessionBrowserSource.liveView"),
			)
	}),
)

export const PreviewSourceLive = Layer.effect(
	SessionPreviewSource,
	Effect.gen(function* () {
		const pi = yield* Workers.bindWorker(SessionHostWorker)
		return (id) => pi.watchPreviews(id)
	}),
)

export const WorkspaceRelayLive = Layer.effect(
	WorkspaceRelay,
	Effect.map(Workers.bindWorker(SessionHostWorker), (harness) => ({
		relay: (sessionId: string, request: Request) =>
			harnessCall(Effect.suspend(() => harness.relayWorkspaceEgress(sessionId, request))).pipe(
				Effect.mapError((error) => new WorkspaceRelayFailed({ cause: error.cause })),
			),
	})),
)

export const RunnerWorkLive = Layer.effect(
	RunnerWork,
	Effect.gen(function* () {
		const harness = yield* Workers.bindWorker(SessionHostWorker)
		return {
			lease: (environmentId, runner, capacity, waitMs, mounts) =>
				harnessCall(
					Effect.suspend(() =>
						mounts === undefined
							? harness.leaseWork(environmentId, runner, capacity, waitMs)
							: harness.leaseWork(environmentId, runner, capacity, waitMs, mounts),
					),
				),
			runner: (environmentId) =>
				harnessCall(Effect.suspend(() => harness.environmentRunner(environmentId))),
			heartbeat: (environmentId, runner, leased, stopping = false, notReceived) =>
				harnessCall(
					Effect.suspend(() =>
						notReceived !== undefined
							? harness.heartbeatWork(environmentId, runner, leased, stopping, notReceived)
							: stopping
								? harness.heartbeatWork(environmentId, runner, leased, stopping)
								: harness.heartbeatWork(environmentId, runner, leased),
					),
				),
			leased: (environmentId, item) =>
				harnessCall(Effect.suspend(() => harness.leasedWork(environmentId, item))),
			report: (environmentId, runner, item, result) =>
				harnessCall(Effect.suspend(() => harness.reportWork(environmentId, runner, item, result))),
		}
	}),
)
