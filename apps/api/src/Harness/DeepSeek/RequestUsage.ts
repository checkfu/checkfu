import { SessionId } from "@checkfu/domain/Session/Session.id"
import { emptyTokenCounts } from "@checkfu/domain/Usage/UsageTypes"
import { MAX_QUERY_INTEGER } from "@checkfu/sdk/Limits"
import type { ModelPricingSnapshot } from "@checkfu/sdk/ModelUsageLedger"
import type { StreamChunk } from "@deepseek-ai/dsh-llm"
import { AsyncLocalStorage } from "node:async_hooks"
import type { ModelUsageRecorder } from "../../Pi/ModelUsageCalls.ts"

type Usage = Extract<StreamChunk, { type: "usage" }>["usage"]
type Dispatch = (send: () => Promise<Response>, signal?: AbortSignal | null) => Promise<Response>

export const modelDispatch = new AsyncLocalStorage<Dispatch>()

interface Attempt {
	readonly id: string
	readonly admission: Promise<void>
	dispatched: boolean
	settlement?: Promise<void>
}

const knownUsage = (usage: Usage | undefined) => {
	if (usage === undefined) {
		return undefined
	}
	const counts = [
		usage.inputTokens,
		usage.outputTokens,
		usage.cacheReadTokens ?? 0,
		usage.cacheWriteTokens ?? 0,
	]
	return counts.every(
		(count) => Number.isSafeInteger(count) && count >= 0 && count <= MAX_QUERY_INTEGER,
	) && counts.some((count) => count > 0)
		? usage
		: undefined
}

const pricing_json = JSON.stringify({
	type: "unknown",
	reason: "price_unavailable",
} satisfies ModelPricingSnapshot)

export const recordRequestsForTurn = (options: {
	readonly session: string
	readonly turn: number
	readonly provider: string
	readonly model: string
	readonly active: () => boolean
	readonly record: ModelUsageRecorder
}) => {
	const { session, turn, provider, model, active, record } = options
	const session_id = SessionId.make(session)
	let accountingFailed = false
	const failed = (error: unknown) => {
		accountingFailed = true
		throw error
	}

	return async function* (source: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
		let open = true
		let attempt: Attempt | undefined
		const settle = async (reported?: Usage) => {
			const current = attempt
			if (current === undefined) {
				return
			}
			current.settlement ??= current.admission
				.then(() => {
					const usage = knownUsage(reported)
					const cacheWrite = usage?.cacheWriteTokens ?? 0
					return record.settle({
						session_id,
						request_id: current.id,
						usage_known: !current.dispatched || usage !== undefined,
						...emptyTokenCounts,
						input_tokens: usage?.inputTokens ?? 0,
						output_tokens: usage?.outputTokens ?? 0,
						cache_read_input_tokens: usage?.cacheReadTokens ?? 0,
						cache_creation_input_tokens: cacheWrite,
						cache_creation_5m_input_tokens: cacheWrite,
						cost: current.dispatched
							? { type: "unknown", micro_usd: null }
							: { type: "cancelled_before_dispatch", micro_usd: 0 },
					})
				})
				.catch(failed)
			await current.settlement
		}
		const check = (signal?: AbortSignal | null) => {
			signal?.throwIfAborted()
			if (!open || !active() || accountingFailed) {
				throw new Error("The provider request could not be admitted for this turn.")
			}
		}
		const dispatch: Dispatch = async (send, signal) => {
			check(signal)
			// An adapter retry is a distinct HTTP attempt. Close the earlier receipt first.
			await settle()
			check(signal)
			const request_id = crypto.randomUUID()
			const request = {
				id: request_id,
				admission: record
					.begin({ session_id, request_id, turn, provider, model, pricing_json })
					.catch(failed),
				dispatched: false,
			}
			attempt = request
			await request.admission
			check(signal)
			request.dispatched = true
			return send()
		}
		const iterator = source[Symbol.asyncIterator]()
		try {
			for (;;) {
				const next = await modelDispatch.run(dispatch, () => iterator.next())
				if (next.done === true) {
					return
				}
				if (next.value.type === "usage") {
					await settle(next.value.usage)
				}
				yield next.value
			}
		} finally {
			open = false
			try {
				await settle()
			} finally {
				await iterator.return?.()
			}
		}
	}
}
