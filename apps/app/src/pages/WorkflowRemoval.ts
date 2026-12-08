import { graphProblems } from "@checkfu/domain/Automation/Graph"
import { AutomationGraph } from "@checkfu/sdk/Schemas"
import type { AutomationTarget } from "@checkfu/sdk/Schemas"
import { Schema } from "effect"
import {
	inlinePathStarts,
	serialWorkflowTargets,
	workflowNamedExits,
	workflowPathMembers,
} from "./AutomationWorkflowMap.ts"
import { replaceWorkflowExit } from "./WorkflowInsertion.ts"

type Graph = typeof AutomationGraph.Encoded
type Node = Graph["nodes"][string]

function reconnect(node: Node, removed: string, target: AutomationTarget) {
	const rewired = workflowNamedExits(node).reduce(
		(current, [exit, destination]) =>
			destination === removed ? replaceWorkflowExit(current, exit, target) : current,
		node,
	)
	if (rewired.type === "parallel" && target !== null) {
		return {
			...rewired,
			branches: Object.fromEntries(
				Object.entries(rewired.branches).map(([name, branch]) => [
					name,
					"start" in branch && branch.start === removed ? { ...branch, start: target } : branch,
				]),
			),
		}
	}
	return (rewired.type === "if" || rewired.type === "decide") &&
		rewired.repeat?.exhausted === removed
		? { ...rewired, repeat: { ...rewired.repeat, exhausted: target } }
		: rewired
}

const decodeGraph = Schema.decodeSync(AutomationGraph)

export function planWorkflowRemoval(graph: Graph, removed: string, prompt: string) {
	const node = graph.nodes[removed]
	if (node === undefined) {
		return { choices: [], problem: "This step is no longer in the workflow." }
	}
	const targets = serialWorkflowTargets(node)
	const removedNodes = workflowPathMembers(graph, inlinePathStarts(node), true)
	removedNodes.add(removed)
	const candidates = targets.length > 0 ? targets : [null]
	const choices: Array<{ readonly target: AutomationTarget; readonly graph: Graph }> = []
	let problem: string | null = null
	for (const target of candidates) {
		const start = graph.start === removed ? target : graph.start
		if (start === null) {
			problem ??= "Connect the first step to a following step before removing it."
			continue
		}
		const result = {
			...graph,
			start,
			nodes: Object.fromEntries(
				Object.entries(graph.nodes)
					.filter(([id]) => !removedNodes.has(id))
					.map(([id, existing]) => [id, reconnect(existing, removed, target)]),
			),
		}
		const issue = graphProblems(decodeGraph(result), prompt)[0]
		if (issue === undefined) {
			choices.push({ target, graph: result })
		} else {
			problem ??= issue
		}
	}
	return { choices, problem }
}
