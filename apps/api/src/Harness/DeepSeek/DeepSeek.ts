import type { PublishedTurn } from "@checkfu/domain/Session/PublishedTurn"
import { MAX_MESSAGE_TEXT_LENGTH } from "@checkfu/domain/Session/SessionTypes"
import { truncateText } from "@checkfu/domain/Session/TextBounds"
import { openDeepSeekSession } from "@checkfu/deepseek-durable-objects"
import type { DeepSeekStorage } from "@checkfu/deepseek-durable-objects"
import { SESSION_OUTPUTS_PATH } from "../../Workspace/SessionOutputs.ts"
import { modelToolText } from "../HarnessTools.ts"
import type { HarnessToolHost } from "../HarnessTools.ts"
import { failedHarnessTurn, interruptedTurn } from "../HarnessTurn.ts"
import type { HarnessTurnDriver } from "../HarnessTurn.ts"
import type { HarnessTurnRequest } from "../TurnContract.ts"
import type { StartRuntimePreview } from "../TurnPreviews.ts"
import { recordRequestsForTurn } from "./RequestUsage.ts"
import type { makeDeepSeekReceipts } from "./RequestUsage.ts"

export const openDeepSeek = async (options: {
	readonly ctx: { readonly storage: DeepSeekStorage }
	readonly first: HarnessTurnRequest
	readonly publishedSeed?: ReadonlyArray<PublishedTurn>
	readonly tools: HarnessToolHost
	readonly startPreview?: StartRuntimePreview
	readonly apiKey: string | null
	readonly baseUrl: string | null
	readonly modelFetch?: typeof fetch
	readonly usage: {
		readonly session: string
		readonly receipts: ReturnType<typeof makeDeepSeekReceipts>
	}
}): Promise<HarnessTurnDriver> => {
	const { first, tools, usage } = options
	const provider = first.provider
	await usage.receipts.recover()
	const session = await openDeepSeekSession({
		storage: options.ctx.storage,
		sessionId: "checkfu",
		first,
		...(options.publishedSeed === undefined ? {} : { publishedSeed: options.publishedSeed }),
		...(options.startPreview === undefined ? {} : { startPreview: options.startPreview }),
		systemInstructions: `Use Checkfu workspace tools to work with files and commands. Save files to share under ${SESSION_OUTPUTS_PATH}.`,
		waitingForTool: "Waiting for the Checkfu tool result.",
		tools: {
			list: (request, signal) => tools.list(request, signal),
			call: async (request, call, signal) => {
				const outcome = await tools.call(request, call, signal)
				return outcome.kind === "paused"
					? outcome
					: {
							kind: "result",
							text: modelToolText(outcome.result, outcome.truncated),
							isError: outcome.result.isError,
						}
			},
		},
		apiKey: options.apiKey,
		baseUrl: options.baseUrl,
		recordRequests: (request, active) =>
			recordRequestsForTurn({
				...usage,
				turn: request.turn,
				provider,
				model: request.modelId,
				active,
				...(options.modelFetch === undefined ? {} : { modelFetch: options.modelFetch }),
			}),
	})
	return {
		submit: session.submit,
		abort: session.abort,
		alarm: async () => {},
		settle: async (request, signal) => {
			const result = await session.settle(request, signal)
			if (result === null) {
				return null
			}
			switch (result.kind) {
				case "missing-credentials":
					return failedHarnessTurn(
						"missing_credentials",
						`Set ${provider === "openrouter" ? "OPENROUTER_API_KEY" : "DEEPSEEK_API_KEY"} to run this DeepSeek model.`,
						true,
					)
				case "interrupted":
					return interruptedTurn
				case "failed":
					return failedHarnessTurn(
						"deepseek_turn_failed",
						"DeepSeek could not complete the turn.",
						false,
						result.usage,
					)
				case "paused":
					return { ok: "paused", calls: result.calls, model_usage: result.usage }
				case "finished": {
					const { text, startedAt, outputLimited } = result
					const bounded = truncateText(text, MAX_MESSAGE_TEXT_LENGTH)
					return {
						ok: true,
						reply: {
							...(startedAt === undefined ? {} : { response_started_at: startedAt }),
							thinking: null,
							text: bounded,
							...(outputLimited || bounded !== text ? { truncated: true } : {}),
							...result.usage,
							stop_reason: { type: "end_turn" },
						},
					}
				}
			}
		},
	}
}
