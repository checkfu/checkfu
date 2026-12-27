import type { HarnessSession } from "../Harness/Session.ts"
import type { HarnessWorkspace } from "../Workspace/Host.ts"
import { storedProviderSpec } from "../Providers/CatalogProviders.ts"
import type { ProviderCredentials, StoredProviderAddress } from "../Providers/Credentials.ts"
import { loadModelTables } from "../Providers/ModelTables.ts"
import { providerFailureOf } from "../Providers/ProviderFailures.ts"
import { logWarning } from "../Log.ts"
import type { Api, Model } from "@earendil-works/pi-ai"
import { ownProperty } from "../Providers/Types.ts"
import type { WorkerObjectState } from "../Protocol/Cloudflare.ts"
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable"
import type {
	AgentChange,
	Extension,
	ToolRegistration,
	UserInput,
} from "@earendil-works/pi-durable"
import type { CodemodeRemote } from "@earendil-works/pi-codemode/portable"
import type { PiHarness, PiSubmitOptions } from "agents/harness/pi"
import * as Effect from "effect/Effect"
import * as PubSub from "effect/PubSub"
import * as Stream from "effect/Stream"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Semaphore from "effect/Semaphore"
import { canonicalSessionOf } from "../Harness/RuntimeConversation.ts"
import { failedHarnessTurn } from "../Harness/HarnessTurn.ts"
import { REPEATED_CALLS_KEY, SPEND_STOP_KEY, toolLimitLog } from "../Harness/ToolLimit.ts"
import { replayAnswersExtension, replayGateExtension, replayLog } from "./PiReplay.ts"
import {
	endAtLimitExtension,
	repeatedCallsExtension,
	spendStopExtension,
} from "./PiRepeatedCalls.ts"
import { makeKeyedProviderUsageReceipts } from "../Harness/ProviderUsageReceipts.ts"
import type { ProviderUsageRecorder } from "../Harness/ProviderUsageReceipts.ts"
import type { PreviewPacket } from "../Protocol/PreviewEvents.ts"
import type {
	HarnessTurnOutcome,
	HarnessTurnRequest,
	McpServerError,
	McpTurn,
} from "../Harness/TurnContract.ts"
import {
	BROWSER_NETWORKING_BLOCKED,
	BrowserNetworkingPolicy,
	browserNetworkingPolicyOf,
	browserPolicyKey,
} from "../Protocol/BrowserNetworking.ts"
import {
	NO_BROWSER_LIVE_VIEW,
	BROWSER_HANDOFF_TOOL,
	browserToolOf,
	browserToolsetOf,
	enabledBrowserTools,
	liveViewOf,
} from "../Protocol/BrowserTools.ts"
import type { SessionBrowserLiveView } from "../Protocol/BrowserTools.ts"
import { builtinToolOf, canPrewarm } from "../Protocol/BuiltinTools.ts"
import { decodeAgentTools } from "../Protocol/Connectors.ts"
import type { AgentTool, CustomTool } from "../Protocol/Connectors.ts"
import { MAX_TOOL_CALLS_PER_TURN, Unattended } from "../Protocol/SessionFields.ts"
import type { ProviderCredentialCheck } from "../Providers/Catalog.ts"
import { piWorkspaceExtension } from "../Workspace/PiWorkspace.ts"
import { MCP_TURN_KEY, PiAdmittedExecution } from "./Admission.ts"
import { SCRIPT_DEADLINE, deadlineBeforeTurnEnds } from "../Workspace/CodeModeLimits.ts"
import { loadToolSurface, scriptOutputEnv, withScriptBounds } from "./Codemode.ts"
import type { ScriptOutputLocation } from "./Codemode.ts"
import { isContextChangeRequest } from "../Protocol/UsageRpc.ts"
import { isModelSpendRefused } from "./ModelUsageCalls.ts"
import type { ModelSpendRefused, ModelUsageRecorder, SettleUsageInput } from "./ModelUsageCalls.ts"
import { compactionShortCircuitFor, withCompactionShortCircuit } from "./Compaction.ts"
import { PI_HARNESS_SETTINGS, capOutputTokens } from "./PiContextBudget.ts"
import { actionsExtension, customToolsExtension } from "./PiActions.ts"
import { ASK_USER_TOOL, withAskUser } from "../Protocol/AskUser.ts"
import {
	abortPiDurableTurn,
	isConversationIdle,
	steerPiDurableTurn,
	answerPiDurableCall,
	pausePiDurableTurn,
	readPiDurableToolEvents,
	recoverPiDurableTurn,
	runPiDurableTurn,
} from "./PiDurableEngine.ts"
import {
	abortOperation,
	exportPiContext,
	changePiContext,
	importPiContext,
} from "./PiTurnHistory.ts"
import type { PiDurableBackend } from "./PiDurableEngine.ts"
import { previewModelRequests } from "./PiEventPreviews.ts"
import { toolTimingExtension, notingDeltas, turnTimingLog } from "../Harness/TurnTiming.ts"
import type { McpResultWorkspace } from "./PiMcp.ts"
import { dropRejectedImages } from "./PiImageQuarantine.ts"
import { MODEL_RETRY_POLICY, retryTransientModelFailures } from "./PiModelRetry.ts"
import type { BackupModels } from "./PiModelRetry.ts"
import { recordModelRequests } from "./PiModelUsage.ts"
import { createCheckfuRegistry } from "./PiRefusals.ts"
import { interruptPiRequestsOnOpen } from "./PiRequestRecovery.ts"
import { turnCallLog } from "./PiTurnCalls.ts"
import type { PiProviderRuntimeService } from "./Providers.ts"
import { LIVE_STREAM_LOOP_OPTIONS, withStreamLoopGuard } from "./RunValidation.ts"
import { BROWSER_NOT_OPENED, browserExtension, cdpExtension } from "./PiBrowser.ts"
import type { PiBrowserBindings } from "./PiBrowser.ts"
import { loadWebTools, webExtension } from "./PiWeb.ts"
import { historyExtension } from "./PiHistory.ts"
import type { PiHistory } from "../Protocol/History.ts"
import type { PiWebBindings } from "./PiWeb.ts"
import { subagentExtension } from "./Subagent.ts"
import { SqliteTurnFence } from "./TurnFence.ts"

type RawDurableObjectState = WorkerObjectState

/** Workspace host interface extended with script output file persistence for codemode runs. */
interface PiWorkspace extends HarnessWorkspace {
	readonly prewarm?: (turn: number, when: "on_tool_call" | "at_turn_start") => Promise<void>
	readonly writeScriptOutput: (
		turn: number,
		path: string,
		content: string | Uint8Array,
		taskId: `script:${string}`,
		signal?: AbortSignal,
	) => Promise<string | undefined>
}

/** Session-scoped MCP and OpenAPI connector controller exposing discovery, extensions, and error tracking. */
interface PiConnectorSession {
	/** The servers of the newest published turn. */
	readonly servers: () => McpTurn["servers"]
	readonly publish: (turn: number, mcp: McpTurn) => boolean
	readonly discover: (turn: number, signal?: AbortSignal) => Promise<void>
	readonly undiscovered: () => boolean
	readonly extensions: (workspace?: McpResultWorkspace) => ReadonlyArray<Extension>
	readonly toolOf: Parameters<typeof actionsExtension>[0]
	readonly mcpErrors: (turn: number) => ReadonlyArray<McpServerError>
	readonly dispose?: () => Promise<void>
}

type SessionMcp = PiConnectorSession

/** Dependency configuration passed to `makePiSession` to construct a Pi-backed `HarnessSession`. */
export interface PiSessionOptions {
	readonly state: RawDurableObjectState
	readonly providers: PiProviderRuntimeService
	readonly workspace: (sessionId: string) => PiWorkspace
	readonly workspacePrompt?: string
	readonly scriptOutput?: ScriptOutputLocation
	readonly codeMode: (sessionId: string) => CodemodeRemote
	readonly usage: ModelUsageRecorder
	readonly modelCredentials?: ProviderCredentials
	/** Browser Run and Worker Loader bindings. Without them the browser tools report they are unavailable. */
	readonly browser?: PiBrowserBindings
	/** The Workers AI binding for `web_fetch` and `web_search`. Without it they report they are unavailable. */
	readonly web?: PiWebBindings
	/** The session's event log, for `search_history` and `read_history`. Without it they are not offered. */
	readonly history?: (sessionId: string, turn: () => number) => PiHistory
	readonly createMcp?: (
		sessionId: string,
		turn: () => number,
		tools: () => ReadonlyArray<AgentTool>,
	) => Promise<PiConnectorSession>
}

class PiLifecycleHost {
	readonly ctx: RawDurableObjectState
	constructor(ctx: RawDurableObjectState) {
		this.ctx = ctx
	}
}

const ADMITTED_EXECUTION = "workspace-execution"
const STORED_PROVIDERS = "stored-providers"
const decodeAdmittedExecution = Schema.decodeUnknownSync(Schema.UndefinedOr(PiAdmittedExecution))
const AGENT_TOOLS = "agent-tools"
const BROWSER_NETWORKING = "browser-networking"
const BROWSER_STORAGE_KEY = "browser-session:browser:session:default"
const UNATTENDED = "unattended"
const MODEL_RECEIPT = "pi-pending-model-receipt"
const isUnpricedReceipt = (pending: SettleUsageInput | undefined): boolean =>
	pending?.usage_known === false && pending.cost.type === "unknown"
const decodeUnattended = Schema.decodeUnknownOption(Unattended)
const decodeBrowserNetworking = Schema.decodeUnknownOption(BrowserNetworkingPolicy)

/** What the backend needs of a `PiHarness`; the tests' in-memory backend has its own. */
export interface BackendHarness extends Pick<PiHarness, "pi" | "signal"> {
	readonly root: (options: { readonly agent: AgentChange }) => Promise<object>
	readonly submit: (
		input: UserInput,
		options: Pick<PiSubmitOptions, "whenBusy" | "whenIdle" | "onAbort"> & {
			readonly operationId: string
		},
	) => Promise<object>
	readonly wait: (
		operationId: string,
		options: { readonly signal?: AbortSignal },
	) => Promise<{ readonly status: string; readonly reason?: string }>
}

/** Adapts a `PiHarness`, turn fence, workspace entry, and credential checker into a `PiDurableBackend`. */
export const makePiHarnessBackend = (
	harness: BackendHarness,
	fence: Pick<SqliteTurnFence, "isCancelled" | "markCancelled">,
	reset: () => void,
	enterWorkspace: PiDurableBackend["enterWorkspace"],
	checkCredentials: (provider: string) => ProviderCredentialCheck,
): PiDurableBackend => {
	const lock = Semaphore.makeUnsafe(1)
	const withLock: PiDurableBackend["withLock"] = (effect) =>
		lock.withPermit(Effect.uninterruptible(effect))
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
		submit: async (input, operationId) => {
			await harness.submit(input, { operationId, whenBusy: "followUp", onAbort: "keep" })
		},
		steer: async (input, operationId) => {
			try {
				await harness.submit(input, { operationId, whenBusy: "steer", whenIdle: "reject" })
				return "steered"
			} catch (error) {
				if (isConversationIdle(error)) {
					return "idle"
				}
				throw error
			}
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

/** Validates turn number and harness target before delegating execution to `runPiDurableTurn`. */
export const runPiSessionTurn = (
	request: HarnessTurnRequest,
	backend: PiDurableBackend,
): Effect.Effect<HarnessTurnOutcome> =>
	!Number.isSafeInteger(request.turn) || request.turn <= 0
		? Effect.succeed(
				failedHarnessTurn("invalid_turn", "A Session turn must be a positive integer.", true),
			)
		: request.harness === undefined || request.harness === "pi"
			? runPiDurableTurn(backend, request)
			: Effect.succeed(
					failedHarnessTurn("harness_mismatch", "The Pi runtime accepts only Pi turns.", true),
				)

/** A Pi session, plus the one call that is about its browser and not about a turn. */
export type PiHarnessSession = HarnessSession & {
	readonly browserLiveView: () => Effect.Effect<SessionBrowserLiveView>
}

/** Constructs a full `HarnessSession` wiring Pi Durable, codemode, MCP, subagents, usage, and preview streams. */
export const makePiSession = (
	options: PiSessionOptions,
): Effect.Effect<PiHarnessSession & { readonly eraseConversation: () => Effect.Effect<void> }> =>
	Effect.gen(function* () {
		const rawCtx = options.state
		const sessionId = canonicalSessionOf(rawCtx.id.name)
		if (sessionId === undefined) {
			return yield* Effect.die(new Error("PiSession must be addressed by its session id."))
		}
		const sessionProviders = yield* options.providers.forSession({ sessionId })

		// Load workerd-only modules after Alchemy has evaluated the stack.
		const [
			{ Lifecycle: LifecycleClass, RemoteCodemodeSandbox },
			{ PiHarness: PiHarnessClass },
			{ ModelReceiptRecovery },
			withToolSurface,
		] = yield* Effect.promise(() =>
			Promise.all([
				import("./SessionRuntime.ts"),
				import("agents/harness/pi"),
				import("../Harness/ModelReceiptRecovery.ts"),
				loadToolSurface(),
			]),
		)

		// Construct the session's browser lazily once a turn or cold reopen supplies its networking
		// guardrails so limited environments never launch an unrestricted browser.
		const browserBindings = options.browser
		let browserNetworkingLoaded = false
		let cachedBrowserNetworking: BrowserNetworkingPolicy | undefined
		const readBrowserNetworking = (): BrowserNetworkingPolicy | undefined => {
			if (!browserNetworkingLoaded) {
				cachedBrowserNetworking = Option.getOrUndefined(
					decodeBrowserNetworking(rawCtx.storage.kv.get(BROWSER_NETWORKING)),
				)
				browserNetworkingLoaded = true
			}
			return cachedBrowserNetworking
		}
		const writeBrowserNetworking = (policy: BrowserNetworkingPolicy): boolean => {
			const previous = readBrowserNetworking()
			if (previous !== undefined && browserPolicyKey(previous) === browserPolicyKey(policy)) {
				return false
			}
			rawCtx.storage.kv.put(BROWSER_NETWORKING, policy)
			cachedBrowserNetworking = policy
			browserNetworkingLoaded = true
			return true
		}

		interface SessionBrowserHandle {
			readonly policyKey: string
			readonly browser: {
				readonly close: () => Promise<boolean>
				readonly liveView: (options?: {
					readonly mode?: "tab" | "devtools"
				}) => Promise<Parameters<typeof liveViewOf>[0]>
			}
			readonly tool: ToolRegistration
		}
		let sessionBrowser: SessionBrowserHandle | undefined

		const openStoredBrowser = async (policy?: BrowserNetworkingPolicy) => {
			if (browserBindings === undefined) {
				return undefined
			}
			const { Browser, DurableBrowserSessionStore, browserRun } =
				await import("./BrowserRuntime.ts")
			const provider =
				policy?.type === "limited"
					? browserRun(browserBindings.browser, {
							guardrails: { allowedDomains: [...policy.allowed_domains] },
						})
					: browserRun(browserBindings.browser)
			return new Browser({
				provider,
				store: new DurableBrowserSessionStore(rawCtx.storage),
			})
		}

		const closeSessionBrowser = async (): Promise<void> => {
			const current = sessionBrowser
			sessionBrowser = undefined
			if (current !== undefined) {
				await current.browser.close()
				return
			}
			if (browserBindings === undefined) {
				return
			}
			const stored = await rawCtx.storage.get(BROWSER_STORAGE_KEY)
			if (stored === undefined) {
				return
			}
			const browser = await openStoredBrowser(readBrowserNetworking())
			await browser?.close()
		}

		const ensureSessionBrowser = async (
			policy: BrowserNetworkingPolicy,
		): Promise<SessionBrowserHandle | undefined> => {
			if (browserBindings === undefined || policy.type === "blocked") {
				if (sessionBrowser !== undefined) {
					await closeSessionBrowser().catch(() => undefined)
				}
				return undefined
			}
			const key = browserPolicyKey(policy)
			if (sessionBrowser !== undefined && sessionBrowser.policyKey === key) {
				return sessionBrowser
			}
			if (sessionBrowser !== undefined) {
				await closeSessionBrowser().catch(() => undefined)
			}
			const [browser, { browserTool }] = await Promise.all([
				openStoredBrowser(policy),
				import("./BrowserRuntime.ts"),
			])
			if (browser === undefined) {
				return undefined
			}
			sessionBrowser = {
				policyKey: key,
				browser,
				tool: browserTool({ browser, loader: browserBindings.loader }),
			}
			return sessionBrowser
		}

		const workspace = options.workspace(sessionId)
		const workspaceDeclarations = yield* Effect.promise(() => workspace.declarations())
		let admittedExecutionLoaded = false
		let cachedAdmittedExecution: PiAdmittedExecution | undefined
		const admittedExecution = (): PiAdmittedExecution | undefined => {
			if (!admittedExecutionLoaded) {
				cachedAdmittedExecution = decodeAdmittedExecution(rawCtx.storage.kv.get(ADMITTED_EXECUTION))
				admittedExecutionLoaded = true
			}
			return cachedAdmittedExecution
		}
		const writeAdmittedExecution = (next: PiAdmittedExecution): void => {
			rawCtx.storage.kv.put<PiAdmittedExecution>(ADMITTED_EXECUTION, next)
			cachedAdmittedExecution = next
			admittedExecutionLoaded = true
		}
		let warmedTurn: number | undefined
		const prewarm = (turn: number, command?: string) => {
			const current = admittedExecution()
			if (
				current?.turn !== turn ||
				workspace.prewarm === undefined ||
				warmedTurn === turn ||
				!canPrewarm(current.builtins, command)
			) {
				return
			}
			warmedTurn = turn
			const when = command === undefined ? "at_turn_start" : "on_tool_call"
			rawCtx.waitUntil(workspace.prewarm(turn, when).catch(() => undefined))
		}
		const admittedTurn = (): number => admittedExecution()?.turn ?? 0
		const webBindings = options.web
		const sessionWebTools =
			webBindings === undefined
				? undefined
				: yield* Effect.promise(() =>
						loadWebTools(webBindings, () => admittedExecution()?.networking, sessionId),
					)
		const sessionHistory = options.history?.(sessionId, admittedTurn)
		const currentOperationId = (): string | null => admittedExecution()?.operationId ?? null
		const toolLimit = toolLimitLog(rawCtx.storage.kv)
		const repeatedCalls = toolLimitLog(rawCtx.storage.kv, REPEATED_CALLS_KEY)
		const spendStop = toolLimitLog(rawCtx.storage.kv, SPEND_STOP_KEY)
		const turnTiming = turnTimingLog(rawCtx.storage.kv)
		const replay = replayLog(rawCtx.storage.kv)
		const previews = yield* PubSub.sliding<PreviewPacket>(128)
		const turnCalls = turnCallLog(
			{ exec: (query, ...bindings) => rawCtx.storage.sql.exec(query, ...bindings) },
			(turn) => {
				const execution = admittedExecution()
				return (
					(execution?.turn === turn ? execution.maxToolCalls : undefined) ?? MAX_TOOL_CALLS_PER_TURN
				)
			},
		)
		const fence = new SqliteTurnFence({
			exec: (query, ...bindings) => rawCtx.storage.sql.exec(query, ...bindings),
		})
		let unattendedLoaded = false
		let cachedUnattended: Unattended | undefined
		const readUnattended = (): Unattended | undefined => {
			if (!unattendedLoaded) {
				cachedUnattended = Option.getOrUndefined(
					decodeUnattended(rawCtx.storage.kv.get(UNATTENDED)),
				)
				unattendedLoaded = true
			}
			return cachedUnattended
		}
		const keepUnattended = (value: Unattended): void => {
			if (readUnattended() === undefined) {
				rawCtx.storage.kv.put(UNATTENDED, value)
				cachedUnattended = value
				unattendedLoaded = true
			}
		}
		const gatedToolOf = (name: string) =>
			builtinToolOf(admittedExecution()?.builtins, name) ??
			(name === BROWSER_HANDOFF_TOOL && readBrowserNetworking()?.type === "cdp"
				? undefined
				: browserToolOf(browserToolsetOf(agentTools()), name)) ??
			mcp?.toolOf(name)
		let cachedAgentTools:
			| { readonly text: string; readonly tools: ReadonlyArray<AgentTool> }
			| undefined
		const loadAgentTools = () => {
			if (cachedAgentTools === undefined) {
				const text = rawCtx.storage.kv.get<string>(AGENT_TOOLS) ?? "[]"
				cachedAgentTools = { text, tools: decodeAgentTools(text) }
			}
			return cachedAgentTools
		}
		const agentTools = (): ReadonlyArray<AgentTool> => loadAgentTools().tools
		const customTools = (): ReadonlyArray<CustomTool> =>
			agentTools().filter((tool): tool is CustomTool => tool.type === "custom")
		const keepAgentTools = (text: string): boolean => {
			if (loadAgentTools().text === text) {
				return false
			}
			rawCtx.storage.kv.put(AGENT_TOOLS, text)
			cachedAgentTools = { text, tools: decodeAgentTools(text) }
			return true
		}
		const modelCredentials = options.modelCredentials
		const managedProviderFetch = (provider: string): typeof fetch | undefined => {
			const execution = admittedExecution()
			const binding = execution?.modelCredential
			if (execution === undefined || binding === undefined) {
				return undefined
			}
			return modelCredentials?.fetch(
				binding.id,
				provider,
				() => binding.provider === provider && currentOperationId() === execution.operationId,
			)
		}
		let mcp: SessionMcp | undefined
		const loadMcp = async (): Promise<SessionMcp | undefined> => {
			mcp ??= await options.createMcp?.(sessionId, admittedTurn, agentTools)
			return mcp
		}
		if (rawCtx.storage.kv.get<string>(MCP_TURN_KEY) !== undefined) {
			yield* Effect.promise(loadMcp)
		}
		const sandbox = withScriptBounds(
			new RemoteCodemodeSandbox({ remote: () => options.codeMode(sessionId) }),
		)

		const runWorkspace: Parameters<typeof piWorkspaceExtension>[2] = (call, signal, taskId) =>
			workspace.call(admittedTurn(), call, taskId, signal)
		const workspaceTools = piWorkspaceExtension(
			workspaceDeclarations,
			options.workspacePrompt,
			runWorkspace,
		)
		let catalog: ReturnType<typeof sessionProviders.createModels> | undefined
		let harnessModels: ReturnType<typeof sessionProviders.createModels> | undefined
		let cachedStoredAddresses: Readonly<Record<string, StoredProviderAddress>> | undefined
		const storedAddresses = (): Readonly<Record<string, StoredProviderAddress>> => {
			if (cachedStoredAddresses === undefined) {
				cachedStoredAddresses =
					rawCtx.storage.kv.get<Readonly<Record<string, StoredProviderAddress>>>(
						STORED_PROVIDERS,
					) ?? {}
			}
			return cachedStoredAddresses
		}
		yield* Effect.promise(() => loadModelTables(Object.keys(storedAddresses())))
		const invalidateKvCaches = (): void => {
			admittedExecutionLoaded = false
			cachedAdmittedExecution = undefined
			unattendedLoaded = false
			cachedUnattended = undefined
			browserNetworkingLoaded = false
			cachedBrowserNetworking = undefined
			cachedAgentTools = undefined
			cachedStoredAddresses = undefined
			catalog = undefined
			toolLimit.clear()
			repeatedCalls.clear()
			spendStop.clear()
			turnCalls.reset()
			fence.reset()
		}
		const storedProviders = () =>
			Object.entries(storedAddresses()).flatMap(([id, address]) => {
				const spec = storedProviderSpec(id, address)
				return spec === undefined ? [] : [spec]
			})
		const sessionModels = () =>
			(catalog ??= sessionProviders.createModels({
				currentOperationId,
				storedProviders: storedProviders(),
			}))
		const keepStoredProvider = (provider: string, address: StoredProviderAddress) => {
			const saved = storedAddresses()
			const current = ownProperty(saved, provider)
			if (current?.base_url === address.base_url && current.format === address.format) {
				return
			}
			const next = { ...saved, [provider]: address }
			rawCtx.storage.kv.put(STORED_PROVIDERS, next)
			cachedStoredAddresses = next
			catalog = undefined
			const built = sessionProviders
				.createModels({
					currentOperationId,
					managedProviderFetch,
					storedProviders: storedProviders(),
				})
				.getProvider(provider)
			if (built !== undefined) {
				harnessModels?.setProvider(built)
			}
		}
		const findModelCredential = async (id: string, provider: string) => {
			const found = (await modelCredentials?.find(id, provider)) ?? null
			if (found?.stored !== undefined) {
				await loadModelTables([provider])
				keepStoredProvider(provider, found.stored)
			}
			return found !== null
		}
		let registry = createCheckfuRegistry(sessionId)
		let sessionExtensions: ReadonlyArray<Extension> = []
		const installTools = async (): Promise<void> => {
			registry.install(replayGateExtension({ operationId: currentOperationId, log: replay }))
			const tools = agentTools()
			const browserToolset = browserToolsetOf(tools)
			let browserExtensions: ReadonlyArray<Extension> = []
			if (browserToolset !== undefined) {
				const policy = readBrowserNetworking() ?? { type: "blocked" as const }
				if (policy.type === "cdp") {
					browserExtensions = [cdpExtension(enabledBrowserTools(browserToolset), runWorkspace)]
				} else {
					// A browser that fails to open must not take the session's other tools with it.
					const handle = await ensureSessionBrowser(policy).catch(() => null)
					const unavailableReason =
						handle === null
							? BROWSER_NOT_OPENED
							: browserBindings !== undefined && policy.type === "blocked"
								? BROWSER_NETWORKING_BLOCKED
								: undefined
					browserExtensions = [
						browserExtension(enabledBrowserTools(browserToolset), handle?.tool, unavailableReason),
					]
				}
			}
			const extensions = withToolSurface(
				sandbox,
				[
					workspaceTools,
					...(mcp?.extensions({
						admittedTurn,
						acceptsImages: (provider, modelId) =>
							sessionModels().getModel(provider, modelId)?.input.includes("image") === true,
						saveFiles: (files, turn, taskId, signal) =>
							workspace.saveToolResultFiles(turn, files, taskId, signal),
						nobodyAnswers: () => readUnattended()?.custom_tools === "refuse",
					}) ?? []),
					customToolsExtension(withAskUser(customTools())),
					webExtension(
						sessionWebTools,
						customTools().map(({ name }) => name),
					),
					...(sessionHistory === undefined ? [] : [historyExtension(sessionHistory)]),
					...browserExtensions,
				],
				{
					deadline: () =>
						deadlineBeforeTurnEnds(
							SCRIPT_DEADLINE,
							admittedExecution()?.scriptsEndAtMs,
							Date.now(),
						),
				},
			)
			for (const left of sessionExtensions) {
				if (!extensions.some(({ name }) => name === left.name)) {
					registry.uninstall(left)
				}
			}
			for (const extension of extensions) {
				registry.install(extension)
			}
			sessionExtensions = extensions
			registry.install(toolTimingExtension(turnTiming))
			registry.install(
				spendStopExtension(() => {
					const operation = currentOperationId()
					return operation !== null && spendStop.reached(operation)
				}),
			)
			registry.install(
				repeatedCallsExtension({
					limit: () => admittedExecution()?.maxIdenticalToolCalls,
					operationId: currentOperationId,
					reached: repeatedCalls.mark,
				}),
			)
			registry.install(
				endAtLimitExtension(() => {
					const operation = currentOperationId()
					return (
						operation !== null && (toolLimit.reached(operation) || repeatedCalls.reached(operation))
					)
				}),
			)
			registry.install(subagentExtension(() => admittedExecution()?.subagents))
			registry.install(
				actionsExtension(
					gatedToolOf,
					{
						get limit() {
							return turnCalls(admittedTurn()).limit
						},
						admit: (taskId) => turnCalls(admittedTurn()).admit(taskId),
					},
					(name) =>
						name === ASK_USER_TOOL ||
						agentTools().some((tool) => tool.type === "custom" && tool.name === name),
					readUnattended,
					() => {
						const operation = currentOperationId()
						if (operation !== null) {
							toolLimit.mark(operation)
						}
					},
				),
			)
			registry.install(replayAnswersExtension({ operationId: currentOperationId, log: replay }))
		}

		const modelUsage = makeKeyedProviderUsageReceipts(rawCtx.storage, MODEL_RECEIPT, {
			...options.usage,
			settle: async (input) => {
				const stopped = await options.usage.settle(input)
				const operation = currentOperationId()
				if (stopped !== undefined && operation !== null) {
					spendStop.mark(operation)
				}
				return stopped
			},
		})
		const hasUnpricedReceipt = () => {
			for (const [, pending] of rawCtx.storage.kv.list<SettleUsageInput>({
				prefix: MODEL_RECEIPT,
			})) {
				if (isUnpricedReceipt(pending)) {
					return true
				}
			}
			return false
		}
		const receiptRecovery = new ModelReceiptRecovery("checkfu-pi-receipt-recovery", async () => {
			if (hasUnpricedReceipt()) {
				await modelUsage.recover()
			}
		})
		const scheduleReceiptRecovery = async () => {
			// A lost acknowledgement can replay a budget write for priced usage.
			if (hasUnpricedReceipt() && receiptRecovery.nextAttemptAt() === undefined) {
				await receiptRecovery.schedule()
			}
		}
		let summaryRefused: ModelSpendRefused["reason"] | undefined
		const meteredUsage: ProviderUsageRecorder = {
			...modelUsage,
			begin: async (input, signal) => {
				try {
					return await modelUsage.begin(input, signal)
				} catch (error) {
					if (isContextChangeRequest(input.request_id) && isModelSpendRefused(error)) {
						summaryRefused = error.reason
					}
					throw error
				}
			},
			settle: async (input) => {
				try {
					return await modelUsage.settle(input)
				} catch (error) {
					await scheduleReceiptRecovery()
					throw error
				}
			},
		}
		const turnModelIndex = (model: Model<Api>) =>
			admittedExecution()?.turnModels?.models.findIndex(
				({ provider, modelId }) => provider === model.provider && modelId === model.id,
			) ?? -1
		const turnModelAt = (index: number) => {
			const at = admittedExecution()?.turnModels?.models[index]
			return at === undefined ? undefined : harnessModels?.getModel(at.provider, at.modelId)
		}
		const turnModelMoves = () => admittedExecution()?.turnModels?.moves.length ?? 0
		const backupModels: BackupModels = {
			current: (model) => {
				const index = turnModelIndex(model)
				return index < 0 ? model : (turnModelAt(Math.max(index, turnModelMoves())) ?? model)
			},
			after: (model) => {
				const index = turnModelIndex(model)
				return index < 0 ? undefined : turnModelAt(Math.max(index + 1, turnModelMoves()))
			},
			moved: (from, to, failed) => {
				const execution = admittedExecution()
				// Two requests of one turn can fail on the same model; the turn moves on it once.
				if (
					execution?.turnModels === undefined ||
					turnModelIndex(to) !== execution.turnModels.moves.length + 1
				) {
					return
				}
				const move = {
					from: `${from.provider}/${from.id}`,
					to: `${to.provider}/${to.id}`,
					error_type: providerFailureOf(failed).error_type,
					segment: execution.segment,
				}
				writeAdmittedExecution({
					...execution,
					turnModels: {
						...execution.turnModels,
						moves: [...execution.turnModels.moves, move],
					},
				})
				logWarning("pi model fallback", { session_id: sessionId, turn: execution.turn, ...move })
			},
		}
		let harnessOpened = false
		// PiHarness calls this factory again when it reopens after a storage error.
		const harness = new PiHarnessClass({
			harness: async ({ storage, context, onWake }) => {
				if (harnessOpened) {
					invalidateKvCaches()
				}
				harnessOpened = true
				harnessModels = sessionProviders.createModels({
					currentOperationId,
					managedProviderFetch,
					storedProviders: storedProviders(),
				})
				registry = createCheckfuRegistry(sessionId)
				await installTools()
				const models = withCompactionShortCircuit(
					notingDeltas(
						previewModelRequests(
							retryTransientModelFailures(
								dropRejectedImages(
									recordModelRequests(
										withStreamLoopGuard(
											capOutputTokens(harnessModels),
											LIVE_STREAM_LOOP_OPTIONS,
											() => {
												const seconds = admittedExecution()?.streamIdleTimeoutSeconds
												if (seconds === undefined) {
													return undefined
												}
												// A silent first request may still take a backup model or one bounded retry.
												turnTiming.awaitRequest(seconds * 1000 + MODEL_RETRY_POLICY.maxDelayMs)
												return seconds * 1000
											},
										),
										sessionId,
										admittedTurn,
										(model) =>
											sessionProviders.pricingFor(model, {
												currentOperationId,
												storedProviders: storedProviders(),
											}),
										meteredUsage,
									),
									sessionId,
								),
								sessionId,
								MODEL_RETRY_POLICY,
								backupModels,
							),
							sessionId,
							admittedExecution,
							(packet) => {
								PubSub.publishUnsafe(previews, packet)
							},
							prewarm,
						),
						turnTiming.token,
					),
					compactionShortCircuitFor(registry),
				)
				const pi = await Harness.open(
					storage,
					{
						models,
						registry,
						onWake,
						settings: PI_HARNESS_SETTINGS,
						env: () => {
							const token = { turn: admittedTurn() }
							return scriptOutputEnv(options.scriptOutput, (path, content, signal) => {
								const taskId = `script:${crypto.randomUUID()}` as const
								return workspace.writeScriptOutput(token.turn, path, content, taskId, signal)
							})
						},
					},
					context,
				)
				try {
					await interruptPiRequestsOnOpen(pi, context, sessionId, () =>
						turnTiming.interruptOnOpen((op) => fence.isCancelled(op)),
					)
					return pi
				} catch (error) {
					await pi.close(BACKGROUND_CONTEXT).catch(() => undefined)
					throw error
				}
			},
		})
		const lifecycle = new LifecycleClass(new PiLifecycleHost(rawCtx))
			.use(harness)
			.use(receiptRecovery)
		const harnessBackend = makePiHarnessBackend(
			harness,
			fence,
			() => {
				rawCtx.abort("A turn did not stop when aborted")
			},
			async (turn, operationId, repliesOnly) => {
				const entered = repliesOnly === true ? true : await workspace.enter(turn)
				if (entered) {
					writeAdmittedExecution({
						turn,
						operationId,
						segment: 1,
					})
				}
				return entered
			},
			(provider) => sessionProviders.checkCredentials(provider),
		)
		const backend: PiDurableBackend = {
			...harnessBackend,
			hasModelCredential: findModelCredential,
			model: (provider, modelId) => sessionModels().getModel(provider, modelId),
			enterPreviewSegment: (operationId, segment) => {
				const current = admittedExecution()
				if (current?.operationId === operationId && current.segment < segment) {
					writeAdmittedExecution({
						...current,
						segment,
					})
				}
			},
			turnCalls,
			toolLimitReached: toolLimit.reached,
			repeatedCallsReached: repeatedCalls.reached,
			turnTiming,
			publishMcp: async (request) => {
				const execution = admittedExecution()
				if (
					execution?.operationId === request.operationId &&
					(request.modelCredentialId !== undefined ||
						request.builtins !== undefined ||
						request.subagents !== undefined ||
						request.streamIdleTimeoutSeconds !== undefined ||
						request.fallbacks !== undefined ||
						request.maxIdenticalToolCalls !== undefined ||
						request.maxToolCalls !== undefined ||
						request.scriptsEndAtMs !== undefined ||
						(request.networking !== undefined && request.networking !== null))
				) {
					writeAdmittedExecution({
						...execution,
						...(request.modelCredentialId === undefined
							? {}
							: {
									modelCredential: { id: request.modelCredentialId, provider: request.provider },
								}),
						...(request.builtins === undefined ? {} : { builtins: request.builtins }),
						...(request.subagents === undefined ? {} : { subagents: request.subagents }),
						...(request.streamIdleTimeoutSeconds === undefined
							? {}
							: { streamIdleTimeoutSeconds: request.streamIdleTimeoutSeconds }),
						...(request.fallbacks === undefined
							? {}
							: {
									turnModels: {
										models: [
											{ provider: request.provider, modelId: request.modelId },
											...request.fallbacks,
										],
										moves: execution.turnModels?.moves ?? [],
									},
								}),
						...(request.maxIdenticalToolCalls === undefined
							? {}
							: { maxIdenticalToolCalls: request.maxIdenticalToolCalls }),
						...(request.maxToolCalls === undefined ? {} : { maxToolCalls: request.maxToolCalls }),
						...(request.scriptsEndAtMs === undefined
							? {}
							: { scriptsEndAtMs: request.scriptsEndAtMs }),
						...(request.networking === undefined || request.networking === null
							? {}
							: { networking: request.networking }),
					})
				}
				if (
					request.repliesOnly !== true &&
					request.builtins?.prewarm === "at_turn_start" &&
					execution?.operationId === request.operationId
				) {
					prewarm(request.turn)
				}
				if (request.unattended !== undefined) {
					keepUnattended(request.unattended)
				}
				if (request.replay !== undefined) {
					replay.start(request.operationId, request.replay)
				}
				// A request names its tools and its servers, an empty list included, or leaves them out, and
				// then the saved ones stay.
				const session =
					request.mcp === undefined
						? undefined
						: request.mcp.servers.length === 0
							? mcp
							: await loadMcp()
				const before = JSON.stringify(session?.servers() ?? [])
				const published =
					session !== undefined &&
					request.mcp !== undefined &&
					session.publish(request.turn, request.mcp)
				const serversChanged = JSON.stringify(session?.servers() ?? []) !== before
				const toolsChanged = request.tools !== undefined && keepAgentTools(request.tools)
				let browserPolicyChanged = false
				if (browserToolsetOf(agentTools()) === undefined) {
					if (toolsChanged) {
						await closeSessionBrowser().catch(() => undefined)
					}
				} else {
					const incomingNetworking =
						request.networking !== undefined ? request.networking : request.mcp?.networking
					const nextPolicy =
						incomingNetworking !== undefined
							? request.browserProvider === "cdp"
								? { type: "cdp" as const }
								: browserNetworkingPolicyOf(incomingNetworking)
							: (readBrowserNetworking() ?? { type: "blocked" as const })
					browserPolicyChanged = writeBrowserNetworking(nextPolicy)
					if (browserPolicyChanged) {
						await closeSessionBrowser().catch(() => undefined)
					}
				}
				if (serversChanged || toolsChanged || browserPolicyChanged) {
					await installTools()
				}
				return published && session !== undefined && session.undiscovered()
			},
			discoverMcp: async (request, signal) => {
				await mcp?.discover(request.turn, signal)
				await installTools()
			},
			mcpToolOf: gatedToolOf,
			mcpErrors: (turn) => mcp?.mcpErrors(turn) ?? [],
			modelFallbacks: (operationId) => {
				const execution = admittedExecution()
				return execution?.operationId === operationId
					? (execution.turnModels?.moves ?? []).filter(
							({ segment }) => segment === execution.segment,
						)
					: []
			},
			savedCredential: (operationId, provider) => {
				const execution = admittedExecution()
				if (execution?.operationId !== operationId) {
					return undefined
				}
				const saved = execution.modelCredential
				return saved?.provider === provider ? saved.id : null
			},
		}

		return {
			watchPreviews: (askedSessionId) =>
				askedSessionId === rawCtx.id.name ? Stream.fromPubSub(previews) : Stream.empty,
			alarm: () =>
				Effect.promise(async () => {
					try {
						if (receiptRecovery.nextAttemptAt() === undefined || !hasUnpricedReceipt()) {
							await modelUsage.recover()
						}
					} catch (error) {
						if (!hasUnpricedReceipt()) {
							throw error
						}
						// The turn can stop before its receipt reaches the API Worker.
						await scheduleReceiptRecovery()
					} finally {
						await lifecycle.alarm()
					}
				}),
			recoverTurn: (operationId, segment) => recoverPiDurableTurn(backend, operationId, segment),
			runTurn: (request) => runPiSessionTurn(request, backend),
			abortTurn: (operationId) => abortPiDurableTurn(backend, operationId),
			steerTurn: (operationId, steerOperationId, text) =>
				steerPiDurableTurn(backend, operationId, steerOperationId, text),
			pauseUsage: (operationId, pause, segment) =>
				pausePiDurableTurn(backend, operationId, pause, segment),
			toolEvents: (operationId, segment) => readPiDurableToolEvents(backend, operationId, segment),
			answerCall: (toolUseId, answer) => answerPiDurableCall(backend, toolUseId, answer),
			exportContext: (cut) => exportPiContext(backend, cut),
			importContext: (turn, messages) => importPiContext(backend, turn, messages),
			changeContext: (change) =>
				Effect.suspend(() => {
					summaryRefused = undefined
					return changePiContext(backend, change).pipe(
						Effect.map((result) =>
							typeof result === "string" ? result : (summaryRefused ?? result),
						),
						Effect.catchDefect((defect) =>
							summaryRefused === undefined ? Effect.die(defect) : Effect.succeed(summaryRefused),
						),
					)
				}),
			browserLiveView: () =>
				Effect.promise(async () => {
					if (sessionBrowser !== undefined) {
						return liveViewOf(await sessionBrowser.browser.liveView({ mode: "tab" }))
					}
					if (browserBindings === undefined) {
						return NO_BROWSER_LIVE_VIEW
					}
					const stored = await rawCtx.storage.get(BROWSER_STORAGE_KEY)
					if (stored === undefined) {
						return NO_BROWSER_LIVE_VIEW
					}
					const policy = readBrowserNetworking()
					if (policy?.type === "blocked" || policy?.type === "cdp") {
						return NO_BROWSER_LIVE_VIEW
					}
					if (policy !== undefined) {
						const handle = await ensureSessionBrowser(policy)
						return liveViewOf(await handle?.browser.liveView({ mode: "tab" }))
					}
					const browser = await openStoredBrowser()
					return liveViewOf(await browser?.liveView({ mode: "tab" }))
				}),
			eraseConversation: () =>
				Effect.promise(async () => {
					try {
						try {
							await closeSessionBrowser()
						} catch {
							// Best-effort browser close; never skip harness disposal or storage wipe.
						}
						try {
							await harness.dispose()
						} catch {
							// Best-effort harness disposal; never skip storage wipe.
						}
						try {
							await rawCtx.storage.deleteAlarm()
						} finally {
							await rawCtx.storage.deleteAll()
						}
					} finally {
						try {
							await mcp?.dispose?.()
						} catch {
							// Best-effort MCP cleanup; always reset in-memory state.
						}
						invalidateKvCaches()
						harnessOpened = false
						harnessModels = undefined
						mcp = undefined
						sessionBrowser = undefined
					}
				}),
		}
	})
