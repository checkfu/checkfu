import { truncateText } from "@checkfu/domain/Session/TextBounds"
import { MAX_MESSAGE_TEXT_LENGTH, MAX_TOOL_CALLS_PER_TURN } from "@checkfu/sdk/Limits"
import type { DurableObjectState } from "@alchemy.run/cloudflare"
import type { NativeStepRequest, NativeStepResult } from "@checkfu/native-harness/protocol"
import { addModelUsage } from "@checkfu/sdk/Schemas"
import type { ModelUsage } from "@checkfu/sdk/Schemas"
import type { HarnessTurnRequest } from "../TurnContract.ts"
import type { StartRuntimePreview } from "../TurnPreviews.ts"
import { openSteppedHarness } from "../SteppedHarness.ts"
import type { SteppedHarnessContext } from "../SteppedHarness.ts"
import { boundedToolImages, MAX_HARNESS_TOOL_IMAGE_CHARS, modelToolText } from "../HarnessTools.ts"
import type { HarnessToolHost, HarnessToolImage } from "../HarnessTools.ts"
import { failedHarnessTurn, interruptedTurn } from "../HarnessTurn.ts"
import type { HarnessTurnDriver } from "../HarnessTurn.ts"
import type { makeHarnessToolActions } from "../ToolActions.ts"
import type { ModelPricingSnapshot } from "@checkfu/sdk/ModelUsageLedger"
import type { NativeModelBinding } from "./NativeModel.ts"
import type { NativeChatBinding } from "./NativeChat.ts"
import type { makeNativeRelay } from "./NativeRelay.ts"

type RawObject = DurableObjectState["Service"]["raw"]
const sessionKey = (operation: string) => `native-session:${operation}`
const usageKey = (operation: string, segment: number) => `native-usage:${operation}:${segment}`
const zeroUsage = { input_tokens: 0, output_tokens: 0 }

export const openNativeHarness = (options: {
	readonly harness: NativeStepRequest["harness"]
	readonly binding: NativeModelBinding | NativeChatBinding
	readonly pricing: ModelPricingSnapshot
	readonly send: (step: NativeStepRequest, signal: AbortSignal) => Promise<NativeStepResult>
	readonly ctx: RawObject
	readonly first: HarnessTurnRequest
	readonly tools: HarnessToolHost
	readonly startPreview?: StartRuntimePreview
	readonly relay: ReturnType<typeof makeNativeRelay>
	readonly history: SteppedHarnessContext["history"]
	readonly restoreWorkspace: ReturnType<typeof makeHarnessToolActions>["restoreWorkspace"]
	readonly toolImageContent?: ReturnType<typeof makeHarnessToolActions>["resultContent"]
}): HarnessTurnDriver => {
	const { storage } = options.ctx
	const retainedSession = (operation: string) => storage.kv.get<string>(sessionKey(operation))
	const usage = (operation: string, segment: number): ModelUsage =>
		storage.kv.get<ModelUsage>(usageKey(operation, segment)) ?? zeroUsage
	const { pricing } = options
	const toolImages = (turn: HarnessTurnRequest, callIds: ReadonlyArray<string>) => {
		const read = options.toolImageContent
		const images = new Map<string, ReadonlyArray<HarnessToolImage>>()
		if (read === undefined) {
			return images
		}
		let room = MAX_HARNESS_TOOL_IMAGE_CHARS
		for (const id of callIds.toReversed()) {
			const next = boundedToolImages(read(turn, id), room)
			if (next.retained.length > 0) {
				images.set(id, next.retained)
				room = next.room
			}
		}
		return images
	}
	const closeTranscript = (operation: string) => {
		const session = retainedSession(operation)
		if (session !== undefined) {
			options.relay.clear(session)
			storage.kv.delete(sessionKey(operation))
		}
	}
	const driver = openSteppedHarness(
		{
			ctx: options.ctx,
			first: options.first,
			tools: options.tools,
			history: options.history,
			restoreWorkspace: options.restoreWorkspace,
		},
		{
			kind: "native",
			maximumCalls: MAX_TOOL_CALLS_PER_TURN,
			fits: () => true,
			toolResult: (call, result, truncated) => ({
				id: call.id,
				name: call.name,
				arguments: call.arguments,
				text: modelToolText(result, truncated),
				is_error: result.isError,
				...(truncated === undefined ? {} : { truncated }),
			}),
			exchange: async (prompt, turn, signal, segment) => {
				await options.relay.recoverUsage()
				signal.throwIfAborted()
				const common = {
					turn: turn.turn,
					model:
						options.binding.format === "chat-completions" ? options.binding.model : prompt.model,
					instructions: [prompt.system, prompt.system_context].filter(Boolean).join("\n\n"),
					input: prompt.input,
					history: prompt.history.flatMap(({ user, assistant }) => [
						{ role: "user" as const, text: user },
						{ role: "assistant" as const, text: assistant },
					]),
					tools: prompt.tools,
					results: prompt.tool_results.map(({ id, name, arguments: args, text, is_error }) => ({
						id,
						name,
						arguments: args,
						text,
						isError: is_error,
					})),
				}
				const engine =
					options.harness === "claude-code"
						? {
								harness: options.harness,
								nativeSession: retainedSession(turn.operationId) ?? crypto.randomUUID(),
							}
						: { harness: options.harness }
				if (engine.nativeSession !== undefined) {
					storage.kv.put(sessionKey(turn.operationId), engine.nativeSession)
					await storage.sync()
				}
				signal.throwIfAborted()
				const lease = options.relay.open({
					step: { ...common, ...engine },
					storedSession: engine.nativeSession,
					binding: options.binding,
					pricing,
					toolImages: toolImages(
						turn,
						common.results.map(({ id }) => id),
					),
					signal,
					startPreview: () => options.startPreview?.(turn.operationId),
					observed: (count) =>
						storage.kv.put(
							usageKey(turn.operationId, segment),
							addModelUsage(usage(turn.operationId, segment), count),
						),
				})
				try {
					const step: NativeStepRequest = { ...common, ...engine, relayToken: lease.token }
					const response = await options.send(step, signal).catch(() => undefined)
					signal.throwIfAborted()
					const ending = lease.ending()
					if (ending?.type === "refusal") {
						return {
							ok: true,
							reply: {
								thinking: null,
								text: ending.text,
								...(ending.truncated === undefined ? {} : { truncated: ending.truncated }),
								...zeroUsage,
								stop_reason: { type: "refusal" },
							},
						}
					}
					if (response === undefined) {
						throw new Error("The native step did not return a result.")
					}
					if (response.type === "reply") {
						const text = truncateText(response.text, MAX_MESSAGE_TEXT_LENGTH)
						const startedAt = lease.previewOrigin(response.text)
						return {
							ok: true,
							reply: {
								...(startedAt === undefined ? {} : { response_started_at: startedAt }),
								thinking: null,
								text,
								...(ending?.type === "output_limit" || text !== response.text
									? { truncated: true as const }
									: {}),
								...zeroUsage,
								stop_reason: { type: "end_turn" },
							},
						}
					}
					return response
				} catch {
					return signal.aborted
						? interruptedTurn
						: failedHarnessTurn(
								"native_harness_unavailable",
								"The native harness could not complete the step.",
							)
				} finally {
					lease.close()
				}
			},
		},
	)
	return {
		...driver,
		usageIsSegmentTotal: true,
		settle: async (turn, signal, segment = 1) => {
			const result = await driver.settle(turn, signal, segment)
			if (result === null) {
				return null
			}
			const model_usage = usage(turn.operationId, segment)
			if (result.ok === "paused") {
				return { ...result, model_usage }
			}
			closeTranscript(turn.operationId)
			return result.ok
				? { ...result, reply: { ...result.reply, ...model_usage } }
				: { ...result, error: { ...result.error, model_usage } }
		},
		abort: async (operation) => {
			const closed = await driver.abort(operation)
			closeTranscript(operation)
			return closed
		},
	}
}
