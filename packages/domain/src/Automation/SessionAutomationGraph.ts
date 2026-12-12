import type { AutomationGraph } from "@checkfu/sdk/Schemas"
import * as Option from "effect/Option"
import { decodeGraph, graphProblems } from "./Graph.ts"

export const sessionAutomationGraphProblems = (
	graph: AutomationGraph,
	ownerSessionId: string,
): ReadonlyArray<string> => {
	const problems: Array<string> = []
	let messages = 0
	for (const [id, node] of Object.entries(graph.nodes)) {
		switch (node.type) {
			case "code":
				if (node.guard !== undefined) {
					problems.push(`${id}: Session-created scripts cannot use model guards.`)
				}
				break
			case "if":
			case "end":
				break
			case "message":
				messages++
				if (node.session_id !== ownerSessionId) {
					problems.push(`${id}: a follow-up must name the creating Session.`)
				}
				if (
					Object.values(node.then).some(
						(target) => target !== null && graph.nodes[target]?.type !== "end",
					)
				) {
					problems.push(`${id}: a follow-up message can lead only to an end node.`)
				}
				break
			default:
				problems.push(`${id}: ${node.type} is unavailable in a Session-created workflow.`)
		}
	}
	if (messages !== 1) {
		problems.push("A Session-created workflow needs exactly one message node.")
	}
	return problems
}

export const isSessionAutomationGraphText = (graph: string, ownerSessionId: string): boolean =>
	Option.exists(
		decodeGraph(graph),
		(decoded) =>
			graphProblems(decoded).length === 0 &&
			sessionAutomationGraphProblems(decoded, ownerSessionId).length === 0,
	)
