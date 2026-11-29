import { ApiWorker, bindApiAs } from "../Api.ts"
import type { ModelUsage } from "@checkfu/domain/Session/SessionTypes"
import type { HarnessToolHost } from "./HarnessTools.ts"
import { makeManagedToolHost } from "./ManagedToolHost.ts"
import { makeHarnessToolActions, toolError } from "./ToolActions.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { PiHarnessWorker } from "../Pi/PiHarness.ts"
import { localDevBaseUrl } from "../Pi/PiModels.ts"
import type { PiActionAnswer, PiTurnOutcome, PiTurnRequest } from "../Pi/PiTurn.ts"
import { optionalSecret } from "../Secrets.ts"
import { turnCallLog } from "../Pi/PiTurnCalls.ts"
import { SqliteTurnFence } from "../Pi/TurnFence.ts"
import { workspaceToolDeclarations } from "../Workspace/WorkspaceTools.ts"
import { makeAlternateTurns } from "./AlternateTurns.ts"
import { customHarnessRegistration } from "./CustomHarnessDeployment.ts"
import { failedHarnessTurn } from "./HarnessTurn.ts"
import { cancelOpenCodeOperation } from "./OpenCodeToolPauses.ts"

export interface DurableHarnessSessionShape {
	readonly runTurn: (request: PiTurnRequest) => Effect.Effect<PiTurnOutcome>
	readonly recoverTurn: (operation: string) => Effect.Effect<PiTurnOutcome | null>
	readonly abortTurn: (operation: string) => Effect.Effect<boolean>
	readonly closeUnsubmittedTurn: (operation: string) => Effect.Effect<boolean>
	readonly pauseUsage: (operation: string, pause: string) => Effect.Effect<ModelUsage>
	readonly answerCall: (
		toolUseId: string,
		answer: typeof PiActionAnswer.Type,
	) => Effect.Effect<"delivered" | "gone">
	readonly alarm: (info?: Cloudflare.AlarmInvocationInfo) => Effect.Effect<void>
}

export class DurableHarnessSession extends Cloudflare.DurableObject<
	DurableHarnessSession,
	DurableHarnessSessionShape
>()("DurableHarnessSession") {}

export const DurableHarnessSessionLive = DurableHarnessSession.make(
	Effect.gen(function* () {
		const { raw } = yield* Cloudflare.DurableObjectState
		const workspace = yield* Cloudflare.Workers.bindWorker(Cloudflare.Worker.ref(PiHarnessWorker))
		const api = yield* bindApiAs("harness", Cloudflare.Worker.ref(ApiWorker))
		const anthropic = yield* Effect.orDie(optionalSecret("ANTHROPIC_API_KEY"))
		const baseUrl = yield* localDevBaseUrl("CHECKFU_ANTHROPIC_BASE_URL")
		const deepSeekKey = yield* Effect.orDie(optionalSecret("DEEPSEEK_API_KEY"))
		const deepSeekBaseUrl = yield* localDevBaseUrl("CHECKFU_DEEPSEEK_BASE_URL")
		return yield* Effect.succeed(
			Effect.gen(function* () {
				const session = raw.id.name
				if (session === undefined) {
					return yield* Effect.die(new Error("A session id is required."))
				}
				const custom = yield* customHarnessRegistration
				const run = Effect.runPromiseWith(yield* Effect.context<never>())
				const storage = raw.storage
				const sql = {
					exec: (query: string, ...args: ReadonlyArray<unknown>) =>
						storage.sql.exec(query, ...args),
				}
				const fence = new SqliteTurnFence(sql)
				const actions = makeHarnessToolActions(
					storage,
					(id) => fence.isCancelled(id),
					turnCallLog(sql),
				)
				const executeWorkspace: HarnessToolHost["call"] = async (request, call, signal) => {
					signal.throwIfAborted()
					const slot = storage.transactionSync(() => actions.reserve(request, call.id))
					if (slot === undefined || !slot.fresh) {
						return {
							kind: "result",
							managed: false,
							result: toolError(
								"This call was already attempted or the turn cannot accept more calls.",
							),
						}
					}
					const { taskId } = slot
					const token = { turn: request.turn }
					const result = await run(
						workspace
							.runHarnessWorkspaceTool(session, call, token, taskId)
							.pipe(
								Effect.onInterrupt(() =>
									Effect.ignore(workspace.stopHarnessWorkspaceTask(session, token, taskId)),
								),
							),
						{ signal },
					)
					return { kind: "result", managed: false, taskId, result }
				}
				const alternate = makeAlternateTurns(
					storage,
					fence,
					(turn) => run(workspace.enterHarnessWorkspace(session, { turn })),
					async (first) => {
						const workspaceTools = await workspaceToolDeclarations()
						const { makeSessionMcp, vaultsOver } = await import("../Pi/PiMcpSession.ts")
						const tools = makeManagedToolHost({
							workspace: workspaceTools,
							executeWorkspace,
							actions,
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
						const host = { ctx: raw, first, tools }
						switch (first.harness) {
							case "deepseek": {
								const { openDeepSeek } = await import("./DeepSeek/DeepSeek.ts")
								return openDeepSeek({
									...host,
									apiKey: deepSeekKey === null ? null : Redacted.value(deepSeekKey),
									baseUrl: deepSeekBaseUrl,
								})
							}
							case "opencode": {
								const { openOpenCode } = await import("./OpenCode.ts")
								return openOpenCode({
									...host,
									apiKey: anthropic === null ? null : Redacted.value(anthropic),
									baseUrl,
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
								return openCustomHarness({
									...host,
									endpoint: custom.endpoint,
									token: Redacted.value(custom.token),
									history: (request) => alternate.history(request),
								})
							}
						}
					},
					actions,
					{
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
				)
				return {
					runTurn: (request: PiTurnRequest) => Effect.promise(() => alternate.run(request)),
					recoverTurn: (operation: string) => Effect.promise(() => alternate.recover(operation)),
					abortTurn: (operation: string) => Effect.promise(() => alternate.abort(operation)),
					pauseUsage: (operation: string, pause: string) =>
						Effect.sync(() => alternate.pauseUsage(operation, pause)),
					answerCall: (toolUseId: string, answer: typeof PiActionAnswer.Type) =>
						Effect.sync(() => alternate.answerCall(toolUseId, answer)),
					closeUnsubmittedTurn: (operation: string) =>
						Effect.sync(() => alternate.closeUnsubmitted(operation)),
					alarm: () => Effect.promise(alternate.alarm),
				}
			}),
		)
	}),
)
