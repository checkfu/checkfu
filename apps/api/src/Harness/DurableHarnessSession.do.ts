import type { WorkspaceToolCall } from "../Workspace/WorkspaceTools.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Redacted from "effect/Redacted"
import { PiHarnessWorker } from "../Pi/PiHarness.ts"
import { localDevBaseUrl } from "../Pi/PiModels.ts"
import type { PiTurnOutcome, PiTurnRequest } from "../Pi/PiTurn.ts"
import { optionalSecret } from "../Secrets.ts"
import { turnCallLog } from "../Pi/PiTurnCalls.ts"
import { SqliteTurnFence } from "../Pi/TurnFence.ts"
import { workspaceToolDeclarations } from "../Workspace/WorkspaceTools.ts"
import { makeAlternateTurns } from "./AlternateTurns.ts"
import { customHarnessRegistration } from "./CustomHarnessDeployment.ts"
import { failedHarnessTurn } from "./HarnessTurn.ts"

export interface DurableHarnessSessionShape {
	readonly runTurn: (request: PiTurnRequest) => Effect.Effect<PiTurnOutcome>
	readonly recoverTurn: (operation: string) => Effect.Effect<PiTurnOutcome | null>
	readonly abortTurn: (operation: string) => Effect.Effect<boolean>
	readonly closeUnsubmittedTurn: (operation: string) => Effect.Effect<boolean>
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
				const turnCalls = turnCallLog(sql)
				const alternate = makeAlternateTurns(
					storage,
					fence,
					(turn) => run(workspace.enterHarnessWorkspace(session, { turn })),
					async (first) => {
						const workspaceTools = await workspaceToolDeclarations()
						const host = {
							ctx: raw,
							first,
							workspaceTools,
							execute: async (
								request: PiTurnRequest,
								call: WorkspaceToolCall,
								signal: AbortSignal,
							) => {
								signal.throwIfAborted()
								const token = { turn: request.turn }
								const key = `harness-workspace:${request.operationId}:${call.id}`
								const nextKey = `harness-next-task:${request.operationId}`
								// Never resend a workspace call whose outcome was lost.
								const taskId = storage.transactionSync(() => {
									if (
										fence.isCancelled(request.operationId) ||
										storage.kv.get<number>(key) !== undefined
									) {
										return undefined
									}
									const next = (storage.kv.get<number>(nextKey) ?? 0) + 1
									if (!turnCalls(request.turn).admit(next)) {
										return undefined
									}
									storage.kv.put(nextKey, next)
									storage.kv.put(key, next)
									return next
								})
								if (taskId === undefined) {
									return {
										content: [
											{
												type: "text" as const,
												text: "This call was already attempted or the turn cannot accept more calls.",
											},
										],
										isError: true,
									}
								}
								return run(
									workspace
										.runHarnessWorkspaceTool(session, call, token, taskId)
										.pipe(
											Effect.onInterrupt(() =>
												Effect.ignore(workspace.stopHarnessWorkspaceTask(session, token, taskId)),
											),
										),
									{ signal },
								)
							},
						}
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
				)
				return {
					runTurn: (request: PiTurnRequest) => Effect.promise(() => alternate.run(request)),
					recoverTurn: (operation: string) => Effect.promise(() => alternate.recover(operation)),
					abortTurn: (operation: string) => Effect.promise(() => alternate.abort(operation)),
					closeUnsubmittedTurn: (operation: string) =>
						Effect.sync(() => alternate.closeUnsubmitted(operation)),
					alarm: () => Effect.promise(alternate.alarm),
				}
			}),
		)
	}),
)
