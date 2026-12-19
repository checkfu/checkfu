import { ToolTask, defineExtension, hook } from "@earendil-works/pi-durable"

/** The newest top-level call of a turn and how many times in a row it came back the same. */
interface Streak {
	readonly operationId: string
	readonly signature: string
	readonly count: number
}

/**
 * Ends the run, with no further model request, once the model has made the same top-level tool call with the same
 * arguments and the same result `limit()` times in a row in one turn. `reached` records it for the turn.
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
					if (streak.count < limit) {
						return undefined
					}
					options.reached(operationId)
					return { ...result, control: { ...result.control, terminate: true } }
				},
			}),
		],
	})
}
