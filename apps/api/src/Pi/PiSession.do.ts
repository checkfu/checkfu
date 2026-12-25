import * as Cloudflare from "@alchemy.run/cloudflare"
import type { CallerClaims, durableSessionMcp } from "@checkfu/pi/mcp"
import type { HarnessSession } from "@checkfu/pi"
import type { PiDurableBackend, SqliteTurnFence } from "@checkfu/pi/pi"
import { makePiHarnessBackend as makeBackend, makePiSession } from "@checkfu/pi/pi"
import type {
	CloudflareAiBindingLike,
	ProviderCredentialCheck,
	ProviderSpec,
} from "@checkfu/pi/providers"
import type { SessionBrowserLiveView } from "@checkfu/pi/session-protocol"
import { makeModelUsageRecorder } from "@checkfu/pi/usage"
import type { PiHarness } from "agents/harness/pi"
import { RuntimeContext } from "alchemy/RuntimeContext"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import { ApiWorker, bindApiAs } from "../Api.ts"
import { ArtifactBucket } from "../Artifacts/ArtifactBucket.ts"
import { Connection } from "../Connection/Connection.do.ts"
import { allowLoopbackMcp, makeMcpNetwork } from "../Connection/McpDestination.ts"
import { makeProviderCredentialClient } from "../Connection/ProviderCredentialClient.ts"
import { PROVIDER_CREDENTIAL_REGISTRY } from "../Connection/ProviderCredentialRegistry.ts"
import { CALLER_SIGNING_KEYS } from "../Connection/CallerSigning.ts"
import { placedStub, placement } from "../Placement.ts"
import {
	instrumentPiDurableObjectState,
	readTurnTelemetryReporter,
	traceRpcEffect,
} from "../Sqlite/TurnTelemetry.ts"
import type { TurnTelemetryReporter } from "../Sqlite/TurnTelemetry.ts"
import { sharedHistoryTool } from "../Session/SharedHistory.ts"
import { SessionDO } from "../Session/SessionDoDef.ts"
import type { SessionObjectShape } from "../Session/SessionDoDef.ts"
import {
	isSessionAutomationAddress,
	SESSION_AUTOMATION_MCP_MAX_BODY,
	SESSION_AUTOMATION_MCP_URL,
} from "../Workflow/SessionAutomationConnector.ts"
import type { SessionAutomationMcpReply } from "../Workflow/SessionAutomationConnector.ts"
import { SessionWorkspace } from "../Workspace/SessionWorkspace.do.ts"
import { SCRIPT_OUTPUT } from "../Workspace/WorkspacePolicy.ts"
import { workspaceToolDeclarations } from "../Workspace/WorkspaceTools.ts"
import { checkCatalogProviderCredentials } from "./PiCatalog.ts"
import { readBrowserBindings } from "./PiBrowserBindings.ts"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { readWebBindings, savedWebSearch } from "./PiWebBindings.ts"
import { codemodeSandboxes } from "./PiCodemode.ts"
import { toProviderRuntimeConfig } from "./PiModels.ts"
import type { ProviderApiKeysInput } from "./PiModels.ts"
import {
	PiProviderRuntime,
	loadEnvProviderConfig,
	staticPiProviderRuntime,
} from "./PiProviderRuntime.ts"
import type { PiProviderRuntimeService } from "./PiProviderRuntime.ts"
import { readRefreshedPrices } from "./RefreshedPrices.ts"
import { withObjectLogs } from "../ObjectLogs.ts"

export { PiProviderRuntime, loadEnvPiProviderRuntime } from "./PiProviderRuntime.ts"
export type { PiProviderRuntimeService, PiSessionProviders } from "./PiProviderRuntime.ts"
export { runPiSessionTurn } from "@checkfu/pi/pi"

type ErasableHarnessSession = HarnessSession & {
	readonly browserLiveView: () => Effect.Effect<SessionBrowserLiveView>
	readonly eraseConversation: () => Effect.Effect<void>
}

type McpOptions = Parameters<typeof durableSessionMcp>

type SessionAutomationMcp = (
	session: string,
	turn: number,
	body: string,
	signal: AbortSignal,
) => Promise<SessionAutomationMcpReply>

// Usage goes straight to the session's own object, which admits and settles each request once however
// often it is asked. A stub stays broken after its object restarts, so each try takes a new one.
export const recordHarnessUsage = (
	session: (sessionId: string) => Cloudflare.DurableObjectStub<SessionObjectShape>,
	telemetry: TurnTelemetryReporter | undefined,
	run: typeof Effect.runPromise,
) => {
	const call = <A>(
		method: "beginModelUsage" | "settleModelUsage",
		sessionId: string,
		send: (stub: Cloudflare.DurableObjectStub<SessionObjectShape>) => Effect.Effect<A>,
	) =>
		run(
			traceRpcEffect(
				telemetry,
				"PiSession",
				"SessionDO",
				method,
				Effect.suspend(() => send(session(sessionId))),
			).pipe(
				Effect.tapError((error) =>
					Effect.logWarning("Model usage not recorded yet", {
						session_id: sessionId,
						method,
						error,
					}),
				),
				Effect.retry({ times: 5, schedule: Schedule.exponential("200 millis") }),
			),
		)
	return makeModelUsageRecorder({
		begin: (input) =>
			call("beginModelUsage", input.session_id, (stub) => stub.beginModelUsage(input)),
		settle: (input) =>
			call("settleModelUsage", input.session_id, (stub) => stub.settleModelUsage(input)),
	})
}

const sessionMcpNetwork =
	(
		network: typeof fetch,
		session: string,
		admittedTurn: () => number,
		followUps: SessionAutomationMcp,
	): typeof fetch =>
	async (input, init) => {
		const url = typeof input === "object" && "url" in input ? input.url : String(input)
		if (!isSessionAutomationAddress(url)) {
			return network(input, init)
		}
		if (new URL(url).href !== SESSION_AUTOMATION_MCP_URL) {
			return new Response(null, { status: 404 })
		}
		const request = new Request(input, init)
		if (request.method !== "POST") {
			return new Response(null, { status: 405, headers: { allow: "POST" } })
		}
		const body = await request.text()
		if (new TextEncoder().encode(body).length > SESSION_AUTOMATION_MCP_MAX_BODY) {
			return new Response(null, { status: 413 })
		}
		const reply = await followUps(session, admittedTurn(), body, request.signal)
		return new Response(reply.body, {
			status: reply.status,
			headers: { "content-type": "application/json" },
		})
	}

const guardedSessionMcp =
	(
		storage: McpOptions[0],
		vault: McpOptions[1],
		authorize: McpOptions[2],
		allowLoopback: boolean,
		followUps: SessionAutomationMcp,
		signCaller: (claims: CallerClaims) => Promise<string | null>,
	): ReturnType<typeof durableSessionMcp> =>
	async (session, admittedTurn, agentTools) => {
		const { makeSessionMcp, vaultsOver } = await import("@checkfu/pi/mcp")
		return makeSessionMcp({
			session,
			kv: {
				get: (key) => storage.kv.get(key),
				put: (key, value) => storage.kv.put(key, value),
			},
			vaults: vaultsOver(vault, session, authorize),
			admittedTurn,
			agentTools,
			signCaller,
			fetch: sessionMcpNetwork(
				makeMcpNetwork(fetch, allowLoopback),
				session,
				admittedTurn,
				followUps,
			),
		})
	}

/** Constructs a `PiDurableBackend` wired with catalog provider credential checks. */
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

/** Durable Object hosting a Pi Durable session runtime and its SQLite journal. */
export class PiSession extends Cloudflare.DurableObject<PiSession, ErasableHarnessSession>()(
	"PiSession",
) {}

const envProvidersAt = Effect.gen(function* () {
	const config = yield* loadEnvProviderConfig
	const bucket = yield* Cloudflare.R2.ReadBucket(yield* Effect.orDie(ArtifactBucket))
	return (runtime: RuntimeContext["Service"]): PiProviderRuntimeService =>
		staticPiProviderRuntime(config, readRefreshedPrices(bucket, runtime))
})

/** Live Durable Object handler wiring `PiSession` to workspace, MCP, codemode, and usage RPCs. */
export const PiSessionLive = PiSession.make(
	Effect.gen(function* () {
		const { raw } = yield* Cloudflare.DurableObjectState
		const telemetry = yield* readTurnTelemetryReporter
		const injectedRuntime = yield* Effect.serviceOption(PiProviderRuntime)
		const providersAt = Option.isSome(injectedRuntime)
			? (): PiProviderRuntimeService => injectedRuntime.value
			: yield* envProvidersAt
		const workspaces = yield* SessionWorkspace
		const connections = yield* Connection
		const sessions = yield* SessionDO.from(Cloudflare.Worker.ref(ApiWorker))
		const rawApi = yield* bindApiAs("harness", Cloudflare.Worker.ref(ApiWorker))
		const api: typeof rawApi =
			telemetry === undefined
				? rawApi
				: {
						...rawApi,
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
		const browser = yield* readBrowserBindings
		const web = yield* readWebBindings
		const where = yield* Effect.orDie(placement)
		const allowLoopback = yield* allowLoopbackMcp
		const workspace = placedStub(workspaces, where)
		const connection = placedStub(connections, where)
		const sandbox = placedStub(sandboxes, where)
		const sessionObject = placedStub(sessions, where)

		return yield* Effect.succeed(
			Effect.gen(function* () {
				const providers = providersAt(yield* RuntimeContext)
				const run = Effect.runPromiseWith(yield* Effect.context<never>())
				const instrumentedState = instrumentPiDurableObjectState("PiSession", raw, telemetry)
				const session = yield* makePiSession({
					state: instrumentedState,
					providers,
					...(browser === undefined ? {} : { browser }),
					web: {
						...web,
						savedSearch: savedWebSearch(
							(id) => run(api.machineCredentials(id)),
							async (binding, request, signal) => {
								if (
									(await run(api.credentialAccess(binding.vault_id, binding.credential_id), {
										signal,
									})) !== "held"
								) {
									return new Response(null, { status: 403 })
								}
								return run(
									connection(binding.vault_id)
										.fetch(HttpServerRequest.fromWeb(request))
										.pipe(
											Effect.map((response) => HttpServerResponse.toWeb(response)),
											Effect.orDie,
										),
									{ signal },
								)
							},
						),
					},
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
							prewarm: (turn, when) => run(owner.prewarm({ turn }, when)),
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
					history: (session, turn) => ({
						shared: (request) =>
							run(
								sharedHistoryTool(
									sessionObject(session).historyScope(turn()),
									request,
									(id, input) => sessionObject(id).historyPassages(input),
								),
							),
						search: (input) =>
							run(
								traceRpcEffect(
									telemetry,
									"PiSession",
									"SessionDO",
									"searchHistory",
									sessionObject(session).searchHistory(input),
								),
							),
						read: (input) =>
							run(
								traceRpcEffect(
									telemetry,
									"PiSession",
									"SessionDO",
									"readHistory",
									sessionObject(session).readHistory(input),
								),
							),
					}),
					usage: recordHarnessUsage(sessionObject, telemetry, run),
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
						(claims) => run(connection(CALLER_SIGNING_KEYS).signCallerToken(claims)),
					),
				})
				return session
			}).pipe(withObjectLogs(() => ({ session_id: raw.id.name }))),
		)
	}),
).pipe(Layer.provide(Cloudflare.R2.ReadBucketBinding))
