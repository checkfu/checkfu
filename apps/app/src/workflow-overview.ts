import {
	AutomationRunStep,
	DEFAULT_AUTOMATION_GRAPH,
	defaultAutomationReplayNode,
} from "@checkfu/sdk/AutomationRuns"
import { canonicalJson } from "@checkfu/sdk/CanonicalJson"
import type { AutomationGraph, AutomationNode } from "@checkfu/sdk/Schemas"
import { Schema } from "effect"

type Graph = typeof AutomationGraph.Encoded
type Node = typeof AutomationNode.Encoded

const targets = (node: Node): ReadonlyArray<string | null> => {
	if (node.type === "end") {
		return []
	}
	return node.type === "if"
		? [...node.cases.map((item) => item.then), node.else]
		: Object.values(node.then ?? {})
}

export const successor = (node: Node): string | undefined =>
	targets(node).find((target) => target !== null) ?? undefined

export const mapTargets = (node: Node) => {
	if ((node.type !== "if" && node.type !== "decide") || node.repeat === undefined) {
		return { targets: [...new Set(targets(node).filter((target) => target !== null))] }
	}
	const branches =
		node.type === "if"
			? [
					...node.cases.map(({ then }, index) => [`case_${index + 1}`, then] as const),
					["else", node.else] as const,
				]
			: Object.entries(node.then)
	const repeat = branches.find(([name]) => name === node.repeat?.exit)?.[1]
	const forward = [
		...branches.filter(([name]) => name !== node.repeat?.exit).map(([, target]) => target),
		node.repeat.exhausted,
	]
	return {
		targets: [...new Set(forward.filter((target) => target !== null))],
		...(repeat === undefined || repeat === null ? {} : { repeat }),
	}
}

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
		const forward: ReadonlyArray<string> = targets(node).filter((target) => target !== null)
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
	targets: Schema.Array(Schema.String),
	repeat: Schema.optionalKey(Schema.String),
	question: Schema.optionalKey(Schema.String),
})
const WorkflowDefinition = Schema.Struct({
	start: Schema.String,
	nodes: Schema.Record(Schema.String, Schema.JsonObject),
})
export const WorkflowOverview = Schema.Struct({
	start: Schema.String,
	definition: WorkflowDefinition,
	agentOnly: Schema.Boolean,
	replayAgent: Schema.optionalKey(Schema.String),
	order: Schema.NullOr(Schema.Array(Schema.String)),
	nodes: Schema.Array(OverviewNode),
})
const decodeDefinition = Schema.decodeUnknownSync(WorkflowDefinition)

export const describeWorkflow = (graph: Graph): typeof WorkflowOverview.Type => {
	const replayAgent = defaultAutomationReplayNode(graph.nodes)
	return {
		start: graph.start,
		definition: decodeDefinition(graph),
		agentOnly: canonicalJson(graph) === canonicalJson(DEFAULT_AUTOMATION_GRAPH),
		...(replayAgent === undefined ? {} : { replayAgent }),
		order: simpleChain(graph),
		nodes: Object.entries(graph.nodes).map(([id, node]) => ({
			id,
			type: node.type,
			...mapTargets(node),
			...(node.type === "decide" ? { question: node.question.ask } : {}),
		})),
	}
}
