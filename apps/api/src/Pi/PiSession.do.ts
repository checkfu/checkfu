import { isAgentHarness } from "@checkfu/sdk/AgentInput"
import { AlternateHarnessWorker } from "../Harness/AlternateHarness.ts"
import { failedHarnessTurn, interruptedTurn } from "../Harness/HarnessTurn.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import type {
	CloudflareAiBindingLike,
	ProviderCredentialCheck,
	ProviderSpec,
} from "@checkfu/pi-providers/catalog"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable"
import { decodeAgentTools } from "@checkfu/domain/Mcp/McpServers"
import type { AgentTool, CustomTool } from "@checkfu/domain/Mcp/McpServers"
import type { ModelUsage } from "@checkfu/domain/Session/SessionTypes"
import { Unattended } from "@checkfu/domain/Session/SessionTypes"
import type { PiHarness } from "agents/harness/pi"
import * as Effect from "effect/Effect"
import * as PubSub from "effect/PubSub"
import * as Stream from "effect/Stream"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import { ApiWorker, bindApiAs } from "../Api.ts"
import { Connection } from "../Connection/Connection.do.ts"
import { placedStub, placement } from "../Placement.ts"
import { SessionWorkspace } from "../Workspace/SessionWorkspace.do.ts"
import { workspaceExtension, workspaceToolDeclarations } from "../Workspace/WorkspaceTools.ts"
import { checkCatalogProviderCredentials } from "./PiCatalog.ts"
import {
	codemodeSandboxes,
	loadToolSurface,
	scriptOutputEnv,
	withScriptBounds,
} from "./PiCodemode.ts"
import { PI_HARNESS_SETTINGS } from "./PiContextBudget.ts"
import { actionsExtension, customToolsExtension } from "./PiActions.ts"
import {
	abortOperation,
	abortPiDurableTurn,
	closeUnsubmittedPiDurableTurn,
	answerPiDurableCall,
	pausePiDurableTurn,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "./PiDurableEngine.ts"
import type { PiDurableBackend } from "./PiDurableEngine.ts"
import { toProviderRuntimeConfig } from "./PiModels.ts"
import type { ProviderApiKeysInput } from "./PiModels.ts"
import { PiProviderRuntime, loadEnvPiProviderRuntime } from "./PiProviderRuntime.ts"
import type { SessionMcp } from "./PiMcpSession.ts"
import { previewModelRequests } from "./PiEventPreviews.ts"
import { recordModelRequests } from "./PiModelUsage.ts"
import type { PreviewPacket } from "./PiEventPreviews.ts"
import { createCheckfuRegistry } from "./PiRefusals.ts"
import { MCP_TURN_KEY, turnOperationId } from "./PiTurn.ts"
import type { PiActionAnswer, PiTurnOutcome, PiTurnRequest } from "./PiTurn.ts"
import { turnCallLog } from "./PiTurnCalls.ts"
import { SqliteTurnFence } from "./TurnFence.ts"

export { PiProviderRuntime, loadEnvPiProviderRuntime } from "./PiProviderRuntime.ts"
export type { PiProviderRuntimeService, PiSessionProviders } from "./PiProviderRuntime.ts"

type RawDurableObjectState = Cloudflare.DurableObjectState["Service"]["raw"]

class PiSessionHost {
	readonly ctx: RawDurableObjectState
	constructor(ctx: RawDurableObjectState) {
		this.ctx = ctx
	}
}

const ADMITTED_TURN = "workspace-turn"
const ADMITTED_EXECUTION = "workspace-execution"

interface AdmittedExecution {
	readonly turn: number
	readonly operationId: string
}
const AGENT_TOOLS = "agent-tools"
const UNATTENDED = "unattended"
const decodeUnattended = Schema.decodeUnknownOption(Unattended)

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
	const lock = Semaphore.makeUnsafe(1)
	const withLock: PiDurableBackend["withLock"] = (effect) =>
		lock.withPermit(Effect.uninterruptible(effect))
	const runtimeConfig = toProviderRuntimeConfig(apiKeys, undefined, options)
	const customProviders = options?.customProviders
	const checkCredentials = (provider: string): ProviderCredentialCheck =>
		options?.checkCredentials !== undefined
			? options.checkCredentials(provider)
			: checkCatalogProviderCredentials(provider, runtimeConfig, customProviders)
	const stoppable = new Map<string, Set<AbortController>>()

	return {
		withLock,
		hasApiKey: (provider) => checkCredentials(provider).ok,
		missingCredentialsMessage: (provider) => {
			const check = checkCredentials(provider)
			return check.ok ? `Missing credentials for provider "${provider}".` : check.message
		},
		reset: Effect.andThen(Effect.sync(reset), Effect.never),
		isCancelled: (operationId) => fence.isCancelled(operationId),
		untilCancelled: async (operationId, work) => {
			const controller = new AbortController()
			const running = stoppable.get(operationId) ?? new Set()
			stoppable.set(operationId, running.add(controller))
			if (fence.isCancelled(operationId)) {
				controller.abort()
			}
			try {
				return await work(controller.signal)
			} finally {
				running.delete(controller)
				if (running.size === 0) {
					stoppable.delete(operationId)
				}
			}
		},
		enterWorkspace,
		pi: () => harness.pi(),
		ensureRoot: async (agent) => {
			const pi = await harness.pi()
			const conversation = await pi.conversation(ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT)
			if (conversation === undefined) {
				await harness.root({ agent })
			} else {
				await conversation.configure(agent, BACKGROUND_CONTEXT)
			}
		},
		submit: async (text, operationId) => {
			await harness.submit(text, { operationId, whenBusy: "followUp", onAbort: "keep" })
		},
		wait: async (operationId, signal) => {
			const result = await harness.wait(operationId, signal === undefined ? {} : { signal })
			return result.status === "done"
				? { status: "done" }
				: result.reason === undefined
					? { status: "unanswered" }
					: { status: "unanswered", reason: result.reason }
		},
		signal: (taskId, token, key, value) => harness.signal(taskId, token, key, value),
		abort: (operationId) =>
			Effect.uninterruptible(
				Effect.suspend(() => {
					fence.markCancelled(operationId)
					for (const controller of stoppable.get(operationId) ?? []) {
						controller.abort()
					}
					return withLock(
						Effect.promise(async () => {
							await abortOperation(await harness.pi(), operationId)
							return true
						}),
					)
				}),
			),
	}
}

export interface PiSessionShape {
	readonly watchPreviews: (sessionId: string) => Stream.Stream<PreviewPacket>
	readonly alarm: (info?: Cloudflare.AlarmInvocationInfo) => Effect.Effect<void>
	readonly recoverTurn: (operationId: string) => Effect.Effect<PiTurnOutcome | null>
	readonly closeUnsubmittedTurn: (operationId: string) => Effect.Effect<boolean>
	readonly runTurn: (request: PiTurnRequest) => Effect.Effect<PiTurnOutcome>
	readonly abortTurn: (operationId: string) => Effect.Effect<boolean>
	readonly pauseUsage: (operationId: string, pause: string) => Effect.Effect<ModelUsage>
	readonly answerCall: (
		toolUseId: string,
		answer: typeof PiActionAnswer.Type,
	) => Effect.Effect<"delivered" | "gone">
}

export class PiSession extends Cloudflare.DurableObject<PiSession, PiSessionShape>()("PiSession") {}

export const runPiSessionTurn = (
	request: PiTurnRequest,
	backend: PiDurableBackend,
	owner: {
		readonly read: () => string | undefined
		readonly write: (harness: NonNullable<PiTurnRequest["harness"]>) => void
	},
	runAlternate: () => Effect.Effect<PiTurnOutcome>,
): Effect.Effect<PiTurnOutcome> =>
	Effect.suspend(() => {
		const harness = request.harness ?? "pi"
		const current = owner.read()
		if (current !== undefined && current !== harness) {
			return Effect.succeed(
				failedHarnessTurn("harness_mismatch", "The session is bound to a different harness.", true),
			)
		}
		if (backend.isCancelled(request.operationId)) {
			// Check the Pi journal before answering an abort that may have followed settlement.
			return harness === "pi" ? runPiDurableTurn(backend, request) : Effect.succeed(interruptedTurn)
		}
		owner.write(harness)
		return harness === "pi" ? runPiDurableTurn(backend, request) : runAlternate()
	})

const piSessionInit = Effect.gen(function* () {
	const state = yield* Cloudflare.DurableObjectState
	const injectedRuntime = yield* Effect.serviceOption(PiProviderRuntime)
	const providerRuntime = Option.isSome(injectedRuntime)
		? injectedRuntime.value
		: yield* loadEnvPiProviderRuntime
	const workspaces = yield* SessionWorkspace
	const connections = yield* Connection
	const api = yield* bindApiAs("harness", Cloudflare.Worker.ref(ApiWorker))
	const sandboxes = yield* codemodeSandboxes
	const where = yield* Effect.orDie(placement)
	const alternate = yield* Cloudflare.Workers.bindWorker(
		Cloudflare.Worker.ref(AlternateHarnessWorker),
	)
	return { state, providerRuntime, workspaces, connections, api, sandboxes, where, alternate }
})

export const PiSessionLive = PiSession.make(
	Effect.map(
		piSessionInit,
		({ state, providerRuntime, workspaces, connections, api, sandboxes, where, alternate }) =>
			Effect.gen(function* () {
				const rawCtx = state.raw
				const sessionId = rawCtx.id.name
				if (sessionId === undefined) {
					return yield* Effect.die(new Error("PiSession must be addressed by its session id."))
				}
				const sessionProviders = yield* providerRuntime.forSession({ sessionId })
				const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())

				// Load workerd-only modules after Alchemy has evaluated the stack.
				const [
					{ Lifecycle: LifecycleClass },
					{ PiHarness: PiHarnessClass },
					{ RemoteCodemodeSandbox },
					withToolSurface,
				] = yield* Effect.promise(() =>
					Promise.all([
						import("agents/lifecycle"),
						import("agents/harness/pi"),
						import("@earendil-works/pi-codemode/portable"),
						loadToolSurface(),
					]),
				)

				const workspaceStub = placedStub(workspaces, where)
				const workspace = () => workspaceStub(sessionId)
				const workspaceDeclarations = yield* Effect.promise(() => workspaceToolDeclarations())
				const admittedExecution = () => rawCtx.storage.kv.get<AdmittedExecution>(ADMITTED_EXECUTION)
				const legacyAdmittedTurn = () => rawCtx.storage.kv.get<number>(ADMITTED_TURN)
				const admittedTurn = (): number => admittedExecution()?.turn ?? legacyAdmittedTurn() ?? 0
				const currentOperationId = (): string | null => {
					const execution = admittedExecution()
					if (execution !== undefined) {
						return execution.operationId
					}
					const previousTurn = legacyAdmittedTurn()
					return previousTurn === undefined ? null : turnOperationId(previousTurn)
				}
				const previews = yield* PubSub.sliding<PreviewPacket>(128)
				const turnCalls = turnCallLog({
					exec: (query, ...bindings) => rawCtx.storage.sql.exec(query, ...bindings),
				})
				let unattended = Option.getOrUndefined(decodeUnattended(rawCtx.storage.kv.get(UNATTENDED)))
				let declared: ReadonlyArray<AgentTool> | undefined
				const agentTools = (): ReadonlyArray<AgentTool> => {
					if (declared === undefined) {
						const saved = rawCtx.storage.kv.get<string>(AGENT_TOOLS)
						declared = saved === undefined ? [] : decodeAgentTools(saved)
					}
					return declared
				}
				const keepAgentTools = (text: string): boolean => {
					if (rawCtx.storage.kv.get<string>(AGENT_TOOLS) !== undefined) {
						return false
					}
					rawCtx.storage.kv.put(AGENT_TOOLS, text)
					declared = undefined
					return true
				}
				const connectionStub = placedStub(connections, where)
				let mcp: SessionMcp | undefined
				const loadMcp = async (): Promise<SessionMcp> => {
					const { makeSessionMcp, vaultsOver } = await import("./PiMcpSession.ts")
					mcp ??= makeSessionMcp({
						kv: {
							get: (key) => rawCtx.storage.kv.get<string>(key),
							put: (key, value) => {
								rawCtx.storage.kv.put(key, value)
							},
						},
						vaults: vaultsOver(
							(vaultId) => {
								const vault = connectionStub(vaultId)
								return {
									mcpList: (...asked) => runPromise(vault.mcpList(...asked)),
									mcpCall: (...asked) => runPromise(vault.mcpCall(...asked)),
									mcpCancel: (callId) => runPromise(vault.mcpCancel(callId)),
									apiCall: (...asked) => runPromise(vault.apiCall(...asked)),
								}
							},
							sessionId,
							(vaultId, credentialId, signal) =>
								runPromise(api.credentialAccess(vaultId, credentialId), { signal }),
						),
						admittedTurn,
						agentTools,
					})
					return mcp
				}
				if (rawCtx.storage.kv.get<string>(MCP_TURN_KEY) !== undefined) {
					yield* Effect.promise(loadMcp)
				}
				const sandboxStub = placedStub(sandboxes, where)
				const sandbox = withScriptBounds(
					new RemoteCodemodeSandbox({
						remote: () => ({
							execute: (request, exchange) =>
								runPromise(sandboxStub(sessionId).execute(request, exchange)),
						}),
					}),
				)

				const workspaceTools = workspaceExtension(workspaceDeclarations, (call, signal, taskId) => {
					const token = { turn: admittedTurn() }
					const owner = workspace()
					return runPromise(
						owner
							.runTool(call, token, taskId)
							.pipe(Effect.onInterrupt(() => Effect.ignore(owner.stopTask(token, taskId)))),
						signal === undefined ? undefined : { signal },
					)
				})
				let registry = createCheckfuRegistry()
				const installTools = () => {
					for (const extension of withToolSurface(sandbox, [
						workspaceTools,
						...(mcp?.extensions() ?? []),
						customToolsExtension(
							agentTools().filter((tool): tool is CustomTool => tool.type === "custom"),
						),
					])) {
						registry.install(extension)
					}
					registry.install(
						actionsExtension(
							(name) => mcp?.toolOf(name),
							{ admit: (taskId) => turnCalls(admittedTurn()).admit(taskId) },
							(name) => agentTools().some((tool) => tool.type === "custom" && tool.name === name),
							() => unattended,
						),
					)
				}

				// PiHarness calls this factory again when it reopens after a storage error.
				const harness = new PiHarnessClass({
					harness: ({ storage, context, onWake }) => {
						const models = previewModelRequests(
							recordModelRequests(
								sessionProviders.createModels({ currentOperationId }),
								sessionId,
								admittedTurn,
								(model) => sessionProviders.pricingFor(model),
								{
									begin: async (input) => {
										const receipt = await runPromise(
											api.beginModelUsage(input).pipe(Effect.retry({ times: 2 })),
										)
										if (!receipt.ok) {
											throw new Error("Model usage admission refused.")
										}
									},
									settle: async (input) => {
										const receipt = await runPromise(
											api.settleModelUsage(input).pipe(Effect.retry({ times: 2 })),
										)
										if (!receipt.ok) {
											throw new Error("Model usage settlement refused.")
										}
									},
								},
							),
							sessionId,
							admittedTurn,
							(packet) => {
								PubSub.publishUnsafe(previews, packet)
							},
						)
						registry = createCheckfuRegistry()
						installTools()
						return Harness.open(
							storage,
							{
								models,
								registry,
								onWake,
								settings: PI_HARNESS_SETTINGS,
								env: () => {
									const token = { turn: admittedTurn() }
									return scriptOutputEnv((path, content, signal) => {
										const owner = workspace()
										const taskId = `script:${crypto.randomUUID()}` as const
										return runPromise(
											owner
												.writeScriptOutput(path, content, token, taskId)
												.pipe(
													Effect.onInterrupt(() => Effect.ignore(owner.stopTask(token, taskId))),
												),
											signal === undefined ? undefined : { signal },
										)
									})
								},
							},
							context,
						)
					},
				})
				const lifecycle = new LifecycleClass(new PiSessionHost(rawCtx)).use(harness)
				const fence = new SqliteTurnFence({
					exec: (query, ...bindings) => rawCtx.storage.sql.exec(query, ...bindings),
				})
				const harnessBackend = makePiHarnessBackend(
					harness,
					fence,
					{},
					() => {
						rawCtx.abort("A turn did not stop when aborted")
					},
					async (turn, operationId) => {
						const entered = await runPromise(workspace().enter({ turn }))
						if (entered) {
							rawCtx.storage.kv.put<AdmittedExecution>(ADMITTED_EXECUTION, { turn, operationId })
							rawCtx.storage.kv.put(ADMITTED_TURN, turn)
						}
						return entered
					},
					{
						checkCredentials: (provider) => sessionProviders.checkCredentials(provider),
					},
				)
				const backend: PiDurableBackend = {
					...harnessBackend,
					turnCalls,
					publishMcp: async (request) => {
						if (request.unattended !== undefined && unattended === undefined) {
							rawCtx.storage.kv.put(UNATTENDED, request.unattended)
							unattended = request.unattended
						}
						const session = request.mcp === undefined ? undefined : await loadMcp()
						const published =
							session !== undefined &&
							request.mcp !== undefined &&
							session.publish(request.turn, request.mcp)
						if (request.tools !== undefined && keepAgentTools(request.tools)) {
							installTools()
						}
						return published && session !== undefined && session.undiscovered()
					},
					discoverMcp: async (request, signal) => {
						await mcp?.discover(request.turn, signal)
						installTools()
					},
					mcpToolOf: (name) => mcp?.toolOf(name),
				}

				const ownerKey = "checkfu-session-harness"
				const alternateOwnsSession = () => {
					const owner = rawCtx.storage.kv.get(ownerKey)
					return owner !== undefined && owner !== "pi"
				}
				const runTurn = (request: PiTurnRequest) =>
					Effect.suspend(() => {
						const harness = request.harness ?? "pi"
						if (!isAgentHarness(harness)) {
							return Effect.succeed(
								failedHarnessTurn(
									"unsupported_harness",
									"The pinned agent revision uses a harness that is no longer available.",
									true,
								),
							)
						}
						const owner = rawCtx.storage.kv.get<string>(ownerKey)
						if (owner !== undefined && owner !== harness) {
							return Effect.succeed(
								failedHarnessTurn(
									"harness_mismatch",
									"The session is bound to a different harness.",
									true,
								),
							)
						}
						if (fence.isCancelled(request.operationId)) {
							return Effect.succeed(interruptedTurn)
						}
						rawCtx.storage.kv.put(ownerKey, harness)
					},
				}

				return {
					watchPreviews: (askedSessionId) =>
						askedSessionId === sessionId ? Stream.fromPubSub(previews) : Stream.empty,
					alarm: () => Effect.promise(() => lifecycle.alarm()),
					recoverTurn: (operationId) =>
						!alternateOwnsSession()
							? recoverPiDurableTurn(backend, operationId)
							: Effect.orDie(alternate.recoverTurn(sessionId, operationId)),
					closeUnsubmittedTurn: (operationId) =>
						!alternateOwnsSession()
							? closeUnsubmittedPiDurableTurn(backend, operationId, (id) => fence.markCancelled(id))
							: Effect.orDie(alternate.closeUnsubmittedTurn(sessionId, operationId)),
					runTurn: (request) =>
						runPiSessionTurn(request, backend, owner, () =>
							Effect.orDie(alternate.runTurn(sessionId, request)),
						),
					abortTurn: (operationId) =>
						!alternateOwnsSession()
							? abortPiDurableTurn(backend, operationId)
							: Effect.orDie(alternate.abortTurn(sessionId, operationId)),
					pauseUsage: (operationId, pause) => pausePiDurableTurn(backend, operationId, pause),
					answerCall: (toolUseId, answer) => answerPiDurableCall(backend, toolUseId, answer),
				}
			}),
	),
)
