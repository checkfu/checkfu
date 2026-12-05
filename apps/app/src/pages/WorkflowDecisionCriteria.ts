import { MAX_AUTOMATION_NODE_ID_LENGTH } from "@checkfu/sdk/AutomationRuns"
import {
	AutomationNodeId,
	MAX_AUTOMATION_CHOICES,
	MAX_AUTOMATION_CRITERION_LENGTH,
	MAX_AUTOMATION_SCORE_LEVELS,
} from "@checkfu/sdk/Schemas"
import type { AutomationGraph, AutomationNode } from "@checkfu/sdk/Schemas"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { mapTargets } from "./AutomationWorkflowMap.ts"

type Graph = typeof AutomationGraph.Encoded
type Decision = Extract<typeof AutomationNode.Encoded, { type: "decide" }>

export const CriterionDraft = Schema.Struct({ name: Schema.String, criterion: Schema.String })
export type CriterionDraft = typeof CriterionDraft.Type
export const emptyCriterionDraft: CriterionDraft = { name: "", criterion: "" }

export const CriterionEdit = Schema.Union([
	Schema.Struct({ type: Schema.Literal("add") }),
	Schema.Struct({ type: Schema.Literal("removeOutcome"), name: Schema.String }),
	Schema.Struct({ type: Schema.Literal("removeLevel"), level: Schema.Finite }),
])
export type CriterionEdit = typeof CriterionEdit.Type

export const CriterionInput = Html.ref("AutomationWorkflow.criterion", "textarea")
export const OutcomeNameInput = Html.ref("AutomationWorkflow.outcomeName", "input")
export const NewCriterionInput = Html.ref("AutomationWorkflow.newCriterion", "textarea")
export const criterionKey = (node: string, key: string) => `${node}-${key}`

const isNodeId = Schema.is(AutomationNodeId)

export function outcomeNameProblem(node: Decision, raw: string): string | undefined {
	const name = raw.trim()
	if (!isNodeId(name)) {
		return `Start with a lowercase letter and use up to ${MAX_AUTOMATION_NODE_ID_LENGTH} lowercase letters, numbers, or underscores.`
	}
	if (name === "unsure" || name === "error") {
		return `Choose a different name. “${name}” is a built-in outcome.`
	}
	return Object.hasOwn(node.then, name) ? `The outcome “${name}” already exists.` : undefined
}

export const validCriterion = (raw: string) => {
	const length = raw.trim().length
	return length > 0 && length <= MAX_AUTOMATION_CRITERION_LENGTH
}

export const hasCriterionDraft = ({ name, criterion }: CriterionDraft) =>
	name.trim() !== "" || criterion.trim() !== ""

export function outcomeRemovalProblem(
	graph: Graph,
	id: string,
	node: Decision,
	name: string,
): string | undefined {
	if (node.question.type !== "choose" || !Object.hasOwn(node.question.options, name)) {
		return "Choose an outcome to remove."
	}
	if (node.repeat?.exit === name) {
		return "This outcome controls the repeat route."
	}
	if (Object.keys(node.question.options).length <= 2) {
		return "Keep at least two choice outcomes."
	}
	const { [name]: target, ...then } = node.then
	if (
		target !== undefined &&
		target !== null &&
		target !== graph.start &&
		!Object.entries(graph.nodes).some(([key, candidate]) =>
			mapTargets(key === id ? { ...node, then } : candidate).targets.includes(target),
		)
	) {
		return `Connect another route to ${target} before removing this outcome.`
	}
	return undefined
}

type Score = Extract<Decision["question"], { type: "score" }>

export function levelRemovalProblem(question: Score, level: number): string | undefined {
	if (question.levels.length <= 2) {
		return "Keep at least two scoring levels."
	}
	if (level === question.pass_at) {
		return "Choose a different first passing level before removing this one."
	}
	return level === 0 && question.pass_at === 1
		? "Keep at least one level below the passing level."
		: undefined
}

type Change = { readonly node: Decision; readonly focus?: string; readonly added?: true }

export function editDecisionCriteria(
	graph: Graph,
	id: string,
	edit: CriterionEdit,
	draft: CriterionDraft,
): Change | undefined {
	const node = graph.nodes[id]
	if (node?.type !== "decide") {
		return undefined
	}
	const { question } = node
	if (edit.type === "add" && validCriterion(draft.criterion)) {
		const criterion = draft.criterion.trim()
		if (
			question.type === "choose" &&
			Object.keys(question.options).length < MAX_AUTOMATION_CHOICES &&
			outcomeNameProblem(node, draft.name) === undefined
		) {
			const name = draft.name.trim()
			const target = node.repeat?.exit === "unsure" ? node.repeat.exhausted : node.then["unsure"]
			return {
				node: {
					...node,
					question: { ...question, options: { ...question.options, [name]: criterion } },
					then: { ...node.then, [name]: target ?? null },
				},
				focus: `criterion-${name}`,
				added: true,
			}
		}
		if (question.type === "score" && question.levels.length < MAX_AUTOMATION_SCORE_LEVELS) {
			return {
				node: { ...node, question: { ...question, levels: [...question.levels, criterion] } },
				focus: `level-${question.levels.length}`,
				added: true,
			}
		}
	}
	if (
		edit.type === "removeOutcome" &&
		question.type === "choose" &&
		outcomeRemovalProblem(graph, id, node, edit.name) === undefined
	) {
		const { [edit.name]: _criterion, ...options } = question.options
		const { [edit.name]: _target, ...then } = node.then
		return { node: { ...node, question: { ...question, options }, then } }
	}
	if (
		edit.type === "removeLevel" &&
		question.type === "score" &&
		question.levels[edit.level] !== undefined &&
		levelRemovalProblem(question, edit.level) === undefined
	) {
		const levels = question.levels.filter((_, index) => index !== edit.level)
		const pass_at = edit.level < question.pass_at ? question.pass_at - 1 : question.pass_at
		return {
			node: { ...node, question: { ...question, levels, pass_at } },
			focus: `level-${Math.min(edit.level, levels.length - 1)}`,
		}
	}
	return undefined
}
