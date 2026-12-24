import {
	GenerationTask,
	ToolTask,
	defineExtension,
	defineTask,
	hook,
	hookTask,
} from "@earendil-works/pi-durable"

const SPEND_STOPPED = "A spend limit stopped this turn, so this call did not run."

/** The newest top-level call of a turn and how many times in a row it came back the same. */
interface Streak {
	readonly operationId: string
	readonly signature: string
	readonly count: number
}

const EndRunTask = defineTask({
	name: "checkfu.end-run",
	version: 1,
	initial: (_input: null) => ({ phase: "end" as const }),
	phases: {
		end: (_task, runtime, context) =>
			runtime.commit(
				() => ({
					status: "terminal",
					outcome: { status: "completed", result: { terminate: true as const } },
				}),
				context,
			),
	},
	abort: (_task, runtime, context) =>
		runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
})

/** Ends the run after a round of tools, with no further model request, once the turn has `reached` a limit of ours. */
export const endAtLimitExtension = (reached: () => boolean) =>
	defineExtension({
		name: "checkfu.end-at-limit",
		tasks: [EndRunTask],
		hooks: [
			hook(GenerationTask, {
				afterTools: () => (reached() ? { tasks: [hookTask(EndRunTask, null)] } : undefined),
			}),
		],
	})

/** Runs no more tool calls once spend stopped the turn, the ones in the reply that crossed the limit included. */
export const spendStopExtension = (stopped: () => boolean) =>
	defineExtension({
		name: "checkfu.spend-stop",
		hooks: [
			hook(ToolTask, {
				beforeTool: () => (stopped() ? { block: SPEND_STOPPED } : undefined),
			}),
		],
	})

/**
 * Calls `reached` once the model has made the same top-level tool call with the same arguments and the same result
 * `limit()` times in a row in one turn.
 */
export const repeatedCallsExtension = (options: {
	readonly limit: () => number | undefined
	readonly operationId: () => string | null
	readonly reached: (operationId: string) => void
}) => {
	let streak: Streak | undefined
	return defineExtension({
		name: "checkfu.repeated-calls",
		hooks: [
			hook(ToolTask, {
				afterTool: (call, result) => {
					const limit = options.limit()
					const operationId = options.operationId()
					if (limit === undefined || operationId === null || call.parent !== undefined) {
						return undefined
					}
					const signature = JSON.stringify([
						call.name,
						call.arguments,
						result.output ?? null,
						result.structuredOutput ?? null,
						result.isError === true,
					])
					streak =
						streak?.operationId === operationId && streak.signature === signature
							? { ...streak, count: streak.count + 1 }
							: { operationId, signature, count: 1 }
					if (streak.count >= limit) {
						options.reached(operationId)
					}
					return undefined
				},
			}),
		],
	})
}
