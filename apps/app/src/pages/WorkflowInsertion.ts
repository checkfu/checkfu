import { MAX_AUTOMATION_NODES } from "@checkfu/sdk/Schemas"
import type { AutomationGraph, AutomationNode, AutomationTarget } from "@checkfu/sdk/Schemas"
import { Schema } from "effect"
import { simpleChain } from "../workflow-overview.ts"
import { decisionExitLabel } from "./AutomationDecisionFields.ts"
import type { DecisionNode } from "./AutomationDecisionFields.ts"
import { approvalPaths, workflowNamedExits } from "./AutomationWorkflowMap.ts"

type Graph = typeof AutomationGraph.Encoded
type Node = typeof AutomationNode.Encoded

export const DecisionKind = Schema.Literals(["yes_no", "choose", "score"])
type DecisionKind = typeof DecisionKind.Type

export const decisionKindLabels: Record<DecisionKind, string> = {
	yes_no: "Yes or no",
	choose: "Choose an outcome",
	score: "Score against criteria",
}

export const nextWorkflowStepId = (graph: Graph, kind: "if" | "decide") => {
	if (Object.keys(graph.nodes).length >= MAX_AUTOMATION_NODES) {
		return undefined
	}
	let number = 1
	while (Object.hasOwn(graph.nodes, `${kind}_${number}`)) {
		number += 1
	}
	return `${kind}_${number}`
}

export const repointSimpleStep = (node: Node, previous: string, next: string): Node => {
	if (node.type === "if") {
		return {
			...node,
			cases: node.cases.map((item) => ({
				...item,
				then: item.then === previous ? next : item.then,
			})),
			else: node.else === previous ? next : node.else,
		}
	}
	if (node.type === "decide") {
		return {
			...node,
			then: Object.fromEntries(
				Object.entries(node.then).map(([exit, target]) => [
					exit,
					target === previous ? next : target,
				]),
			),
		}
	}
	return node
}

export const insertBeforeAgent = (graph: Graph, agent: string, id: string, node: Node) => ({
	selected: id,
	graph: {
		start: graph.start === agent ? id : graph.start,
		nodes: {
			...Object.fromEntries(
				Object.entries(graph.nodes).map(([name, existing]) => [
					name,
					repointSimpleStep(existing, agent, id),
				]),
			),
			[id]: node,
		},
	},
})

type Choice = { readonly value: string; readonly label: string; readonly target: AutomationTarget }
type Placement =
	| (Choice & { readonly kind: "agent"; readonly target: string })
	| (Choice & { readonly kind: "entry" })
	| (Choice & { readonly kind: "exit"; readonly node: Node; readonly exit: string })
	| (Choice & {
			readonly kind: "repeat-limit"
			readonly node: Extract<Node, { type: "if" | "decide" }>
	  })

function exitLabel(node: Node, exit: string) {
	if (node.type === "if") {
		return exit === "else" ? "Otherwise" : `Branch ${exit.slice("case_".length)}`
	}
	if (node.type === "decide") {
		return decisionExitLabel(node.question.type, exit)
	}
	if (node.type === "approve") {
		return approvalPaths.find(([key]) => key === exit)?.[1] ?? exit
	}
	const labels = {
		out: "On completion",
		error: "On error",
		done: "On completion",
		needs_action: "When input is needed",
		not_met: "When criteria are unmet",
		refused: "When refused",
		timed_out: "When time runs out",
	}
	return Object.entries(labels).find(([name]) => name === exit)?.[1] ?? exit
}

const routeLabel = (source: string, outcome: string, target: AutomationTarget) =>
	`${source} · ${outcome} → ${target ?? "End workflow"}`

function mapRoutes(source: string, node: Node): ReadonlyArray<Placement> {
	if (node.type === "end") {
		return []
	}
	const branch = node.type === "if" || node.type === "decide" ? node : undefined
	const repeat = branch?.repeat

	// A repeat must return to an existing predecessor or to this step itself.
	const choices: Array<Placement> = workflowNamedExits(node).flatMap(([name, target]) =>
		name === repeat?.exit || target === undefined
			? []
			: [
					{
						kind: "exit",
						value: `route:${source}:${name}`,
						label: routeLabel(source, exitLabel(node, name), target),
						target,
						node,
						exit: name,
					},
				],
	)
	if (branch !== undefined && repeat !== undefined) {
		choices.push({
			kind: "repeat-limit",
			value: `repeat-limit:${source}`,
			label: routeLabel(source, "At repeat limit", repeat.exhausted),
			target: repeat.exhausted,
			node: branch,
		})
	}
	return choices
}

export function decisionPlacements(graph: Graph, selected: string, showMap: boolean) {
	const agent = simpleChain(graph)?.at(-1)
	const node = graph.nodes[selected]
	return [
		...(agent === undefined
			? []
			: ([
					{
						kind: "agent",
						value: "agent",
						label: "Before the agent",
						target: agent,
					},
				] as const)),
		...(agent === graph.start
			? []
			: ([
					{
						kind: "entry",
						value: "entry",
						label: `Before the first step · ${graph.start}`,
						target: graph.start,
					},
				] as const)),
		...(showMap && node !== undefined ? mapRoutes(selected, node) : []),
	] satisfies ReadonlyArray<Placement>
}

function newDecision(
	kind: DecisionKind,
	target: AutomationTarget,
	beforeAgent: boolean,
): DecisionNode {
	const node = { type: "decide", input: "{{trigger.body}}" } as const
	switch (kind) {
		case "yes_no":
			return {
				...node,
				question: { type: kind, ask: "Does this need a maintainer's attention?" },
				then: { yes: target, no: beforeAgent ? null : target, unsure: target },
			}
		case "choose":
			return {
				...node,
				question: {
					type: kind,
					ask: "Which outcome fits this request?",
					options: { accept: "Ready for the next step", review: "Needs further review" },
				},
				then: { accept: target, review: target, unsure: target },
			}
		case "score":
			return {
				...node,
				question: {
					type: kind,
					ask: "How complete is this request?",
					levels: ["Missing required information", "Has the required information"],
					pass_at: 1,
				},
				then: { pass: target, fail: target, unsure: target },
			}
	}
}

const replaceNamedExit = <
	T extends { readonly then?: Readonly<Record<string, AutomationTarget | undefined>> },
>(
	node: T,
	exit: string,
	target: string,
): T => (node.then === undefined ? node : { ...node, then: { ...node.then, [exit]: target } })

function replaceWorkflowExit(node: Node, exit: string, target: string): Node {
	if (node.type === "if") {
		return exit === "else"
			? { ...node, else: target }
			: {
					...node,
					cases: node.cases.map((entry, index) =>
						exit === `case_${index + 1}` ? { ...entry, then: target } : entry,
					),
				}
	}
	return node.type === "end" ? node : replaceNamedExit(node, exit, target)
}

export function insertDecision(
	graph: Graph,
	selected: string,
	kind: DecisionKind,
	placement: Placement,
) {
	const id = nextWorkflowStepId(graph, "decide")
	if (id === undefined) {
		return undefined
	}
	const node = newDecision(kind, placement.target, placement.kind === "agent")
	if (placement.kind === "agent") {
		return insertBeforeAgent(graph, placement.target, id, node)
	}
	const nodes = { ...graph.nodes, [id]: node }
	if (placement.kind === "exit") {
		nodes[selected] = replaceWorkflowExit(placement.node, placement.exit, id)
	} else if (placement.kind === "repeat-limit" && placement.node.repeat !== undefined) {
		nodes[selected] = { ...placement.node, repeat: { ...placement.node.repeat, exhausted: id } }
	}
	return {
		selected: id,
		graph: { start: placement.kind === "entry" ? id : graph.start, nodes },
	}
}
