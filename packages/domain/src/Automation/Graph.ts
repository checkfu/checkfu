import {
	AutomationGraph,
	AutomationRunStep,
	MAX_AUTOMATION_CHOICES,
	MAX_AUTOMATION_NODES,
} from "@checkfu/sdk/Schemas"
import type {
	AutomationComparison,
	AutomationCondition,
	AutomationNode,
	AutomationQuestion,
} from "@checkfu/sdk/Schemas"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

export { AutomationGraph, AutomationRunStep }

export const AGENT_NODE = "agent"
export const UNSURE_EXIT = "unsure"
export const ERROR_EXIT = "error"
export const ELSE_EXIT = "else"
export const DEFAULT_YES_NO_SURE_AT = 0.7
export const DEFAULT_CHOICE_SURE_AT = 0.67
export const DEFAULT_SCORE_SURE_AT = 0.7
export const DEFAULT_DECIDE_MODEL = "jev-latest"
export const MAX_AUTOMATION_GRAPH_TEXT_LENGTH = 100_000
export const MAX_AUTOMATION_RUN_STEPS_TEXT_LENGTH = 32_768
export const MAX_AUTOMATION_DELIVERY_BODY_LENGTH = 65_536

export const DEFAULT_GRAPH: AutomationGraph = {
	start: AGENT_NODE,
	nodes: { [AGENT_NODE]: { type: "agent" } },
}

export const AutomationGraphText = Schema.String.check(
	Schema.isMaxLength(MAX_AUTOMATION_GRAPH_TEXT_LENGTH),
)
export const AutomationRunStepsText = Schema.String.check(
	Schema.isMaxLength(MAX_AUTOMATION_RUN_STEPS_TEXT_LENGTH),
)

export const AutomationDelivery = Schema.Struct({
	source: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(32)),
	event: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
	body: Schema.String.check(Schema.isMaxLength(MAX_AUTOMATION_DELIVERY_BODY_LENGTH)),
})
export type AutomationDelivery = typeof AutomationDelivery.Type

const graphJson = Schema.fromJsonString(AutomationGraph)
const decodeGraphJson = Schema.decodeOption(graphJson)
const encodeGraphJson = Schema.encodeUnknownOption(graphJson)
const fitsGraphText = Schema.is(AutomationGraphText)

const stepsJson = Schema.fromJsonString(Schema.Array(AutomationRunStep))
const decodeStepsJson = Schema.decodeOption(stepsJson)
const encodeStepsJson = Schema.encodeUnknownOption(stepsJson)
const fitsStepsText = Schema.is(AutomationRunStepsText)

const OPEN = "{{"
const CLOSE = "}}"
const TRIGGER_ROOT = "trigger"

type Json = Schema.Json

export interface AutomationTriggerContext {
	readonly type: "schedule" | "manual"
	readonly scheduled_at: string | null
	readonly source: string | null
	readonly event: string | null
	readonly body: Json
}

type TemplatePart =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "reference"; readonly path: ReadonlyArray<string> }

const parseTemplate = (template: string): ReadonlyArray<TemplatePart> | null => {
	const parts: Array<TemplatePart> = []
	let rest = template
	while (rest.length > 0) {
		const open = rest.indexOf(OPEN)
		if (open === -1) {
			parts.push({ kind: "text", text: rest })
			return rest.includes(CLOSE) ? null : parts
		}
		const before = rest.slice(0, open)
		if (before.includes(CLOSE)) {
			return null
		}
		if (before.length > 0) {
			parts.push({ kind: "text", text: before })
		}
		const close = rest.indexOf(CLOSE, open + OPEN.length)
		if (close === -1) {
			return null
		}
		const path = rest
			.slice(open + OPEN.length, close)
			.trim()
			.split(".")
		if (path.includes("") || path[0] !== TRIGGER_ROOT || path.some((part) => part.includes("{"))) {
			return null
		}
		parts.push({ kind: "reference", path: path.slice(1) })
		rest = rest.slice(close + CLOSE.length)
	}
	return parts
}

const isList = (value: Json): value is ReadonlyArray<Json> => Array.isArray(value)

const isRecord = (value: Json): value is { readonly [key: string]: Json } =>
	typeof value === "object" && value !== null && !isList(value)

const lookup = (context: AutomationTriggerContext, path: ReadonlyArray<string>): Json => {
	let current: Json = {
		type: context.type,
		scheduled_at: context.scheduled_at,
		source: context.source,
		event: context.event,
		body: context.body,
	}
	for (const part of path) {
		if (isList(current)) {
			const index = Number(part)
			current = Number.isInteger(index) && index >= 0 ? (current[index] ?? null) : null
		} else if (isRecord(current) && Object.hasOwn(current, part)) {
			current = current[part] ?? null
		} else {
			return null
		}
	}
	return current
}

const textOf = (value: Json): string => {
	if (value === null) {
		return ""
	}
	return typeof value === "string" ? value : JSON.stringify(value)
}

const resolveTemplate = (template: string, context: AutomationTriggerContext): Json => {
	const parts = parseTemplate(template) ?? []
	const only = parts.length === 1 ? parts[0] : undefined
	if (only?.kind === "reference") {
		return lookup(context, only.path)
	}
	return parts
		.map((part) => (part.kind === "text" ? part.text : textOf(lookup(context, part.path))))
		.join("")
}

export const renderTemplate = (template: string, context: AutomationTriggerContext): string =>
	textOf(resolveTemplate(template, context))

const NUMERIC_OPS: ReadonlySet<AutomationComparison["op"]> = new Set(["gt", "gte", "lt", "lte"])

const numberOf = (value: Json | undefined): number | null => {
	if (typeof value === "number") {
		return value
	}
	if (typeof value !== "string" || value.trim() === "") {
		return null
	}
	const parsed = Number(value)
	return Number.isFinite(parsed) ? parsed : null
}

const holds = (comparison: AutomationComparison, context: AutomationTriggerContext): boolean => {
	const value = resolveTemplate(comparison.value, context)
	if (comparison.op === "exists") {
		return value !== null && value !== ""
	}
	if (comparison.to === undefined) {
		return false
	}
	if (comparison.op === "equals") {
		return textOf(value) === textOf(comparison.to)
	}
	if (comparison.op === "not_equals") {
		return textOf(value) !== textOf(comparison.to)
	}
	if (comparison.op === "contains") {
		return isList(value)
			? value.some((item) => textOf(item) === textOf(comparison.to ?? null))
			: textOf(value).includes(textOf(comparison.to))
	}
	const left = numberOf(value)
	const right = numberOf(comparison.to)
	if (left === null || right === null) {
		return false
	}
	if (comparison.op === "gt") {
		return left > right
	}
	if (comparison.op === "gte") {
		return left >= right
	}
	return comparison.op === "lt" ? left < right : left <= right
}

export const conditionHolds = (
	condition: AutomationCondition,
	context: AutomationTriggerContext,
): boolean =>
	"all" in condition
		? condition.all.every((comparison) => holds(comparison, context))
		: condition.any.some((comparison) => holds(comparison, context))

export const questionExits = (question: AutomationQuestion): ReadonlyArray<string> => {
	if (question.type === "yes_no") {
		return ["yes", "no", UNSURE_EXIT]
	}
	return question.type === "choose"
		? [...Object.keys(question.options), UNSURE_EXIT]
		: ["pass", "fail", UNSURE_EXIT]
}

export const answerCount = (question: AutomationQuestion): number => {
	if (question.type === "yes_no") {
		return 1
	}
	return question.type === "choose" ? Object.keys(question.options).length : question.levels.length
}

const sum = (values: ReadonlyArray<number>): number =>
	values.reduce((total, value) => total + value, 0)

const banded = (probability: number, sureAt: number, above: string, below: string): string => {
	if (probability >= sureAt) {
		return above
	}
	return probability <= 1 - sureAt ? below : UNSURE_EXIT
}

export const decideExit = (
	question: AutomationQuestion,
	probabilities: ReadonlyArray<number>,
): string => {
	if (question.type === "yes_no") {
		return banded(probabilities[0] ?? 0, question.sure_at ?? DEFAULT_YES_NO_SURE_AT, "yes", "no")
	}
	if (question.type === "score") {
		return banded(
			sum(probabilities.slice(question.pass_at)),
			question.sure_at ?? DEFAULT_SCORE_SURE_AT,
			"pass",
			"fail",
		)
	}
	const options = Object.keys(question.options)
	const top = probabilities.reduce(
		(best, value, index) => (value > (probabilities[best] ?? -1) ? index : best),
		0,
	)
	const option = options[top]
	return option !== undefined &&
		(probabilities[top] ?? 0) >= (question.sure_at ?? DEFAULT_CHOICE_SURE_AT)
		? option
		: UNSURE_EXIT
}

export const stepProbabilities = (
	question: AutomationQuestion,
	probabilities: ReadonlyArray<number>,
) => {
	if (question.type === "yes_no") {
		const yes = probabilities[0] ?? 0
		return Object.fromEntries([
			["yes", yes],
			["no", 1 - yes],
		])
	}
	const names =
		question.type === "choose"
			? Object.keys(question.options)
			: question.levels.map((_, index) => String(index))
	return Object.fromEntries(names.map((name, index) => [name, probabilities[index] ?? 0]))
}

const targetsOf = (node: AutomationNode): ReadonlyArray<string | null> => {
	if (node.type === "agent") {
		return []
	}
	return node.type === "if"
		? [...node.cases.map((item) => item.then), node.else]
		: Object.values(node.then)
}

const templatesOf = (node: AutomationNode): ReadonlyArray<string> => {
	if (node.type === "agent") {
		return []
	}
	return node.type === "decide"
		? [node.input]
		: node.cases.flatMap(({ when }) =>
				("all" in when ? when.all : when.any).map((comparison) => comparison.value),
			)
}

const comparisonProblems = (id: string, node: AutomationNode): ReadonlyArray<string> => {
	if (node.type !== "if") {
		return []
	}
	return node.cases.flatMap(({ when }) =>
		("all" in when ? when.all : when.any).flatMap((comparison) => {
			if (comparison.op === "exists") {
				return comparison.to === undefined ? [] : [`${id}: exists takes no "to" value.`]
			}
			if (comparison.to === undefined) {
				return [`${id}: ${comparison.op} needs a "to" value.`]
			}
			return NUMERIC_OPS.has(comparison.op) && numberOf(comparison.to) === null
				? [`${id}: ${comparison.op} needs a number in "to".`]
				: []
		}),
	)
}

const decideProblems = (id: string, node: AutomationNode): ReadonlyArray<string> => {
	if (node.type !== "decide") {
		return []
	}
	const problems: Array<string> = []
	const { question } = node
	if (question.type === "choose") {
		const options = Object.keys(question.options)
		if (options.length < 2 || options.length > MAX_AUTOMATION_CHOICES) {
			problems.push(`${id}: choose needs 2 to ${MAX_AUTOMATION_CHOICES} options.`)
		}
		if (options.some((option) => option === UNSURE_EXIT || option === ERROR_EXIT)) {
			problems.push(`${id}: an option cannot be named ${UNSURE_EXIT} or ${ERROR_EXIT}.`)
		}
	}
	if (question.type === "score" && question.pass_at >= question.levels.length) {
		problems.push(`${id}: pass_at must name a level after the first, counted from 0.`)
	}
	const required = questionExits(question)
	const wired = Object.keys(node.then)
	for (const exit of required) {
		if (!wired.includes(exit)) {
			problems.push(`${id}: wire the "${exit}" exit in "then".`)
		}
	}
	for (const exit of wired) {
		if (!required.includes(exit) && exit !== ERROR_EXIT) {
			problems.push(`${id}: "${exit}" is not an exit of this question.`)
		}
	}
	return problems
}

export const graphProblems = (graph: AutomationGraph): ReadonlyArray<string> => {
	const ids = Object.keys(graph.nodes)
	const problems: Array<string> = []
	if (ids.length > MAX_AUTOMATION_NODES) {
		problems.push(`An automation holds at most ${MAX_AUTOMATION_NODES} nodes.`)
	}
	if (!Object.hasOwn(graph.nodes, graph.start)) {
		problems.push(`start names "${graph.start}", which is not a node.`)
	}
	for (const [id, node] of Object.entries(graph.nodes)) {
		for (const target of targetsOf(node)) {
			if (target !== null && !Object.hasOwn(graph.nodes, target)) {
				problems.push(`${id}: "${target}" is not a node.`)
			}
		}
		for (const template of templatesOf(node)) {
			if (parseTemplate(template) === null) {
				problems.push(`${id}: a reference must read {{trigger.…}}.`)
			}
		}
		problems.push(...comparisonProblems(id, node), ...decideProblems(id, node))
	}
	if (problems.length > 0) {
		return problems
	}
	const reached = new Set<string>()
	const open = new Set<string>()
	let cyclic = false
	const visit = (id: string): void => {
		if (open.has(id)) {
			cyclic = true
			return
		}
		if (reached.has(id)) {
			return
		}
		reached.add(id)
		open.add(id)
		const node = graph.nodes[id]
		for (const target of node === undefined ? [] : targetsOf(node)) {
			if (target !== null) {
				visit(target)
			}
		}
		open.delete(id)
	}
	visit(graph.start)
	if (cyclic) {
		return ["A node cannot lead back to itself."]
	}
	const unreachable = ids.filter((id) => !reached.has(id))
	if (unreachable.length > 0) {
		return unreachable.map((id) => `${id}: nothing leads to this node.`)
	}
	return ids.some((id) => graph.nodes[id]?.type === "agent")
		? []
		: ["An automation needs a node that runs its agent."]
}

export const decodeGraph = (text: string | undefined): Option.Option<AutomationGraph> =>
	text === undefined ? Option.some(DEFAULT_GRAPH) : decodeGraphJson(text)

export const encodeGraph = (graph: AutomationGraph): string | undefined =>
	Option.getOrUndefined(Option.filter(encodeGraphJson(graph), fitsGraphText))

export const isUsableGraphText = (text: string | undefined): boolean =>
	Option.match(decodeGraph(text), {
		onNone: () => false,
		onSome: (graph) => graphProblems(graph).length === 0,
	})

export const isDefaultGraph = (graph: AutomationGraph): boolean =>
	encodeGraph(graph) === encodeGraph(DEFAULT_GRAPH)

export const decodeRunSteps = (text: string | undefined): ReadonlyArray<AutomationRunStep> =>
	text === undefined ? [] : Option.getOrElse(decodeStepsJson(text), () => [])

export const encodeRunSteps = (steps: ReadonlyArray<AutomationRunStep>): string | undefined =>
	steps.length === 0
		? undefined
		: Option.getOrUndefined(Option.filter(encodeStepsJson(steps), fitsStepsText))

const parseBody = Schema.decodeOption(Schema.fromJsonString(Schema.Json))

export const triggerContext = (fired: {
	readonly trigger: "schedule" | "manual"
	readonly scheduled_at: number | null
	readonly delivery?: AutomationDelivery | undefined
}): AutomationTriggerContext => {
	const parsed = fired.delivery === undefined ? Option.none() : parseBody(fired.delivery.body)
	return {
		type: fired.trigger,
		scheduled_at: fired.scheduled_at === null ? null : new Date(fired.scheduled_at).toISOString(),
		source: fired.delivery?.source ?? null,
		event: fired.delivery?.event ?? null,
		body: Option.getOrElse(parsed, () => fired.delivery?.body ?? null),
	}
}

export interface JudgmentFailure {
	readonly error_type: string
	readonly message: string
	readonly unrecoverable: boolean
}

export type GraphOutcome =
	| { readonly kind: "agent"; readonly steps: ReadonlyArray<AutomationRunStep> }
	| { readonly kind: "ended"; readonly steps: ReadonlyArray<AutomationRunStep> }
	| ({
			readonly kind: "failed"
			readonly steps: ReadonlyArray<AutomationRunStep>
	  } & JudgmentFailure)

export const JUDGMENT_INVALID = "judgment_invalid"
export const GRAPH_UNUSABLE = "graph_unusable"

export const walkGraph = <R>(
	graph: AutomationGraph,
	context: AutomationTriggerContext,
	judge: (
		node: string,
		decide: Extract<AutomationNode, { readonly type: "decide" }>,
		state: string,
	) => Effect.Effect<ReadonlyArray<number>, JudgmentFailure, R>,
): Effect.Effect<GraphOutcome, never, R> =>
	Effect.gen(function* () {
		const steps: Array<AutomationRunStep> = []
		let at: string | null = graph.start
		while (at !== null && steps.length <= MAX_AUTOMATION_NODES) {
			const id: string = at
			const node: AutomationNode | undefined = graph.nodes[id]
			if (node === undefined) {
				break
			}
			if (node.type === "agent") {
				steps.push({ node: id, type: "agent", exit: null })
				return { kind: "agent", steps } satisfies GraphOutcome
			}
			if (node.type === "if") {
				const taken = node.cases.findIndex((item) => conditionHolds(item.when, context))
				const target: string | null | undefined = node.cases[taken]?.then
				steps.push({
					node: id,
					type: "if",
					exit: target === undefined ? ELSE_EXIT : `case_${taken + 1}`,
				})
				at = target === undefined ? node.else : target
				continue
			}
			const judged = yield* Effect.result(judge(id, node, renderTemplate(node.input, context)))
			const failure: JudgmentFailure | null = Result.isFailure(judged)
				? judged.failure
				: judged.success.length === answerCount(node.question)
					? null
					: {
							error_type: JUDGMENT_INVALID,
							message: "The decision model returned an answer that does not fit the question.",
							unrecoverable: false,
						}
			if (failure !== null) {
				const onError: string | null | undefined = node.then[ERROR_EXIT]
				steps.push({ node: id, type: "decide", exit: ERROR_EXIT })
				if (onError === undefined) {
					return { kind: "failed", steps, ...failure } satisfies GraphOutcome
				}
				at = onError
				continue
			}
			const probabilities = Result.isSuccess(judged) ? judged.success : []
			const exit = decideExit(node.question, probabilities)
			steps.push({
				node: id,
				type: "decide",
				exit,
				probabilities: stepProbabilities(node.question, probabilities),
			})
			at = node.then[exit] ?? null
		}
		if (at !== null) {
			return {
				kind: "failed",
				steps,
				error_type: GRAPH_UNUSABLE,
				message: "The automation's nodes cannot be followed.",
				unrecoverable: true,
			} satisfies GraphOutcome
		}
		return { kind: "ended", steps } satisfies GraphOutcome
	})
