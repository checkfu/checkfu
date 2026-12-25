import { MAX_AUTOMATION_NODES, MAX_AUTOMATION_PARALLEL_BRANCHES } from "@checkfu/sdk/Schemas"
import type { AutomationGraph, AutomationNode, AutomationTarget } from "@checkfu/sdk/Schemas"
import { Schema } from "effect"
import { simpleChain } from "../workflow-overview.ts"
import { decisionExitLabel } from "./AutomationDecisionFields.ts"
import type { DecisionNode } from "./AutomationDecisionFields.ts"
import {
	approvalPaths,
	childPaths,
	eachPaths,
	httpPaths,
	toolPaths,
	modelPaths,
	parallelPaths,
	transformPaths,
	scriptPaths,
	waitExitLabel,
	workflowNamedExits,
} from "./AutomationWorkflowMap.ts"
import {
	isResourceNode,
	isResourceStepKind,
	ResourceStepKind,
	resourceExitLabel,
	resourceStepLabels,
} from "./WorkflowResourceEditor.ts"
import { agentPaths, endAgentPaths } from "./WorkflowAgentStep.ts"

type Graph = typeof AutomationGraph.Encoded
type Node = typeof AutomationNode.Encoded

export const WorkflowStepKind = Schema.Literals([
	"if",
	"yes_no",
	"choose",
	"score",
	"approve",
	"wait",
	"code",
	"model",
	"http",
	"mcp",
	"openapi",
	"each",
	"transform",
	"run",
	"parallel",
	"parallel-paths",
	...ResourceStepKind.literals,
	"agent",
	"end",
])
type WorkflowStepKind = typeof WorkflowStepKind.Type
type ConfiguredNode = Extract<
	Node,
	{
		type:
			| "tool"
			| "run"
			| "parallel"
			| "each"
			| "transform"
			| "model"
			| "memory"
			| "file"
			| "artifact"
			| "sessions"
			| "message"
	}
>
type DecisionKind = Extract<WorkflowStepKind, "yes_no" | "choose" | "score">

export const workflowStepLabels: Record<WorkflowStepKind, string> = {
	if: "Condition",
	yes_no: "Decision · Yes or no",
	choose: "Decision · Choose an outcome",
	score: "Decision · Score against criteria",
	approve: "Approval",
	wait: "Wait",
	code: "Script",
	model: "Model",
	http: "HTTP request",
	mcp: "MCP tool",
	openapi: "OpenAPI operation",
	each: "For each",
	transform: "Transform items",
	run: "Run automation",
	parallel: "Run child workflows in parallel",
	"parallel-paths": "Run paths in parallel",
	...resourceStepLabels,
	agent: "Agent",
	end: "End with a result",
}

const nextWorkflowStepId = (graph: Graph, kind: Node["type"]) => {
	if (Object.keys(graph.nodes).length >= MAX_AUTOMATION_NODES) {
		return undefined
	}
	let number = 1
	while (Object.hasOwn(graph.nodes, `${kind}_${number}`)) {
		number += 1
	}
	return `${kind}_${number}`
}

const repointSimpleStep = (node: Node, previous: string, next: string): Node => {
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

const insertBeforeAgent = (graph: Graph, agent: string, id: string, node: Node) => ({
	selected: id,
	graph: {
		...graph,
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
			readonly kind: "branch"
			readonly node: Extract<Node, { type: "parallel" }>
			readonly branch: string
	  })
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
	if (node.type === "agent") {
		return agentPaths.find(([key]) => key === exit)?.[1] ?? exit
	}
	if (node.type === "code") {
		return scriptPaths.find(([key]) => key === exit)?.[1] ?? exit
	}
	if (node.type === "http") {
		return httpPaths.find(([key]) => key === exit)?.[1] ?? exit
	}
	if (node.type === "model") {
		return modelPaths.find(([key]) => key === exit)?.[1] ?? exit
	}
	if (node.type === "tool") {
		return toolPaths.find(([key]) => key === exit)?.[1] ?? exit
	}
	if (node.type === "parallel") {
		return parallelPaths.find(([key]) => key === exit)?.[1] ?? exit
	}
	if (node.type === "run") {
		return childPaths.find(([key]) => key === exit)?.[1] ?? exit
	}
	if (node.type === "each") {
		return eachPaths.find(([key]) => key === exit)?.[1] ?? exit
	}
	if (node.type === "transform") {
		return transformPaths.find(([key]) => key === exit)?.[1] ?? exit
	}
	if (node.type === "wait" && (exit === "out" || exit === "timed_out")) {
		return waitExitLabel(node, exit)
	}
	if (isResourceNode(node)) {
		return resourceExitLabel(exit)
	}
	const labels = {
		out: "On completion",
		error: "On error",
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
	if (node.type === "agent" && node.then === undefined) {
		return [
			{
				kind: "exit",
				value: `route:${source}:done`,
				label: `${source} · After the turn completes`,
				target: null,
				node,
				exit: "done",
			},
		]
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
						label:
							(node.type === "agent" ||
								node.type === "code" ||
								node.type === "http" ||
								node.type === "each" ||
								node.type === "run" ||
								node.type === "tool" ||
								node.type === "model") &&
							name === "error" &&
							target === null
								? `${source} · ${exitLabel(node, name)} → Fail run`
								: routeLabel(source, exitLabel(node, name), target),
						target,
						node,
						exit: name,
					},
				],
	)
	if (node.type === "parallel") {
		const branches: Array<Placement> = []
		for (const [branch, entry] of Object.entries(node.branches)) {
			if ("start" in entry) {
				branches.push({
					kind: "branch",
					value: `branch:${source}:${branch}`,
					label: routeLabel(source, `Start of ${branch}`, entry.start),
					target: entry.start,
					branch,
					node,
				})
			}
		}
		choices.unshift(...branches)
	}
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

export function stepPlacements(
	graph: Graph,
	selected: string,
	showMap: boolean,
	kind: WorkflowStepKind,
) {
	const agent = simpleChain(graph)?.at(-1)
	const node = graph.nodes[selected]
	const options: ReadonlyArray<Placement> = [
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
		...(node !== undefined && (showMap || node.type === "agent") ? mapRoutes(selected, node) : []),
	]
	return kind === "end" ? options.filter(({ target }) => target === null) : options
}

/** The placement in use: the chosen one, or before choosing, the agent's or the only one. */
export const stepPosition = (options: ReturnType<typeof stepPlacements>, chosen: string | null) =>
	chosen === null
		? options.length === 1 || options[0]?.kind === "agent"
			? options[0]
			: undefined
		: options.find(({ value }) => value === chosen)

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
	target: AutomationTarget,
): T => (node.then === undefined ? node : { ...node, then: { ...node.then, [exit]: target } })

export function replaceWorkflowExit(node: Node, exit: string, target: AutomationTarget): Node {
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
	if (node.type === "agent" && node.then === undefined) {
		return { ...node, then: { ...endAgentPaths, done: target } }
	}
	return node.type === "end" ? node : replaceNamedExit(node, exit, target)
}

function stepForRoute(
	kind: WorkflowStepKind,
	placement: Placement,
	configured?: ConfiguredNode,
): Node | undefined {
	const { target } = placement
	if (isResourceStepKind(kind)) {
		return configured === undefined || !isResourceNode(configured)
			? undefined
			: replaceNamedExit(configured, "out", target)
	}
	switch (kind) {
		case "if":
			return {
				type: kind,
				cases: [
					{
						when: { all: [{ value: "{{trigger.body.action}}", op: "equals", to: "opened" }] },
						then: target,
					},
				],
				else: placement.kind === "agent" ? null : target,
			}
		case "approve":
			return {
				type: kind,
				message: "Review this run before continuing.",
				then: { approved: target, declined: null, timed_out: null },
			}
		case "wait":
			return { type: kind, for: 60, then: { out: target } }
		case "code":
			return {
				type: kind,
				script: "return { ok: true };",
				then: { out: target, error: null },
			}
		case "http":
			return { type: kind, method: "GET", url: "", then: { out: target, error: null } }
		case "mcp":
		case "openapi":
			return configured?.type !== "tool" || configured.target.type !== kind
				? undefined
				: { ...configured, then: { out: target, error: null } }
		case "model":
		case "parallel":
		case "run":
		case "each":
		case "transform":
			return configured?.type !== kind
				? undefined
				: { ...configured, then: { out: target, error: null } }
		case "agent":
			return { type: kind, then: { ...endAgentPaths, done: target } }
		case "end":
			return { type: kind }
		case "parallel-paths":
			return undefined
		default:
			return newDecision(kind, target, placement.kind === "agent")
	}
}

const inlineFork = (graph: Graph, target: AutomationTarget) => {
	const first = nextWorkflowStepId(graph, "end")
	if (first === undefined) {
		return undefined
	}
	const firstNode = { ...graph.nodes, [first]: { type: "end" as const } }
	const second = nextWorkflowStepId({ ...graph, nodes: firstNode }, "end")
	if (second === undefined) {
		return undefined
	}
	return {
		nodes: { ...firstNode, [second]: { type: "end" as const } },
		node: {
			type: "parallel",
			branches: {
				first: { type: "inline", start: first },
				second: { type: "inline", start: second },
			},
			then: { out: target, error: null },
		} satisfies Node,
	}
}

export function addParallelPath(graph: Graph, fork: string): Graph | undefined {
	const node = graph.nodes[fork]
	const start = nextWorkflowStepId(graph, "end")
	if (
		node?.type !== "parallel" ||
		start === undefined ||
		Object.keys(node.branches).length >= MAX_AUTOMATION_PARALLEL_BRANCHES
	) {
		return undefined
	}
	let number = 1
	while (Object.hasOwn(node.branches, `branch_${number}`)) {
		number += 1
	}
	return {
		...graph,
		nodes: {
			...graph.nodes,
			[fork]: {
				...node,
				branches: { ...node.branches, [`branch_${number}`]: { type: "inline", start } },
			},
			[start]: { type: "end" },
		},
	}
}

export function removeEmptyParallelPath(
	graph: Graph,
	fork: string,
	name: string,
): Graph | undefined {
	const node = graph.nodes[fork]
	if (node?.type !== "parallel" || Object.keys(node.branches).length <= 2) {
		return undefined
	}
	const { [name]: branch, ...branches } = node.branches
	if (branch === undefined || !("start" in branch)) {
		return undefined
	}
	const { [branch.start]: end, ...nodes } = graph.nodes
	return end?.type === "end" && end.result === undefined
		? { ...graph, nodes: { ...nodes, [fork]: { ...node, branches } } }
		: undefined
}

export function insertStep(
	graph: Graph,
	selected: string,
	kind: WorkflowStepKind,
	placement: Placement,
	configured?: ConfiguredNode,
) {
	const fork = kind === "parallel-paths" ? inlineFork(graph, placement.target) : undefined
	const node = fork?.node ?? stepForRoute(kind, placement, configured)
	if (node === undefined) {
		return undefined
	}
	const source = fork === undefined ? graph : { ...graph, nodes: fork.nodes }
	const id = nextWorkflowStepId(source, node.type)
	if (id === undefined) {
		return undefined
	}
	if (placement.kind === "agent") {
		return insertBeforeAgent(source, placement.target, id, node)
	}
	const nodes = { ...source.nodes, [id]: node }
	if (placement.kind === "exit") {
		nodes[selected] = replaceWorkflowExit(placement.node, placement.exit, id)
	} else if (placement.kind === "repeat-limit" && placement.node.repeat !== undefined) {
		nodes[selected] = { ...placement.node, repeat: { ...placement.node.repeat, exhausted: id } }
	} else if (placement.kind === "branch") {
		nodes[selected] = {
			...placement.node,
			branches: {
				...placement.node.branches,
				[placement.branch]: { type: "inline", start: id },
			},
		}
	}
	return {
		selected: id,
		graph: { ...source, start: placement.kind === "entry" ? id : source.start, nodes },
	}
}
