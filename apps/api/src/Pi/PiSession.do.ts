import * as Cloudflare from "@alchemy.run/cloudflare"
import type {
	CloudflareAiBindingLike,
	ProviderCredentialCheck,
	ProviderSpec,
} from "@checkfu/pi/providers"
import { checkCatalogProviderCredentials } from "./PiCatalog.ts"
import type { PiDurableBackend, SqliteTurnFence } from "@checkfu/pi/pi"
import { makePiHarnessBackend as makeBackend, makePiSession } from "@checkfu/pi/pi"
import type { PiHarness } from "agents/harness/pi"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import { ApiWorker, bindApiAs } from "../Api.ts"
import { allowLoopbackMcp } from "../Connection/McpDestination.ts"
import { guardedSessionMcp } from "../Harness/SessionHostPorts.ts"
import { Connection } from "../Connection/Connection.do.ts"
import { makeProviderCredentialClient } from "../Connection/ProviderCredentialClient.ts"
import { PROVIDER_CREDENTIAL_REGISTRY } from "../Connection/ProviderCredentialRegistry.ts"
import { eraseObjectStorage } from "../Harness/ErasableSession.ts"
import type { ErasableHarnessSession } from "../Harness/ErasableSession.ts"
import { recordHarnessUsage } from "../Harness/HarnessUsage.ts"
import { placedStub, placement } from "../Placement.ts"
import {
	instrumentPiDurableObjectState,
	readTurnTelemetryReporter,
	traceRpcEffect,
} from "../Sqlite/TurnTelemetry.ts"
import { SessionWorkspace } from "../Workspace/SessionWorkspace.do.ts"
import { SCRIPT_OUTPUT } from "../Workspace/WorkspacePolicy.ts"
import { workspaceToolDeclarations } from "../Workspace/WorkspaceTools.ts"
import { codemodeSandboxes } from "./PiCodemode.ts"
import { toProviderRuntimeConfig } from "./PiModels.ts"
import type { ProviderApiKeysInput } from "./PiModels.ts"
import { PiProviderRuntime, loadEnvPiProviderRuntime } from "./PiProviderRuntime.ts"

export { PiProviderRuntime, loadEnvPiProviderRuntime } from "./PiProviderRuntime.ts"
export type { PiProviderRuntimeService, PiSessionProviders } from "./PiProviderRuntime.ts"
export { runPiSessionTurn } from "@checkfu/pi/pi"

export const makePiHarnessBackend = (
	harness: PiHarness,
	fence: SqliteTurnFence,
	apiKeys: ProviderApiKeysInput,
	reset: () => void,
	enterWorkspace: PiDurableBackend["enterWorkspace"],
	options?: {
		readonly aiBinding?: CloudflareAiBindingLike | null
		readonly customProviders?: ReadonlyArray<ProviderSpec>
		readonly checkCredentials?: (provider: string) => ProviderCredentialCheck
	},
): PiDurableBackend => {
	const config = toProviderRuntimeConfig(apiKeys, undefined, options)
	return makeBackend(harness, fence, reset, enterWorkspace, (provider) =>
		options?.checkCredentials === undefined
			? checkCatalogProviderCredentials(provider, config, options?.customProviders)
			: options.checkCredentials(provider),
	)
}

export class PiSession extends Cloudflare.DurableObject<PiSession, ErasableHarnessSession>()(
	"PiSession",
) {}

export const PiSessionLive = PiSession.make(
	Effect.gen(function* () {
		const { raw } = yield* Cloudflare.DurableObjectState
		const telemetry = yield* readTurnTelemetryReporter
		const injectedRuntime = yield* Effect.serviceOption(PiProviderRuntime)
		const providers = Option.isSome(injectedRuntime)
			? injectedRuntime.value
			: yield* loadEnvPiProviderRuntime
		const workspaces = yield* SessionWorkspace
		const connections = yield* Connection
		const rawApi = yield* bindApiAs("harness", Cloudflare.Worker.ref(ApiWorker))
		const api: typeof rawApi =
			telemetry === undefined
				? rawApi
				: {
						...rawApi,
						beginModelUsage: (...args) =>
							traceRpcEffect(
								telemetry,
								"PiSession",
								"ApiWorker",
								"beginModelUsage",
								rawApi.beginModelUsage(...args),
							),
						settleModelUsage: (...args) =>
							traceRpcEffect(
								telemetry,
								"PiSession",
								"ApiWorker",
								"settleModelUsage",
								rawApi.settleModelUsage(...args),
							),
						credentialAccess: (...args) =>
							traceRpcEffect(
								telemetry,
								"PiSession",
								"ApiWorker",
								"credentialAccess",
								rawApi.credentialAccess(...args),
							),
						sessionAutomationMcp: (...args) =>
							traceRpcEffect(
								telemetry,
								"PiSession",
								"ApiWorker",
								"sessionAutomationMcp",
								rawApi.sessionAutomationMcp(...args),
							),
					}
		const sandboxes = yield* codemodeSandboxes
		const where = yield* Effect.orDie(placement)
		const allowLoopback = yield* allowLoopbackMcp
		const workspace = placedStub(workspaces, where)
		const connection = placedStub(connections, where)
		const sandbox = placedStub(sandboxes, where)

		return yield* Effect.succeed(
			Effect.gen(function* () {
				const run = Effect.runPromiseWith(yield* Effect.context<never>())
				const instrumentedState = instrumentPiDurableObjectState("PiSession", raw, telemetry)
				const session = yield* makePiSession({
					state: instrumentedState,
					providers,
					scriptOutput: SCRIPT_OUTPUT,
					modelCredentials: makeProviderCredentialClient(() =>
						connection(PROVIDER_CREDENTIAL_REGISTRY),
					),
					codeMode: (session) => ({
						execute: (request, exchange) =>
							run(
								traceRpcEffect(
									telemetry,
									"PiSession",
									"CodemodeSandbox",
									"execute",
									sandbox(session).execute(request, exchange),
								),
							),
					}),
					workspace: (session) => {
						const owner = workspace(session)
						return {
							declarations: workspaceToolDeclarations,
							enter: (turn) =>
								run(
									traceRpcEffect(
										telemetry,
										"PiSession",
										"SessionWorkspace",
										"enter",
										owner.enter({ turn }),
									),
								),
							call: (turn, call, taskId, signal) =>
								run(
									traceRpcEffect(
										telemetry,
										"PiSession",
										"SessionWorkspace",
										"runTool",
										owner
											.runTool(call, { turn }, taskId)
											.pipe(
												Effect.onInterrupt(() => Effect.ignore(owner.stopTask({ turn }, taskId))),
											),
									),
									{ signal },
								),
							saveToolResultFiles: (turn, files, taskId, signal) =>
								run(
									traceRpcEffect(
										telemetry,
										"PiSession",
										"SessionWorkspace",
										"saveToolResultFiles",
										owner.saveToolResultFiles(files, { turn }, taskId),
									),
									{ signal },
								),
							writeScriptOutput: (turn, path, content, taskId, signal) =>
								run(
									traceRpcEffect(
										telemetry,
										"PiSession",
										"SessionWorkspace",
										"writeScriptOutput",
										owner
											.writeScriptOutput(path, content, { turn }, taskId)
											.pipe(
												Effect.onInterrupt(() => Effect.ignore(owner.stopTask({ turn }, taskId))),
											),
									),
									{ signal },
								),
						}
					},
					usage: recordHarnessUsage(api, run),
					createMcp: guardedSessionMcp(
						raw.storage,
						(vaultId) => {
							const vault = connection(vaultId)
							return {
								toolAuthorization: (credential) =>
									run(
										traceRpcEffect(
											telemetry,
											"PiSession",
											"Connection",
											"toolAuthorization",
											vault.toolAuthorization(credential),
										),
									),
								mcpList: (...args) =>
									run(
										traceRpcEffect(
											telemetry,
											"PiSession",
											"Connection",
											"mcpList",
											vault.mcpList(...args),
										),
									),
								mcpCall: (...args) =>
									run(
										traceRpcEffect(
											telemetry,
											"PiSession",
											"Connection",
											"mcpCall",
											vault.mcpCall(...args),
										),
									),
								mcpCancel: (id) =>
									run(
										traceRpcEffect(
											telemetry,
											"PiSession",
											"Connection",
											"mcpCancel",
											vault.mcpCancel(id),
										),
									),
								apiCall: (...args) =>
									run(
										traceRpcEffect(
											telemetry,
											"PiSession",
											"Connection",
											"apiCall",
											vault.apiCall(...args),
										),
									),
							}
						},
						(vaultId, credentialId, signal) =>
							run(api.credentialAccess(vaultId, credentialId), { signal }),
						allowLoopback,
						(session, turn, body, signal) =>
							run(api.sessionAutomationMcp(session, turn, body), { signal }),
					),
				})
				return { ...session, eraseConversation: () => eraseObjectStorage(raw) }
			}),
		)
	}),
)
