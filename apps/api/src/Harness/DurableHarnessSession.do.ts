import type { WorkspaceRuntimeLoader } from "@cloudflare/computer"
import { snapshotRequestPricing } from "../Pi/PiRequestPricing.ts"
import type { PublishedTurn } from "@checkfu/domain/Session/PublishedTurn"
import { canonicalSessionOf } from "./RuntimeConversation.ts"
import { ApiWorker, bindApiAs } from "../Api.ts"
import { Connection } from "../Connection/Connection.do.ts"
import { makeProviderCredentialClient } from "../Connection/ProviderCredentialClient.ts"
import { PROVIDER_CREDENTIAL_REGISTRY } from "../Connection/ProviderCredentialRegistry.ts"
import { placedStub, placement } from "../Placement.ts"
import type { ModelUsage } from "@checkfu/domain/Session/SessionTypes"
import { withRepliesOnly } from "./HarnessTools.ts"
import type { HarnessToolHost } from "./HarnessTools.ts"
import { makeManagedToolHost } from "./ManagedToolHost.ts"
import { makeHarnessToolActions } from "./ToolActions.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as PubSub from "effect/PubSub"
import * as Redacted from "effect/Redacted"
import * as Stream from "effect/Stream"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import type { RuntimeContext } from "alchemy/RuntimeContext"
import { PiHarnessWorker } from "../Pi/PiHarness.ts"
import { loadEnvProviderConfig } from "../Pi/PiProviderRuntime.ts"
import { createProviderModels, resolveProviderDispatch } from "@checkfu/pi-providers/runtime"
import {
	DEFAULT_OPENROUTER_BASE_URL,
	OPENROUTER_BASE_URL_ENV,
	localDevBaseUrl,
} from "../Pi/PiModels.ts"
import type { HarnessActionAnswer, HarnessTurnOutcome, HarnessTurnRequest } from "./TurnContract.ts"
import { optionalSecret } from "../Secrets.ts"
import { turnCallLog } from "../Pi/PiTurnCalls.ts"
import { SqliteTurnFence } from "../Pi/TurnFence.ts"
import { workspaceToolDeclarations } from "../Workspace/WorkspaceTools.ts"
import {
	harnessModelProvider,
	harnessWireFormats,
	resolveCustomManagedModel,
} from "./AgentHarnessAdmission.ts"
import { makeAlternateTurns } from "./AlternateTurns.ts"
import { customHarnessRegistration } from "./CustomHarnessDeployment.ts"
import { failedHarnessTurn } from "./HarnessTurn.ts"
import { makeNativeContainer, NativeHarnessMachine } from "./Native/NativeContainer.ts"
import { makeNativeRelay } from "./Native/NativeRelay.ts"
import { cancelOpenCodeOperation } from "./OpenCodeToolPauses.ts"
import { makeHarnessUsageReceipts } from "./HarnessUsageReceipts.ts"
import { makeTurnPreviews } from "./TurnPreviews.ts"
import type { PreviewPacket } from "./TurnPreviews.ts"
import { ModelSpendRefused } from "../Pi/ModelUsageCalls.ts"
import type { ModelUsageRecorder } from "../Pi/ModelUsageCalls.ts"

const CODEMODE_LOADER = "CODEMODE_LOADER"
const MANAGED_API_KEY = "checkfu-managed"

const isWorkspaceLoader = (value: unknown): value is WorkspaceRuntimeLoader =>
	typeof value === "object" && value !== null && "load" in value && typeof value.load === "function"

const workspaceScriptLoader = (env: unknown): WorkspaceRuntimeLoader => {
	if (typeof env === "object" && env !== null && CODEMODE_LOADER in env) {
		const binding = env[CODEMODE_LOADER]
		if (isWorkspaceLoader(binding)) {
			return binding
		}
	}
	throw new Error("The Code Mode Worker Loader is unavailable.")
}

export interface DurableHarnessSessionShape {
	readonly watchPreviews: (session: string) => Stream.Stream<PreviewPacket>
	readonly runTurn: (request: HarnessTurnRequest) => Effect.Effect<HarnessTurnOutcome>
	readonly recoverTurn: (
		operation: string,
		segment?: number,
	) => Effect.Effect<HarnessTurnOutcome | null>
	readonly abortTurn: (operation: string) => Effect.Effect<boolean>
	readonly closeUnsubmittedTurn: (operation: string) => Effect.Effect<boolean>
	readonly pauseUsage: (
		operation: string,
		pause: string,
		segment?: number,
	) => Effect.Effect<ModelUsage>
	readonly answerCall: (
		toolUseId: string,
		answer: typeof HarnessActionAnswer.Type,
	) => Effect.Effect<"delivered" | "gone">
	readonly alarm: (info?: Cloudflare.AlarmInvocationInfo) => Effect.Effect<void>
}

export class DurableHarnessSession extends Cloudflare.DurableObject<
	DurableHarnessSession,
	DurableHarnessSessionShape
>()("DurableHarnessSession") {}

const imageHarnesses = new Set(["codex", "claude-code", "opencode", "antigravity", "grok-build"])

export const DurableHarnessSessionLive = DurableHarnessSession.make(
	Effect.gen(function* () {
		const state = yield* Cloudflare.DurableObjectState
		yield* Cloudflare.WorkerLoader(CODEMODE_LOADER)
		const workerEnv = yield* Cloudflare.Workers.WorkerEnvironment
		const { raw } = state
		const machine = yield* NativeHarnessMachine
		const piWorker = Cloudflare.Worker.ref(PiHarnessWorker)
		const workspace = yield* Cloudflare.Workers.bindWorker(piWorker)
		const connections = yield* Connection.from(piWorker)
		const where = yield* placement.pipe(Effect.orDie)
		const api = yield* bindApiAs("harness", Cloudflare.Worker.ref(ApiWorker))
		const deepSeekKey = yield* Effect.orDie(optionalSecret("DEEPSEEK_API_KEY"))
		const deepSeekBaseUrl = yield* localDevBaseUrl("CHECKFU_DEEPSEEK_BASE_URL")
		const openRouterKey = yield* Effect.orDie(optionalSecret("OPENROUTER_API_KEY"))
		const openRouterBaseUrl = yield* localDevBaseUrl(OPENROUTER_BASE_URL_ENV)
		const anthropicBaseUrl = yield* localDevBaseUrl("CHECKFU_ANTHROPIC_BASE_URL")
		const configuredProviders = yield* loadEnvProviderConfig
		const providerConfig = {
			...configuredProviders,
			baseUrlOverrides: { ...configuredProviders.baseUrlOverrides, anthropic: anthropicBaseUrl },
		}
		const models = createProviderModels(providerConfig)
		const hasNativeVision = ({ harness, provider, modelId }: HarnessTurnRequest) =>
			harness !== undefined &&
			imageHarnesses.has(harness) &&
			models.getModel(provider, modelId)?.input.includes("image") === true
		return yield* Effect.succeed(
			Effect.gen(function* () {
				const session = canonicalSessionOf(raw.id.name)
				if (session === undefined) {
					return yield* Effect.die(new Error("A session id is required."))
				}
				const custom = yield* customHarnessRegistration
				const connection = placedStub(connections, where)
				const modelCredentials = makeProviderCredentialClient(() =>
					connection(PROVIDER_CREDENTIAL_REGISTRY),
				)
				const run = Effect.runPromiseWith(yield* Effect.context<never>())
				const runNative = Effect.runPromiseWith(yield* Effect.context<RuntimeContext>())
				const storage = raw.storage
				const previewPackets = yield* PubSub.sliding<PreviewPacket>(128)
				const previews = makeTurnPreviews(session, (packet) =>
					PubSub.publishUnsafe(previewPackets, packet),
				)
				const native = yield* makeNativeContainer(state, machine)
				const modelUsage: ModelUsageRecorder = {
					begin: async (input) => {
						const result = await run(api.beginModelUsage(input).pipe(Effect.retry({ times: 2 })))
						if (!result.ok) {
							if (result.stop_reason !== undefined) {
								throw new ModelSpendRefused({ reason: result.stop_reason })
							}
							throw new Error("Model usage admission refused.")
						}
					},
					settle: async (input) => {
						const result = await run(api.settleModelUsage(input).pipe(Effect.retry({ times: 2 })))
						if (!result.ok) {
							throw new Error("Model usage settlement refused.")
						}
					},
				}
				const relay = makeNativeRelay({ session, storage, record: modelUsage })
				const receipts = makeHarnessUsageReceipts(storage, modelUsage)
				const sql = {
					exec: (query: string, ...args: ReadonlyArray<unknown>) =>
						storage.sql.exec(query, ...args),
				}
				const fence = new SqliteTurnFence(sql)
				const actions = makeHarnessToolActions(
					storage,
					(id) => fence.isCancelled(id),
					turnCallLog(sql),
					hasNativeVision,
				)
				const executeWorkspace: HarnessToolHost["call"] = (request, call, signal, visibility) =>
					actions.invoke(
						request,
						call,
						{
							name: call.name,
							server: "",
							awaits: null,
							workspace: true,
							execute: (_arguments, active, taskId) => {
								const token = { turn: request.turn }
								return run(
									workspace
										.runHarnessWorkspaceTool(session, call, token, taskId)
										.pipe(
											Effect.onInterrupt(() =>
												Effect.ignore(workspace.stopHarnessWorkspaceTask(session, token, taskId)),
											),
										),
									{ signal: active },
								)
							},
						},
						signal,
						visibility,
					)
				const alternate = makeAlternateTurns(
					storage,
					fence,
					(turn) => run(workspace.enterHarnessWorkspace(session, { turn })),
					async (first) => {
						const workspaceTools = await workspaceToolDeclarations()
						const nativeVision = hasNativeVision(first)
						const { makeSessionMcp, vaultsOver } = await import("../Pi/PiMcpSession.ts")
						const managedTools = makeManagedToolHost({
							workspace: workspaceTools,
							executeWorkspace,
							actions,
							inlineImages: nativeVision,
							saveFiles: (request, files, taskId, signal) =>
								run(workspace.saveToolResultFiles(session, files, { turn: request.turn }, taskId), {
									signal,
								}),
							createMcp: (admittedTurn, agentTools) =>
								makeSessionMcp({
									kv: {
										get: (key) => storage.kv.get<string>(key),
										put: (key, value) => {
											storage.kv.put(key, value)
										},
									},
									vaults: vaultsOver(
										(vault) => ({
											toolAuthorization: (credential) =>
												run(workspace.toolAuthorization(vault, credential)),
											mcpList: (...args) => run(workspace.mcpList(vault, ...args)),
											mcpCall: (...args) => run(workspace.mcpCall(vault, ...args)),
											mcpCancel: (...args) => run(workspace.mcpCancel(vault, ...args)),
											apiCall: (...args) => run(workspace.apiCall(vault, ...args)),
										}),
										session,
										(vault, credential, signal) =>
											run(api.credentialAccess(vault, credential), { signal }),
									),
									admittedTurn,
									agentTools,
								}),
						})
						const { withHarnessCodeMode } = await import("./HarnessCodeMode.ts")
						const tools = withRepliesOnly(
							withHarnessCodeMode({
								host: managedTools,
								actions,
								readRequest: (id) => alternate.request(id),
								storage,
								loader: () => workspaceScriptLoader(workerEnv),
							}),
						)
						const seedKey = "harness-published-seed"
						const publishedSeed =
							storage.kv.get<ReadonlyArray<PublishedTurn>>(seedKey) ?? first.published
						if (publishedSeed !== undefined) {
							storage.kv.put(seedKey, publishedSeed)
						}
						const host = {
							ctx: raw,
							first,
							tools,
							startPreview: previews.response,
							...(publishedSeed === undefined ? {} : { publishedSeed }),
						}
						const provider = harnessModelProvider(
							first.harness,
							first.provider,
							first.modelId,
							providerConfig.customProviders,
						)
						const modelFetch =
							first.modelCredentialId === undefined || provider === undefined
								? undefined
								: modelCredentials.fetch(first.modelCredentialId, provider)
						const managed = modelFetch !== undefined
						const managedTransport = modelFetch === undefined ? {} : { modelFetch }
						const harnessProviderConfig =
							modelFetch === undefined || provider === undefined
								? providerConfig
								: {
										...providerConfig,
										baseUrlOverrides: { ...providerConfig.baseUrlOverrides, [provider]: null },
										managedProviderFetch: (asked: string) =>
											asked === provider ? modelFetch : undefined,
									}
						switch (first.harness) {
							case "antigravity":
							case "grok-build":
							case "codex":
							case "claude-code": {
								const format = harnessWireFormats[first.harness]
								const resolved = await resolveProviderDispatch(
									harnessProviderConfig,
									{
										provider: first.provider,
										modelId: first.modelId,
										wireFormat: format,
									},
									AbortSignal.timeout(10_000),
								)
								if (resolved === undefined) {
									return {
										submit: async () => {},
										settle: async () =>
											failedHarnessTurn(
												"native_provider_unavailable",
												"Configure credentials for this harness model’s provider.",
												true,
											),
										abort: async () => true,
										alarm: async () => {},
									}
								}
								const { pricing, ...binding } = resolved
								const { openNativeHarness } = await import("./Native/NativeHarness.ts")
								return openNativeHarness({
									...host,
									harness: first.harness,
									binding: {
										...binding,
										format: format === "openai-completions" ? "chat-completions" : format,
									},
									pricing: snapshotRequestPricing(pricing.model, pricing.evidence),
									...(nativeVision ? { toolImageContent: actions.resultContent } : {}),
									relay,
									send: (step, signal) => runNative(native.step(step), { signal }),
									history: (request) => alternate.history(request),
									restoreWorkspace: actions.restoreWorkspace,
								})
							}
							case "deepseek": {
								const { openDeepSeek } = await import("./DeepSeek/DeepSeek.ts")
								const openRouter = first.provider === "openrouter"
								const direct = first.provider === "deepseek"
								const transport =
									openRouter || direct
										? undefined
										: await resolveProviderDispatch(
												harnessProviderConfig,
												{
													provider: first.provider,
													modelId: first.modelId,
													wireFormat: "anthropic-messages",
												},
												AbortSignal.timeout(10_000),
											)
								const configured = transport?.model === first.modelId ? transport : undefined
								const credential = openRouter ? openRouterKey : direct ? deepSeekKey : null
								return openDeepSeek({
									...host,
									...managedTransport,
									...(configured === undefined ? {} : { transport: configured }),
									apiKey:
										managed || configured !== undefined
											? MANAGED_API_KEY
											: credential === null
												? null
												: Redacted.value(credential),
									baseUrl: openRouter
										? ((managed ? null : openRouterBaseUrl) ?? DEFAULT_OPENROUTER_BASE_URL)
										: managed
											? null
											: deepSeekBaseUrl,
									usage: { session, receipts: receipts.deepSeek },
								})
							}
							case "opencode": {
								const { openOpenCode } = await import("./OpenCode.ts")
								const resolved = await resolveProviderDispatch(
									harnessProviderConfig,
									{
										provider: first.provider,
										modelId: first.modelId,
										wireFormat: harnessWireFormats.opencode,
									},
									AbortSignal.timeout(10_000),
								)
								const dispatch =
									resolved === undefined
										? undefined
										: {
												...resolved,
												pricing: snapshotRequestPricing(
													resolved.pricing.model,
													resolved.pricing.evidence,
												),
											}
								return openOpenCode({
									...host,
									imageInput: nativeVision,
									apiKey: dispatch === undefined ? null : MANAGED_API_KEY,
									baseUrl: null,
									...(dispatch === undefined ? {} : { dispatch }),
									usage: { session, receipts: receipts.openCode },
									readRequest: (id) => alternate.request(id),
								})
							}
							case "custom": {
								if (custom === null) {
									return {
										submit: async () => {},
										settle: async () =>
											failedHarnessTurn(
												"custom_harness_unavailable",
												"The custom harness is not configured for this deployment.",
												true,
											),
										abort: async () => true,
										alarm: async () => {},
									}
								}
								const { openCustomHarness } = await import("./CustomHarness.ts")
								const selection = resolveCustomManagedModel(
									first.modelId,
									providerConfig.customProviders,
								)
								if (selection !== null) {
									const { withCustomModelTool } = await import("./CustomModelTool.ts")
									host.tools = withCustomModelTool({
										tools,
										actions,
										config: harnessProviderConfig,
										selection,
										session,
										receipts: receipts.custom,
									})
								}
								return openCustomHarness({
									...host,
									endpoint: custom.endpoint,
									token: Redacted.value(custom.token),
									history: (request) => alternate.history(request),
									restoreWorkspace: actions.restoreWorkspace,
								})
							}
						}
					},
					actions,
					{
						checkModelCredential: async (request, signal) => {
							const id = request.modelCredentialId
							const provider = harnessModelProvider(
								request.harness,
								request.provider,
								request.modelId,
								providerConfig.customProviders,
							)
							return (
								id === undefined ||
								(provider !== undefined && (await modelCredentials.has(id, provider, signal)))
							)
						},
						graceMs: 10_000,
						markNativeCancelled: (request) => {
							if (request.harness === "opencode") {
								cancelOpenCodeOperation(storage, request.operationId)
							}
						},
						reset: async () => {
							await storage.sync()
							raw.abort("The native harness did not stop after the Session cancelled its turn.")
						},
						keepAlive: (work) => raw.waitUntil(work),
					},
					previews,
				)
				return {
					watchPreviews: (asked: string) =>
						asked === raw.id.name ? Stream.fromPubSub(previewPackets) : Stream.empty,
					fetch: Effect.gen(function* () {
						const request = yield* HttpServerRequest.toWeb(
							yield* HttpServerRequest.HttpServerRequest,
						)
						return HttpServerResponse.fromWeb(yield* Effect.promise(() => relay.fetch(request)))
					}).pipe(Effect.orDie),
					runTurn: (request: HarnessTurnRequest) => Effect.promise(() => alternate.run(request)),
					recoverTurn: (operation: string, segment?: number) =>
						Effect.promise(() => alternate.recover(operation, segment)),
					abortTurn: (operation: string) => Effect.promise(() => alternate.abort(operation)),
					pauseUsage: (operation: string, pause: string, segment?: number) =>
						Effect.sync(() => alternate.pauseUsage(operation, pause, segment)),
					answerCall: (toolUseId: string, answer: typeof HarnessActionAnswer.Type) =>
						Effect.sync(() => alternate.answerCall(toolUseId, answer)),
					closeUnsubmittedTurn: (operation: string) =>
						Effect.sync(() => alternate.closeUnsubmitted(operation)),
					alarm: () =>
						Effect.promise(async () => {
							try {
								await Promise.all([relay.recoverUsage(), receipts.recover()])
							} finally {
								await alternate.alarm()
							}
						}),
				}
			}),
		)
	}),
)
