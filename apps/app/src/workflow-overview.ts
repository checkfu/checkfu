import {
	AutomationRunStep,
	DEFAULT_AUTOMATION_GRAPH,
	defaultAutomationReplayNode,
} from "@checkfu/sdk/AutomationRuns"
import type { AutomationGraph, AutomationNode } from "@checkfu/sdk/Schemas"
import { Schema } from "effect"

type Graph = typeof AutomationGraph.Encoded
type Node = typeof AutomationNode.Encoded

export const WorkflowAgentIdentity = Schema.Struct({ id: Schema.String, version: Schema.Finite })

export const workflowTargets = (node: Node): ReadonlyArray<string | null> => {
	if (node.type === "end") {
		return []
	}
	return node.type === "if"
		? [...node.cases.map((item) => item.then), node.else]
		: Object.values(node.then ?? {})
}

export const successor = (node: Node): string | undefined =>
	workflowTargets(node).find((target) => target !== null) ?? undefined

export const simpleChain = (graph: Graph) => {
	const ids = new Set<string>()
	let id: string | undefined = graph.start
	while (id !== undefined && !ids.has(id)) {
		const node: Node | undefined = graph.nodes[id]
		if (node?.type === "agent") {
			return Object.keys(node).length === 1 && ids.size + 1 === Object.keys(graph.nodes).length
				? [...ids, id]
				: null
		}
		if (node?.type === "if") {
			const when = node.cases[0]?.when
			if (
				node.repeat !== undefined ||
				node.cases.length !== 1 ||
				when === undefined ||
				!("all" in when) ||
				when.all.length !== 1
			) {
				return null
			}
		} else if (
			node?.type !== "decide" ||
			node.repeat !== undefined ||
			node.question.type !== "yes_no"
		) {
			return null
		}
		const forward: ReadonlyArray<string> = workflowTargets(node).filter((target) => target !== null)
		if (new Set(forward).size > 1) {
			return null
		}
		ids.add(id)
		id = forward[0]
	}
	return null
}

const OverviewNode = Schema.Struct({
	id: Schema.String,
	type: AutomationRunStep.fields.type,
	question: Schema.optionalKey(Schema.String),
})
const WorkflowDefinition = Schema.Struct({
	start: Schema.String,
	nodes: Schema.Record(Schema.String, Schema.JsonObject),
	connections: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	run_budget_micro_usd: Schema.optionalKey(Schema.Finite),
})
export const WorkflowOverview = Schema.Struct({
	start: Schema.String,
	definition: WorkflowDefinition,
	agentOnly: Schema.Boolean,
	replayAgent: Schema.optionalKey(Schema.String),
	order: Schema.NullOr(Schema.Array(Schema.String)),
	nodes: Schema.Array(OverviewNode),
})
export const WorkflowRevision = Schema.Struct({
	revision: Schema.Finite,
	prompt: Schema.String,
	agent: Schema.NullOr(WorkflowAgentIdentity),
	workflow: WorkflowOverview,
})
const decodeDefinition = Schema.decodeUnknownSync(WorkflowDefinition)

/** The workflow graph of an automation, one of its versions or a draft. */
export const workflowGraph = ({
	start = DEFAULT_AUTOMATION_GRAPH.start,
	nodes = DEFAULT_AUTOMATION_GRAPH.nodes,
	connections,
	run_budget_micro_usd,
}: { readonly [K in keyof Graph]?: Graph[K] | undefined }): Graph => ({
	start,
	nodes,
	...(connections === undefined ? {} : { connections }),
	...(run_budget_micro_usd === undefined ? {} : { run_budget_micro_usd }),
})

export const describeWorkflow = (graph: Graph): typeof WorkflowOverview.Type => {
	const replayAgent = defaultAutomationReplayNode(graph.nodes)
	const order = simpleChain(graph)
	const startNode = graph.nodes[graph.start]
	return {
		start: graph.start,
		definition: decodeDefinition(graph),
		agentOnly:
			Object.keys(graph.nodes).length === 1 &&
			graph.start === DEFAULT_AUTOMATION_GRAPH.start &&
			startNode?.type === "agent" &&
			Object.keys(startNode).length === 1,
		...(replayAgent === undefined ? {} : { replayAgent }),
		order,
		nodes: Object.entries(graph.nodes).map(([id, node]) => ({
			id,
			type: node.type,
			...(node.type === "decide" ? { question: node.question.ask } : {}),
		})),
	}
}
