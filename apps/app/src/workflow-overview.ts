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
	if (node.type === "end" || (node.type === "agent" && node.then === undefined)) {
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
		if (node === undefined || new Set(targets(node).filter((target) => target !== null)).size > 1) {
			return null
		}
		if (
			(node.type === "agent" && Object.keys(node).length > 1) ||
			((node.type === "if" || node.type === "decide") && node.repeat !== undefined) ||
			node.type === "wait" ||
			node.type === "end" ||
			node.type === "http" ||
			node.type === "code" ||
			node.type === "tool" ||
			node.type === "each" ||
			node.type === "run" ||
			node.type === "approve"
		) {
			return null
		}
		if (
			node.type === "if" &&
			(node.cases.length !== 1 || !("all" in (node.cases[0]?.when ?? {})))
		) {
			return null
		}
		if (node.type === "if") {
			const when = node.cases[0]?.when
			if (when === undefined || !("all" in when) || when.all.length !== 1) {
				return null
			}
		}
		if (node.type === "decide" && node.question.type !== "yes_no") {
			return null
		}
		ids.add(id)
		id = successor(node)
	}
	const order = [...ids]
	return id === undefined &&
		order.length === Object.keys(graph.nodes).length &&
		graph.nodes[order.at(-1) ?? ""]?.type === "agent"
		? order
		: null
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
